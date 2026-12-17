import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { blockedByMacOS } from './privacy.ts';
import { join } from 'node:path';
import { parse } from 'yaml';
import { parseSchedule } from './schedule.ts';
import type { Schedule } from './schedule.ts';

export interface Step {
  name: string;
  run: string;
}

export interface Pipeline {
  id: string;
  title: string;
  /** Branches, or patterns like release/*, that start it when they move. */
  branches: string[];
  /** The branch a run by hand or on a schedule builds: the first one named exactly. */
  watch?: string;
  /** Where it is defined, relative to the project. */
  file: string;
  /** Run by itself at these times, on the watch branch or the current one. */
  schedule?: Schedule;
  /** The schedule as written, like "weekdays 02:00". */
  scheduleText?: string;
  timeoutMinutes: number;
  env: Record<string, string>;
  /** Names of secrets handed to the steps as environment variables. */
  secrets: string[];
  steps: Step[];
  /** Glob patterns, relative to the project, kept after a run. */
  artifacts: string[];
}

export interface KilnConfig {
  name?: string;
  pipelines: Pipeline[];
}

export const CONFIG_FILE = 'kiln.yml';
export const WORKFLOWS_DIR = '.kiln/workflows';

export class ConfigError extends Error {
  /** True when macOS, not a missing file, stopped Kiln reading kiln.yml. */
  readonly blocked: boolean;
  constructor(message: string, blocked = false) {
    super(message);
    this.blocked = blocked;
  }
}

export function configReadError(error: unknown, projectPath: string, platform: NodeJS.Platform = process.platform): ConfigError {
  if (blockedByMacOS(error, platform)) {
    return new ConfigError(`macOS is stopping Kiln from opening ${projectPath}.`, true);
  }
  return new ConfigError(`No ${CONFIG_FILE} or ${WORKFLOWS_DIR} in ${projectPath}. Run "kiln init" there to make one.`);
}

