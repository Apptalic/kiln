import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { copyFile, glob, mkdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { appleStep, CONFIG_FILE, loadConfig, readConfig, WORKFLOWS_DIR } from './config.ts';
import type { Pipeline } from './config.ts';
import { createMasker, stripColours } from './mask.ts';
import type { Project, RunRecord, RunStatus, RunTrigger, Store } from './store.ts';
import { statusWord } from './words.ts';
import { keepAwakeCommand, notifyCommand } from './desktop.ts';
import { findAndroidSdk } from './doctor.ts';
import { logReports, parseReports, pubspecVersion, storeLabel, storeLine, storeWarnings, summarise } from './stores.ts';
import type { StoreResult } from './stores.ts';

const run = promisify(execFile);

export interface SecretSource {
  get(projectId: number, name: string): Promise<string | undefined>;
}

export interface RunnerOptions {
  store: Store;
  /** Kiln's own folder: logs, artifacts and build checkouts. */
  home: string;
  secrets: SecretSource;
  /** The Android SDK builds get when ANDROID_HOME isn't set. Found like Check my Mac does by default. */
  androidSdk?: string;
  /** The system builds run on. Defaults to this one; tests set it. */
  platform?: NodeJS.Platform;
  /** Keep the computer awake while a build runs. */
  keepAwake?: boolean;
  /** Show a system notification when a build ends. */
  notify?: boolean;
  /** Called after every run ends, for example to post a GitHub status. */
  onFinish?: (run: RunRecord, project: Project) => Promise<void> | void;
  /** This process's id, recorded on the runs it starts. Defaults to process.pid. */
  pid?: number;
  /** How many finished runs per project keep their log and files. Defaults to 20. */
  keepRuns?: number;
}

export interface EnqueueInput {
  projectId: number;
  pipeline: string;
  trigger: RunTrigger;
  branch?: string;
  /** Build the project folder as it is, uncommitted changes and all. */
  here?: boolean;
}

export interface LogEvent {
  runId: number;
  text: string;
}

const KILL_GRACE_MS = 5000;
const WAIT_POLL_MS = 1000;
const DONE: RunStatus[] = ['passed', 'failed', 'cancelled'];

export function isDone(status: RunStatus): boolean {
  return DONE.includes(status);
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function currentBranch(path: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: path, encoding: 'utf8' }).trim();
  } catch {
    return 'main';
  }
}

/** How a run ended, recorded only once its log is fully written. */
interface Outcome {
  status: RunStatus;
  extra: Partial<RunRecord>;
}

/** Kiln's own files, which Add project writes before anyone has pushed them. */
const SETUP_FILES = ['kiln.yml', 'fastlane/Fastfile', 'fastlane/Appfile'];

/**
 * Copies Kiln's setup files from the project folder into the build's checkout
 * when the commit being built doesn't have them yet. Returns what was copied.
 */
async function borrowUnpushed(projectPath: string, checkout: string): Promise<string[]> {
  const borrowed: string[] = [];
  const workflows = existsSync(join(projectPath, WORKFLOWS_DIR))
    ? readdirSync(join(projectPath, WORKFLOWS_DIR))
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => `${WORKFLOWS_DIR}/${name}`)
    : [];
  for (const file of [...SETUP_FILES, ...workflows]) {
    if (existsSync(join(checkout, file)) || !existsSync(join(projectPath, file))) continue;
    await mkdir(dirname(join(checkout, file)), { recursive: true });
    await copyFile(join(projectPath, file), join(checkout, file));
    borrowed.push(file);
  }
  return borrowed;
}

/**
 * Runs builds one at a time. Each run checks the branch out into Kiln's own
 * copy of the repo, so a build never touches the folder you work in, then
 * runs the pipeline's steps with its secrets, hiding their values in the log.
 */
export class Runner extends EventEmitter {
  private readonly queue: number[] = [];
  private readonly here = new Set<number>();
  private active?: { runId: number; child?: ChildProcess; cancelled: boolean; timedOut: boolean; cwd?: string };
  private busy = false;
  private waiting?: { runId: number; cancelled: boolean };
  private readonly seen = new Map<number, string>();
  private primed = false;

  private readonly options: RunnerOptions;
  readonly pid: number;

  constructor(options: RunnerOptions) {
    super();
    this.options = options;
    this.pid = options.pid ?? process.pid;
  }

