import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Document, isSeq, parse, parseDocument, stringify } from 'yaml';
import { CONFIG_FILE, ConfigError, hasConfig, parseConfig, parseWorkflow, readConfig, WORKFLOWS_DIR } from './config.ts';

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

/** What the web page edits: everything but env, which is kept as it is. */
export interface WorkflowSpec {
  title: string;
  branches: string[];
  /** Like "weekdays 02:00"; empty for none. */
  schedule?: string;
  timeout: number;
  steps: { name: string; run: string }[];
  artifacts: string[];
  secrets: string[];
}

const VALID_ID = /^[a-z0-9][a-z0-9_-]*$/i;

function locate(projectPath: string, id: string): { file: string; base: string[] } {
  const pipeline = readConfig(projectPath).pipelines.find((p) => p.id === id);
  if (!pipeline) throw new ConfigError(`There is no workflow "${id}".`);
  return { file: pipeline.file, base: pipeline.file === CONFIG_FILE ? ['pipelines', id] : [] };
}

function apply(doc: Document, base: string[], spec: WorkflowSpec, inKilnYml: boolean): void {
  const at = (...keys: string[]) => [...base, ...keys];
  const setOrDelete = (path: string[], value: unknown, keep: boolean, flow = false) => {
    if (!keep) {
      doc.deleteIn(path);
      return;
    }
    const node = doc.createNode(value);
    if (flow && isSeq(node)) node.flow = true;
    doc.setIn(path, node);
  };
  const branches = spec.branches.map((b) => b.trim()).filter(Boolean);
  const branchValue = branches.length === 1 ? branches[0] : branches;
  const schedule = spec.schedule?.trim() ?? '';
  doc.setIn(at('title'), spec.title.trim());
  if (inKilnYml) {
    doc.deleteIn(at('on'));
    setOrDelete(at('watch'), branchValue, branches.length > 0, true);
    setOrDelete(at('schedule'), schedule, schedule !== '');
  } else {
    doc.deleteIn(at('watch'));
    doc.deleteIn(at('schedule'));
    const on: Record<string, unknown> = {};
    if (branches.length) on.push = branchValue;
    if (schedule) on.schedule = schedule;
    setOrDelete(at('on'), on, Object.keys(on).length > 0);
    const push = doc.getIn(at('on', 'push'), true);
    if (isSeq(push)) push.flow = true;
  }
  doc.setIn(at('timeout'), spec.timeout);
  doc.setIn(at('steps'), doc.createNode(spec.steps.map((s) => (s.name.trim() ? { name: s.name.trim(), run: s.run } : { run: s.run }))));
  setOrDelete(at('artifacts'), spec.artifacts.map((a) => a.trim()).filter(Boolean), spec.artifacts.some((a) => a.trim()));
  setOrDelete(at('secrets'), spec.secrets.map((a) => a.trim()).filter(Boolean), spec.secrets.some((a) => a.trim()), true);
}

/** Saves a workflow where it is defined, keeping comments and env. Returns the file. */
export function saveWorkflow(projectPath: string, id: string, spec: WorkflowSpec): string {
  const { file, base } = locate(projectPath, id);
  const path = join(projectPath, file);
  const doc = parseDocument(readFileSync(path, 'utf8'));
  apply(doc, base, spec, file === CONFIG_FILE);
  const text = doc.toString({ lineWidth: 0 });
  if (file === CONFIG_FILE) parseConfig(text);
  else parseWorkflow(id, text, file);
  writeFileSync(path, text);
  return file;
}

/** Writes a new workflow to .kiln/workflows/<id>.yml, copying env from another. */
export function addWorkflow(projectPath: string, id: string, spec: WorkflowSpec, from?: string): string {
  if (!VALID_ID.test(id)) throw new ConfigError('Use letters, numbers, - and _ only in the id, like ios-release.');
  const file = `${WORKFLOWS_DIR}/${id}.yml`;
  const existing = hasConfig(projectPath) ? readConfig(projectPath).pipelines : [];
  if (existing.some((p) => p.id === id) || existsSync(join(projectPath, file))) {
    throw new ConfigError(`There is already a workflow called "${id}".`);
  }
  const env = from ? existing.find((p) => p.id === from)?.env : undefined;
  const doc = new Document({});
  doc.commentBefore = HEADER.trim().replace(/^# ?/gm, ' ').replace(/^ /gm, ' ');
  doc.setIn(['title'], spec.title);
  apply(doc, [], spec, false);
  if (env && Object.keys(env).length) doc.setIn(['env'], doc.createNode(env));
  const text = doc.toString({ lineWidth: 0 });
  parseWorkflow(id, text, file);
  mkdirSync(join(projectPath, WORKFLOWS_DIR), { recursive: true });
  writeFileSync(join(projectPath, file), text);
  return file;
}

/** Removes a workflow from kiln.yml or deletes its file. */
export function deleteWorkflow(projectPath: string, id: string): string {
  const config = readConfig(projectPath);
  if (config.pipelines.length <= 1) throw new ConfigError('Kiln needs at least one workflow, so the last one can’t be deleted.');
  const { file, base } = locate(projectPath, id);
  const path = join(projectPath, file);
  if (file === CONFIG_FILE) {
    const doc = parseDocument(readFileSync(path, 'utf8'));
    doc.deleteIn(base);
    writeFileSync(path, doc.toString({ lineWidth: 0 }));
  } else {
    rmSync(path);
  }
  return file;
}

/** Writes generated workflow files that aren't there yet. Returns the ones written. */
export function writeNewWorkflows(projectPath: string, files: Record<string, string>): string[] {
  const written: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (existsSync(join(projectPath, file))) continue;
    mkdirSync(join(projectPath, WORKFLOWS_DIR), { recursive: true });
    writeFileSync(join(projectPath, file), text);
    written.push(file);
  }
  return written;
}