const ID = /^[a-z0-9][a-z0-9_-]*$/i;
const SECRET = /^[A-Z][A-Z0-9_]*$/;
const BRANCH = /^[\w./*-]+$/;

function fail(message: string): never {
  throw new ConfigError(message);
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${where} should be a set of named values.`);
  }
  return value as Record<string, unknown>;
}

function asStrings(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail(`${where} should be a list of text values.`);
  }
  return value as string[];
}

function parseYaml(text: string, file: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    fail(`${file} is not valid YAML: ${(error as Error).message}`);
  }
  return asRecord(raw ?? {}, file);
}

function branchList(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  const list = typeof value === 'string' ? [value] : value;
  const branches = asStrings(list, where).map((b) => b.trim());
  const bad = branches.find((b) => !BRANCH.test(b));
  if (bad !== undefined) fail(`${where}: "${bad}" is not a branch name or pattern.`);
  return branches;
}

/** Commands that only work on macOS, because they need Xcode. */
const APPLE_ONLY =
  /\b(fastlane\s+(ios|mac)\b|xcodebuild|xcrun|pod\s+install|flutter\s+build\s+(ipa|ios|macos)\b)|(^|[;&|]\s*)cd\s+(ios|macos)\b/m;

/** The first step that needs a Mac, so Kiln on Linux can say so before starting. */
export function appleStep(pipeline: Pipeline): Step | undefined {
  return pipeline.steps.find((step) => APPLE_ONLY.test(step.run));
}

export function isPattern(branch: string): boolean {
  return branch.includes('*');
}

/** True when a branch matches a name or pattern: * stays within one part of the name, ** crosses parts. */
export function branchMatches(pattern: string, branch: string): boolean {
  if (!isPattern(pattern)) return pattern === branch;
  const source = pattern
    .split('**')
    .map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`).test(branch);
}

function parsePipeline(id: string, value: unknown, file: string): Pipeline {
  if (!ID.test(id)) {
    fail(`Pipeline "${id}": use letters, numbers, - and _ only.`);
  }
  const spec = asRecord(value, `Pipeline "${id}"`);
  const rawSteps = spec.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    fail(`Pipeline "${id}" has no steps.`);
  }
  const steps = rawSteps.map((rawStep, index) => {
    const step = asRecord(rawStep, `Step ${index + 1} of "${id}"`);
    if (typeof step.run !== 'string' || step.run.trim() === '') {
      fail(`Step ${index + 1} of "${id}" needs a "run" command.`);
    }
    return {
      name: typeof step.name === 'string' ? step.name : step.run.trim().split('\n')[0],
      run: step.run,
    };
  });
  const secrets = asStrings(spec.secrets, `"secrets" in "${id}"`);
  const badSecret = secrets.find((name) => !SECRET.test(name));
  if (badSecret) {
    fail(`Secret names are UPPER_CASE, like ASC_KEY_ID ("${badSecret}" in "${id}").`);
  }
  const env = spec.env === undefined ? {} : asRecord(spec.env, `"env" in "${id}"`);
  const timeout = spec.timeout === undefined ? 60 : Number(spec.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    fail(`"timeout" in "${id}" should be a number of minutes.`);
  }
  const on = spec.on === undefined || spec.on === null ? {} : asRecord(spec.on, `"on" in "${id}"`);
  const branches = [
    ...new Set([...branchList(on.push, `"on: push" in "${id}"`), ...branchList(spec.watch, `"watch" in "${id}"`)]),
  ];
  const rawSchedule = on.schedule ?? spec.schedule;
  let schedule: Schedule | undefined;
  if (rawSchedule !== undefined) {
    try {
      schedule = parseSchedule(String(rawSchedule));
    } catch (error) {
      fail(`"schedule" in "${id}": ${(error as Error).message}`);
    }
  }
  return {
    id,
    title: typeof spec.title === 'string' ? spec.title : id,
    branches,
    watch: branches.find((b) => !isPattern(b)),
    file,
    schedule,
    scheduleText: schedule ? String(rawSchedule).trim() : undefined,
    timeoutMinutes: timeout,
    env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
    secrets,
    steps,
    artifacts: asStrings(spec.artifacts, `"artifacts" in "${id}"`),
  };
}

function parseKilnYml(text: string, allowEmpty: boolean): KilnConfig {
  const root = parseYaml(text, CONFIG_FILE);
  const pipelines = asRecord(root.pipelines ?? {}, '"pipelines"');
  const ids = Object.keys(pipelines);
  if (ids.length === 0 && !allowEmpty) fail(`${CONFIG_FILE} has no pipelines.`);
  return {
    name: typeof root.name === 'string' ? root.name : undefined,
    pipelines: ids.map((id) => parsePipeline(id, pipelines[id], CONFIG_FILE)),
  };
}

export function parseConfig(text: string): KilnConfig {
  return parseKilnYml(text, false);
}

/** One workflow from .kiln/workflows: the file name, without .yml, is its id. */
export function parseWorkflow(id: string, text: string, file = `${WORKFLOWS_DIR}/${id}.yml`): Pipeline {
  return parsePipeline(id, parseYaml(text, file), file);
}

function workflowFiles(projectPath: string): string[] {
  const dir = join(projectPath, WORKFLOWS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
}

/** True when the project has a kiln.yml or at least one workflow file. */
export function hasConfig(projectPath: string): boolean {
  return existsSync(join(projectPath, CONFIG_FILE)) || workflowFiles(projectPath).length > 0;
}

/** kiln.yml's pipelines, then each file in .kiln/workflows, as one config. */
export function readConfig(projectPath: string): KilnConfig {
  let files: string[];
  let text: string | undefined;
  try {
    files = workflowFiles(projectPath);
    const main = join(projectPath, CONFIG_FILE);
    if (existsSync(main) || files.length === 0) text = readFileSync(main, 'utf8');
  } catch (error) {
    throw configReadError(error, projectPath);
  }
  const config = text === undefined ? { pipelines: [] } : parseKilnYml(text, files.length > 0);
  const seen = new Map(config.pipelines.map((p) => [p.id, p.file]));
  for (const name of files) {
    const id = name.replace(/\.ya?ml$/, '');
    const file = `${WORKFLOWS_DIR}/${name}`;
    const other = seen.get(id);
    if (other) fail(`"${id}" is defined twice, in ${other} and ${file}. Rename one.`);
    const pipeline = parseWorkflow(id, readFileSync(join(projectPath, file), 'utf8'), file);
    seen.set(id, file);
    config.pipelines.push(pipeline);
  }
  return config;
}

export async function loadConfig(projectPath: string): Promise<KilnConfig> {
  return readConfig(projectPath);
}