  /** A folder with a "kiln" that runs this very Kiln, so steps can call kiln ship. */
  private kilnBin(): string {
    const dir = join(this.options.home, 'bin');
    const cli = fileURLToPath(new URL(`./cli${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    const script = `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`;
    const file = join(dir, 'kiln');
    if (!existsSync(file) || readFileSync(file, 'utf8') !== script) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, script);
      chmodSync(file, 0o755);
    }
    return dir;
  }

  logPath(runId: number): string {
    return join(this.options.home, 'logs', `${runId}.log`);
  }

  /** Where a build's lanes write what they sent to the stores: $KILN_REPORT. */
  reportPath(runId: number): string {
    return join(this.options.home, 'reports', `${runId}.jsonl`);
  }

  artifactsDir(runId: number): string {
    return join(this.options.home, 'artifacts', String(runId));
  }

  workspaceDir(projectId: number): string {
    return join(this.options.home, 'workspaces', String(projectId));
  }

  get activeRunId(): number | undefined {
    return this.active?.runId;
  }

  /** The build running now, here or in a "kiln run" in another process. */
  get busyRunId(): number | undefined {
    if (this.active) return this.active.runId;
    return this.options.store.runs({ status: 'running', limit: 20 }).find((run) => this.runsElsewhere(run))?.id;
  }

  private runsElsewhere(run: RunRecord): boolean {
    return run.owner !== undefined && run.owner !== this.pid && processAlive(run.owner);
  }

  /**
   * Reports runs that another Kiln process changes, such as a "kiln run" in a
   * terminal, as 'run' events, and marks one failed if its process has died.
   */
  syncFromStore(): void {
    const { store } = this.options;
    for (let run of store.runs({ limit: 50 })) {
      if (run.owner === this.pid) continue;
      let orphaned = false;
      if (!isDone(run.status) && run.owner !== undefined && !processAlive(run.owner)) {
        orphaned = true;
        run = store.updateRun(run.id, {
          status: 'failed',
          message: 'The kiln run that started this build stopped before it finished.',
          finishedAt: new Date().toISOString(),
        });
      }
      const signature = `${run.status}|${run.startedAt ?? ''}|${run.finishedAt ?? ''}|${run.commit ?? ''}`;
      const before = this.seen.get(run.id);
      this.seen.set(run.id, signature);
      if (before !== signature && (this.primed || orphaned || !isDone(run.status))) this.emit('run', run);
    }
    this.primed = true;
  }

  /**
   * Deletes the logs and files of finished runs beyond the newest keepRuns
   * per project, and anything left from runs or projects that are gone.
   * Run history stays; running and queued builds are never touched.
   */
  prune(): void {
    const { store, home } = this.options;
    const keep = this.options.keepRuns ?? 20;
    const runIds = new Set<number>();
    const projectIds = new Set<number>();
    for (const project of store.projects()) {
      projectIds.add(project.id);
      let finished = 0;
      for (const run of store.runs({ projectId: project.id, limit: 1_000_000 })) {
        runIds.add(run.id);
        if (!isDone(run.status) || ++finished <= keep) continue;
        rmSync(this.logPath(run.id), { force: true });
        rmSync(this.artifactsDir(run.id), { recursive: true, force: true });
        if (run.artifacts.length) store.updateRun(run.id, { artifacts: [] });
      }
    }
    const leftovers = (folder: string, keepName: (name: string) => boolean) => {
      const dir = join(home, folder);
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (!keepName(name)) rmSync(join(dir, name), { recursive: true, force: true });
      }
    };
    const ownedBy = (ids: Set<number>, id: string) => !/^\d+$/.test(id) || ids.has(Number(id)) || Number(id) === this.active?.runId;
    leftovers('logs', (name) => ownedBy(runIds, name.replace(/\.log$/, '')));
    leftovers('artifacts', (name) => ownedBy(runIds, name));
    leftovers('reports', (name) => ownedBy(runIds, name.replace(/\.jsonl$/, '')));
    leftovers('workspaces', (name) => !/^\d+$/.test(name) || projectIds.has(Number(name)));
  }

  private pruneQuietly(): void {
    try {
      this.prune();
    } catch {
      // Cleaning up must never fail a build or stop Kiln starting.
    }
  }

  /** Keeps syncing from the store. Returns a function that stops it. */
  follow(intervalMs = 1000): () => void {
    this.syncFromStore();
    const timer = setInterval(() => this.syncFromStore(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  hasQueued(projectId: number, pipeline: string, branch?: string): boolean {
    const waiting = this.waiting ? [this.waiting.runId] : [];
    return [...waiting, ...this.queue].some((id) => {
      const queued = this.options.store.run(id);
      return (
        queued?.projectId === projectId &&
        queued.pipeline === pipeline &&
        (branch === undefined || queued.branch === branch)
      );
    });
  }

  /**
   * After a restart: a run that was going is marked failed, and queued runs
   * run. Runs that a live "kiln run" in another process owns are left to it.
   */
  recover(): void {
    const { store } = this.options;
    for (const stale of store.runs({ status: 'running', limit: 500 })) {
      if (this.runsElsewhere(stale)) continue;
      store.updateRun(stale.id, {
        status: 'failed',
        message: 'Kiln stopped while this run was going.',
        finishedAt: new Date().toISOString(),
      });
    }
    for (const queued of store.runs({ status: 'queued', limit: 500 }).reverse()) {
      if (this.runsElsewhere(queued)) continue;
      store.updateRun(queued.id, { owner: this.pid });
      this.queue.push(queued.id);
    }
    this.pruneQuietly();
    setImmediate(() => this.pump());
  }

  enqueue(input: EnqueueInput): RunRecord {
    const { store } = this.options;
    const project = store.project(input.projectId);
    if (!project) throw new Error(`No project with id ${input.projectId}.`);
    const config = readConfig(project.path);
    if (!config.pipelines.some((p) => p.id === input.pipeline)) {
      throw new Error(`No pipeline "${input.pipeline}" in ${project.name}'s ${CONFIG_FILE} or ${WORKFLOWS_DIR}.`);
    }
    const record = store.createRun({
      projectId: project.id,
      pipeline: input.pipeline,
      trigger: input.trigger,
      branch: input.branch ?? currentBranch(project.path),
      owner: this.pid,
    });
    if (input.here) this.here.add(record.id);
    this.queue.push(record.id);
    this.emit('run', record);
    setImmediate(() => this.pump());
    return record;
  }

  cancel(runId: number): boolean {
    const index = this.queue.indexOf(runId);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.finish(runId, 'cancelled', { message: 'Cancelled before it started.' });
      return true;
    }
    if (this.waiting?.runId === runId) {
      this.waiting.cancelled = true;
      return true;
    }
    if (this.active?.runId !== runId) return false;
    this.active.cancelled = true;
    this.stop(this.active.child);
    return true;
  }

