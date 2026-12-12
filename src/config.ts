import { readFile } from 'node:fs/promises';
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
  /** A branch to build whenever it moves. */
  watch?: string;
  /** Run by itself at these times, on the watch branch or the current one. */
  schedule?: Schedule;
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
  return new ConfigError(`No ${CONFIG_FILE} in ${projectPath}. Run "kiln init" there to make one.`);
}

const ID = /^[a-z0-9][a-z0-9_-]*$/i;
const SECRET = /^[A-Z][A-Z0-9_]*$/;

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

export function parseConfig(text: string): KilnConfig {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    fail(`${CONFIG_FILE} is not valid YAML: ${(error as Error).message}`);
  }
  const root = asRecord(raw ?? {}, CONFIG_FILE);
  const pipelines = asRecord(root.pipelines ?? {}, '"pipelines"');
  const ids = Object.keys(pipelines);
  if (ids.length === 0) fail(`${CONFIG_FILE} has no pipelines.`);

  return {
    name: typeof root.name === 'string' ? root.name : undefined,
    pipelines: ids.map((id) => {
      if (!ID.test(id)) {
        fail(`Pipeline "${id}": use letters, numbers, - and _ only.`);
      }
      const spec = asRecord(pipelines[id], `Pipeline "${id}"`);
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
      let schedule: Schedule | undefined;
      if (spec.schedule !== undefined) {
        try {
          schedule = parseSchedule(String(spec.schedule));
        } catch (error) {
          fail(`"schedule" in "${id}": ${(error as Error).message}`);
        }
      }
      return {
        id,
        title: typeof spec.title === 'string' ? spec.title : id,
        watch: typeof spec.watch === 'string' ? spec.watch : undefined,
        schedule,
        timeoutMinutes: timeout,
        env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v)])),
        secrets,
        steps,
        artifacts: asStrings(spec.artifacts, `"artifacts" in "${id}"`),
      };
    }),
  };
}

export async function loadConfig(projectPath: string): Promise<KilnConfig> {
  let text: string;
  try {
    text = await readFile(join(projectPath, CONFIG_FILE), 'utf8');
  } catch (error) {
    throw configReadError(error, projectPath);
  }
  return parseConfig(text);
}
