import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { CONFIG_FILE, ConfigError, hasConfig, parseWorkflow, readConfig, WORKFLOWS_DIR } from './config.ts';

export interface NewWorkflow {
  id: string;
  branches: string[];
  title?: string;
  /** An existing pipeline or workflow whose steps, secrets and files are copied. */
  from?: string;
}

const HEADER = `# A Kiln workflow. It builds whenever a branch under "on: push" moves.
# Patterns work: release/* is any branch directly under release/.
# Docs: https://github.com/Apptalic/kiln
`;

function sourceSpec(projectPath: string, id: string): Record<string, unknown> {
  const pipeline = readConfig(projectPath).pipelines.find((p) => p.id === id);
  if (!pipeline) throw new ConfigError(`There is no workflow "${id}" to copy.`);
  const raw = parse(readFileSync(join(projectPath, pipeline.file), 'utf8')) as Record<string, unknown>;
  const spec = pipeline.file === CONFIG_FILE ? (raw.pipelines as Record<string, unknown>)[id] : raw;
  const { watch: _watch, schedule: _schedule, on: _on, title: _title, ...rest } = spec as Record<string, unknown>;
  return rest;
}

/** Writes .kiln/workflows/<id>.yml and returns its path relative to the project. */
export function createWorkflow(projectPath: string, input: NewWorkflow): string {
  const file = `${WORKFLOWS_DIR}/${input.id}.yml`;
  if (existsSync(join(projectPath, file))) throw new ConfigError(`${file} already exists.`);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(input.id)) throw new ConfigError('Name it with letters, numbers, - and _ only, like ios-release.');
  if (input.branches.length === 0) throw new ConfigError('Name at least one branch, like main or release/*.');
  const existing = hasConfig(projectPath) ? readConfig(projectPath).pipelines : [];
  if (existing.some((p) => p.id === input.id)) throw new ConfigError(`There is already a workflow called "${input.id}".`);
  const body = input.from
    ? sourceSpec(projectPath, input.from)
    : { timeout: 60, steps: [{ name: 'Build', run: 'echo "Replace this with your build command"' }] };
  const spec = {
    title: input.title ?? input.id,
    on: { push: input.branches.length === 1 ? input.branches[0] : input.branches },
    ...body,
  };
  const text = HEADER + stringify(spec, { lineWidth: 0 });
  parseWorkflow(input.id, text, file);
  mkdirSync(join(projectPath, WORKFLOWS_DIR), { recursive: true });
  writeFileSync(join(projectPath, file), text);
  return file;
}