  private stop(child?: ChildProcess) {
    if (!child?.pid || child.exitCode !== null) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      return;
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }, KILL_GRACE_MS).unref();
  }

  private finish(runId: number, status: RunStatus, extra: Partial<RunRecord> = {}): RunRecord {
    const record = this.options.store.updateRun(runId, {
      ...extra,
      status,
      finishedAt: new Date().toISOString(),
    });
    this.emit('run', record);
    return record;
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.busy = true;
    try {
      await this.execute(next);
    } finally {
      this.busy = false;
      this.active = undefined;
      setImmediate(() => this.pump());
    }
  }

  private async execute(runId: number): Promise<void> {
    const { store } = this.options;
    const queued = store.run(runId);
    const project = queued && store.project(queued.projectId);
    if (!queued || !project) return;

    await mkdir(join(this.options.home, 'logs'), { recursive: true });
    await mkdir(join(this.options.home, 'reports'), { recursive: true });
    rmSync(this.reportPath(runId), { force: true });
    const log = createWriteStream(this.logPath(runId), { flags: 'a' });
    const said: string[] = [];
    let partial = '';
    const write = (text: string) => {
      log.write(text);
      this.emit('log', { runId, text } satisfies LogEvent);
      const lines = (partial + text).split('\n');
      partial = lines.pop() ?? '';
      if (partial.length > 4096) partial = '';
      for (const line of lines) if (/ sent to |rolling out on Play|draft production release/.test(line)) said.push(line);
    };
    if (!(await this.waitForOthers(runId, write))) {
      await new Promise<void>((resolve) => log.end(resolve));
      this.finish(runId, 'cancelled', { message: 'Cancelled before it started.' });
      return;
    }
    this.active = { runId, cancelled: false, timedOut: false };
    this.emit('run', store.run(runId)!);

    let outcome: Outcome;
    try {
      outcome = await this.build(queued, project, write);
    } catch (error) {
      write(`\n✗ ${(error as Error).message}\n`);
      outcome = { status: 'failed', extra: { message: (error as Error).message } };
    } finally {
      this.here.delete(runId);
    }
    try {
      outcome = this.storeResults(queued, project, outcome, [...said, partial].join('\n'), write);
    } catch (error) {
      write(`\nKiln couldn't record what reached the stores: ${(error as Error).message}\n`);
    }
    await new Promise<void>((resolve) => log.end(resolve));
    const record = this.finish(runId, outcome.status, outcome.extra);
    this.notify(record, project);
    try {
      await this.options.onFinish?.(record, project);
    } catch {
      // A status post failing must not fail the build.
    }
    this.pruneQuietly();
  }

  /**
   * Kiln runs one build at a time across all its processes: the background
   * Kiln and any "kiln run" share the build folders. Waits until no other
   * live process is building, then marks this run as running. False if the
   * run was cancelled while it waited.
   */
  private async waitForOthers(runId: number, write: (text: string) => void): Promise<boolean> {
    const { store } = this.options;
    this.waiting = { runId, cancelled: false };
    let told: number | undefined;
    try {
      for (;;) {
        if (this.waiting.cancelled) return false;
        const other = store.claimStart(runId, this.pid, processAlive);
        if (!other) return true;
        if (told !== other.id) {
          write(`Waiting for #${other.id} (${other.pipeline}) to finish. Kiln runs one build at a time.\n`);
          told = other.id;
        }
        await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
      }
    } finally {
      this.waiting = undefined;
    }
  }

  /**
   * Reads what the lanes reported sending to the stores, fills in the
   * version from pubspec.yaml, says it in the log and keeps it on the run.
   */
  private storeResults(
    queued: RunRecord,
    project: Project,
    outcome: Outcome,
    said: string,
    write: (text: string) => void,
  ): Outcome {
    const { store } = this.options;
    const file = this.reportPath(queued.id);
    let reports: StoreResult[] = [];
    try {
      if (existsSync(file)) reports = parseReports(readFileSync(file, 'utf8'));
      rmSync(file, { force: true });
    } catch {
      // A report Kiln can't read leaves the run as it was.
    }
    if (!reports.length) reports = logReports(said);
    if (!reports.length) return outcome;
    const cwd = this.active?.cwd;
    const pubspecFile = cwd ? join(cwd, 'pubspec.yaml') : '';
    const pubspec = pubspecFile && existsSync(pubspecFile) ? pubspecVersion(readFileSync(pubspecFile, 'utf8')) : undefined;
    const results = summarise(reports).map((r) => ({
      ...r,
      ...(r.version === undefined && pubspec ? { version: pubspec.version } : {}),
      ...(r.expected === undefined && pubspec?.build !== undefined ? { expected: pubspec.build } : {}),
      at: r.at ?? new Date().toISOString(),
    }));

    const commit = store.run(queued.id)?.commit;
    const others = commit
      ? store
          .runs({ projectId: project.id, limit: 50 })
          .filter((run) => run.id !== queued.id && run.commit === commit)
          .flatMap((run) => run.stores)
      : [];
    write('\n');
    for (const r of results) {
      const had = r.previous === undefined ? '' : ` ${storeLabel(r.store, r.track)} had ${r.previous}.`;
      write(`${r.stage === 'sent' ? '→' : '!'} ${storeLine(r)}.${had}\n`);
      if (r.stage === 'sent') {
        store.rememberInStore(project.id, {
          platform: r.platform, store: r.store, track: r.track, version: r.version, build: r.build, at: r.at, runId: queued.id,
        });
      }
    }
    const warnings = storeWarnings(outcome.status, results, others);
    for (const warning of warnings) write(`! ${warning}\n`);
    store.updateRun(queued.id, { stores: results });
    const lost = warnings.find((w) => w.includes('never reached'));
    if (outcome.status === 'failed' && lost) {
      const message = outcome.extra.message ? `${outcome.extra.message} ${lost}` : lost;
      return { ...outcome, extra: { ...outcome.extra, message } };
    }
    return outcome;
  }

  private async build(
    queued: RunRecord,
    project: Project,
    write: (text: string) => void,
  ): Promise<Outcome> {
    const { store } = this.options;
    const runId = queued.id;
    const branch = queued.branch ?? 'main';
    let cwd = project.path;

    if (this.here.has(runId)) {
      write(`Building the project folder as it is: ${project.path}\n`);
    } else {
      cwd = await this.checkout(project, branch, write);
    }
    if (!this.here.has(runId)) {
      const borrowed = await borrowUnpushed(project.path, cwd);
      if (borrowed.length) {
        write(`${borrowed.join(' and ')} ${borrowed.length > 1 ? 'aren’t' : 'isn’t'} pushed yet, so this build uses the copy in the project folder.\n`);
      }
    }
    if (this.active) this.active.cwd = cwd;
    const commit = await this.git(cwd, ['rev-parse', 'HEAD']).catch(() => '');
    const commitMessage = await this.git(cwd, ['log', '-1', '--format=%s']).catch(() => '');
    store.updateRun(runId, { commit: commit || undefined, commitMessage: commitMessage || undefined });

    const config = await loadConfig(cwd);
    const pipeline = config.pipelines.find((p) => p.id === queued.pipeline);
    if (!pipeline) {
      return this.failWith(
        runId,
        write,
        `${branch} has no pipeline "${queued.pipeline}" in its ${CONFIG_FILE} or ${WORKFLOWS_DIR}.`,
      );
    }

    const apple = appleStep(pipeline);
    if (apple && (this.options.platform ?? process.platform) !== 'darwin') {
      return this.failWith(
        runId,
        write,
        `${pipeline.title} needs a Mac: "${apple.name}" runs Xcode tools, which only work on macOS. ` +
          'Kiln on this computer can build Android, npm packages and tests.',
      );
    }

    const values: Record<string, string> = {};
    const missing: string[] = [];
    for (const name of pipeline.secrets) {
      const value = await this.options.secrets.get(project.id, name);
      if (value === undefined || value === '') missing.push(name);
      else values[name] = value;
    }
    if (missing.length > 0) {
      return this.failWith(
        runId,
        write,
        `Missing secret${missing.length > 1 ? 's' : ''} ${missing.join(', ')}. ` +
          `Add ${missing.length > 1 ? 'them' : 'it'} under Secrets, or run: kiln secret set ${missing[0]}`,
      );
    }
    const mask = createMasker(values);
    // These mark the background Kiln; a build that inherited them would think it was that Kiln.
    const { XPC_SERVICE_NAME: _launchd, KILN_SERVICE: _service, ...inherited } = process.env;
    // The background service passes only PATH, and Gradle needs to be told where the SDK is.
    const sdk = inherited.ANDROID_HOME || inherited.ANDROID_SDK_ROOT ? undefined : (this.options.androidSdk ?? findAndroidSdk());
    const env: NodeJS.ProcessEnv = {
      ...(sdk ? { ANDROID_HOME: sdk } : {}),
      ...inherited,
      ...pipeline.env,
      ...values,
      CI: 'true',
      KILN: '1',
      KILN_RUN_ID: String(runId),
      KILN_BRANCH: branch,
      KILN_COMMIT: commit,
      KILN_BIN: this.kilnBin(),
      KILN_REPORT: this.reportPath(runId),
    };

    const deadline = Date.now() + pipeline.timeoutMinutes * 60_000;
    // Only files this run wrote: the build copy keeps ignored folders like build/.
    const since = Date.now() - 1000;
    const keep = async () => {
      const artifacts = await this.collect(cwd, pipeline, runId, since);
      if (artifacts.length) write(`\nKept ${artifacts.join(', ')}\n`);
      return artifacts;
    };
    for (const step of pipeline.steps) {
      write(`\n▸ ${step.name}\n`);
      const started = Date.now();
      const code = await this.step(step.run, cwd, env, mask, write, deadline - Date.now());
      const seconds = Math.round((Date.now() - started) / 1000);
      if (this.active?.cancelled) {
        write(`\n■ Cancelled during "${step.name}".\n`);
        return { status: 'cancelled', extra: { message: `Cancelled during "${step.name}".`, artifacts: await keep() } };
      }
      if (this.active?.timedOut) {
        return this.failWith(
          runId,
          write,
          `Stopped after ${pipeline.timeoutMinutes} minutes, the pipeline's time limit.`,
          step.name,
          await keep(),
        );
      }
      if (code !== 0) {
        return this.failWith(runId, write, `"${step.name}" failed (exit code ${code}).`, step.name, await keep());
      }
      write(`✓ ${step.name} (${seconds}s)\n`);
    }

    const artifacts = await keep();
    write(`\n✓ ${statusWord('passed', pipeline.id)}\n`);
    return { status: 'passed', extra: { artifacts } };
  }

  private failWith(
    runId: number,
    write: (text: string) => void,
    message: string,
    failedStep?: string,
    artifacts?: string[],
  ): Outcome {
    write(`\n✗ ${message}\n`);
    return { status: 'failed', extra: { message, failedStep, ...(artifacts?.length ? { artifacts } : {}) } };
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await run('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  }

  private async checkout(project: Project, branch: string, write: (text: string) => void): Promise<string> {
    const dir = this.workspaceDir(project.id);
    const origin = await this.git(project.path, ['remote', 'get-url', 'origin']).catch(() => project.path);
    if (!existsSync(join(dir, '.git'))) {
      write(`Making Kiln's copy of ${project.name}…\n`);
      await mkdir(dir, { recursive: true });
      await this.git(dir, ['clone', '--quiet', '--no-checkout', project.path, '.']);
    }
    await this.git(dir, ['remote', 'set-url', 'origin', origin]);
    write(`Fetching ${branch} from ${origin === project.path ? 'the project folder' : origin}…\n`);
    try {
      await this.git(dir, ['fetch', '--quiet', '--prune', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    } catch (error) {
      throw new Error(
        `Couldn't fetch ${branch}: ${((error as { stderr?: string }).stderr ?? String(error)).trim()}`,
      );
    }
    await this.git(dir, ['checkout', '--quiet', '--force', '--detach', `origin/${branch}`]);
    await this.git(dir, ['clean', '-ffdq']);
    if (existsSync(join(dir, '.gitmodules'))) {
      await this.git(dir, ['submodule', 'update', '--init', '--recursive', '--quiet']);
    }
    const short = await this.git(dir, ['rev-parse', '--short', 'HEAD']);
    write(`Building ${branch} at ${short}.\n`);
    return dir;
  }

  private step(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    mask: (line: string) => string,
    write: (text: string) => void,
    budgetMs: number,
  ): Promise<number> {
    return new Promise((resolve) => {
      // The login shell rebuilds PATH, so this Kiln goes first only once it has started.
      const script = env.KILN_BIN ? `PATH="$KILN_BIN:$PATH"\n${command}` : command;
      const child = spawn('/bin/bash', ['-lc', script], {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (this.active) this.active.child = child;
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on('line', (line) => write(`${mask(stripColours(line))}\n`));
      }
      let awake: ChildProcess | undefined;
      const awakeCommand = child.pid ? keepAwakeCommand(process.platform, child.pid) : undefined;
      if (this.options.keepAwake !== false && awakeCommand) {
        awake = spawn(awakeCommand[0], awakeCommand.slice(1), { stdio: 'ignore' });
        awake.on('error', () => undefined);
      }
      const timer = setTimeout(() => {
        if (this.active) this.active.timedOut = true;
        this.stop(child);
      }, Math.max(budgetMs, 1000));
      child.on('error', (error) => {
        write(`${error.message}\n`);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        awake?.kill();
        resolve(code ?? -1);
      });
    });
  }

  private async collect(cwd: string, pipeline: Pipeline, runId: number, since: number): Promise<string[]> {
    if (pipeline.artifacts.length === 0) return [];
    const target = this.artifactsDir(runId);
    const kept: string[] = [];
    for (const pattern of pipeline.artifacts) {
      for await (const file of glob(pattern, { cwd })) {
        const path = join(cwd, String(file));
        if ((await stat(path)).mtimeMs < since) continue;
        const name = basename(String(file));
        await mkdir(target, { recursive: true });
        await copyFile(path, join(target, name));
        if (!kept.includes(name)) kept.push(name);
      }
    }
    return kept;
  }

  private notify(record: RunRecord, project: Project) {
    if (this.options.notify === false) return;
    const outcome = record.status === 'cancelled' ? 'was cancelled' : statusWord(record.status, record.pipeline).toLowerCase();
    const command = notifyCommand(process.platform, `Kiln · ${project.name}`, `${record.pipeline} ${outcome}`);
    // Without a notification tool (a server, WSL) there's simply no notification.
    if (command) execFile(command[0], command.slice(1), () => undefined);
  }
}
