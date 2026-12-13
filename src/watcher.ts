import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { branchMatches, CONFIG_FILE, hasConfig, isPattern, readConfig, WORKFLOWS_DIR } from './config.ts';
import type { KilnConfig } from './config.ts';
import { latestSlot } from './schedule.ts';
import type { EnqueueInput } from './runner.ts';
import type { RunRecord, Store } from './store.ts';

const exec = promisify(execFile);

export interface WatchStatus {
  checkedAt?: string;
  error?: string;
  branches: string[];
}

export interface WatcherOptions {
  store: Store;
  runner: {
    enqueue(input: EnqueueInput): RunRecord;
    hasQueued(projectId: number, pipeline: string, branch?: string): boolean;
  };
  intervalMs?: number;
  /** Every branch on the remote and the commit it is at. */
  heads?: (url: string) => Promise<Map<string, string>>;
  originOf?: (path: string) => Promise<string>;
  /** The clock, for tests. */
  now?: () => Date;
}

/** A run missed while the Mac was off still runs if it is at most this late. */
const CATCH_UP_MS = 12 * 60 * 60 * 1000;

async function gitHeads(url: string): Promise<Map<string, string>> {
  const { stdout } = await exec('git', ['ls-remote', '--heads', url], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const heads = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref?.startsWith('refs/heads/')) heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return heads;
}

/** Remembers that a pattern has been looked at; git branch names can't hold a colon. */
const patternKey = (pattern: string) => `:${pattern}`;

async function gitOrigin(path: string): Promise<string> {
  try {
    const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd: path });
    return stdout.trim();
  } catch {
    return path;
  }
}

/**
 * Looks at the remote's branches every minute and starts each pipeline whose
 * branches or patterns match one that moved, and starts scheduled pipelines
 * when their time comes. A branch or schedule seen for the first time is only
 * remembered, so adding a project, a workflow or a schedule doesn't set off a
 * build. The exception is a new branch matching a pattern Kiln was already
 * watching, such as a fresh release/1.4 under release/*: that one builds.
 */
export class Watcher {
  private readonly options: WatcherOptions;
  private readonly statuses = new Map<number, WatchStatus>();
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(options: WatcherOptions) {
    this.options = options;
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  status(projectId: number): WatchStatus {
    return this.statuses.get(projectId) ?? { branches: [] };
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const project of this.options.store.projects()) {
        await this.check(project.id, project.path);
      }
    } finally {
      this.ticking = false;
    }
  }

  private runSchedules(projectId: number, config: KilnConfig): void {
    const { store, runner } = this.options;
    const now = this.options.now?.() ?? new Date();
    for (const pipeline of config.pipelines) {
      if (!pipeline.schedule) continue;
      const slot = latestSlot(pipeline.schedule, now);
      const last = store.lastScheduled(projectId, pipeline.id);
      if (last === slot.toISOString()) continue;
      store.setLastScheduled(projectId, pipeline.id, slot.toISOString());
      if (!last || now.getTime() - slot.getTime() > CATCH_UP_MS) continue;
      if (runner.hasQueued(projectId, pipeline.id)) continue;
      runner.enqueue({ projectId, pipeline: pipeline.id, trigger: 'schedule', branch: pipeline.watch });
    }
  }

  private async check(projectId: number, path: string): Promise<void> {
    const { store, runner } = this.options;
    const heads = this.options.heads ?? gitHeads;
    const originOf = this.options.originOf ?? gitOrigin;
    const status: WatchStatus = { branches: [], checkedAt: new Date().toISOString() };
    try {
      if (!hasConfig(path)) throw new Error(`No ${CONFIG_FILE} or ${WORKFLOWS_DIR} in the project folder.`);
      const config = readConfig(path);
      this.runSchedules(projectId, config);
      const watching = config.pipelines.filter((p) => p.branches.length > 0);
      status.branches = [...new Set(watching.flatMap((p) => p.branches))];
      if (watching.length === 0) return;
      const patterns = status.branches.filter(isPattern);
      const known = new Set(patterns.filter((pattern) => store.head(projectId, patternKey(pattern))));
      const remote = await heads(await originOf(path));
      for (const [branch, sha] of remote) {
        const matching = watching.filter((p) => p.branches.some((b) => branchMatches(b, branch)));
        if (matching.length === 0) continue;
        const before = store.head(projectId, branch);
        if (before === sha) continue;
        store.setHead(projectId, branch, sha);
        const starts = before
          ? matching
          : matching.filter((p) => p.branches.some((b) => known.has(b) && branchMatches(b, branch)));
        for (const pipeline of starts) {
          if (runner.hasQueued(projectId, pipeline.id, branch)) continue;
          runner.enqueue({ projectId, pipeline: pipeline.id, trigger: 'watch', branch });
        }
      }
      for (const pattern of patterns) store.setHead(projectId, patternKey(pattern), 'seen');
    } catch (error) {
      status.error = (error as Error).message;
    } finally {
      this.statuses.set(projectId, status);
    }
  }
}
