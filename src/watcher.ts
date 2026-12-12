import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CONFIG_FILE, parseConfig } from './config.ts';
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
    hasQueued(projectId: number, pipeline: string): boolean;
  };
  intervalMs?: number;
  lsRemote?: (url: string, branch: string) => Promise<string | undefined>;
  originOf?: (path: string) => Promise<string>;
  /** The clock, for tests. */
  now?: () => Date;
}

/** A run missed while the Mac was off still runs if it is at most this late. */
const CATCH_UP_MS = 12 * 60 * 60 * 1000;

async function gitLsRemote(url: string, branch: string): Promise<string | undefined> {
  const { stdout } = await exec('git', ['ls-remote', url, `refs/heads/${branch}`], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: 30_000,
  });
  return stdout.split(/\s/)[0] || undefined;
}

async function gitOrigin(path: string): Promise<string> {
  try {
    const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd: path });
    return stdout.trim();
  } catch {
    return path;
  }
}

/**
 * Checks each watched branch every minute and starts its pipelines when the
 * branch moves, and starts scheduled pipelines when their time comes. A
 * branch or schedule seen for the first time is only remembered, so adding
 * a project or a schedule doesn't set off a build.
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
    const lsRemote = this.options.lsRemote ?? gitLsRemote;
    const originOf = this.options.originOf ?? gitOrigin;
    const file = join(path, CONFIG_FILE);
    const status: WatchStatus = { branches: [], checkedAt: new Date().toISOString() };
    try {
      if (!existsSync(file)) throw new Error(`No ${CONFIG_FILE} in the project folder.`);
      const config = parseConfig(readFileSync(file, 'utf8'));
      this.runSchedules(projectId, config);
      const byBranch = new Map<string, string[]>();
      for (const pipeline of config.pipelines) {
        if (!pipeline.watch) continue;
        byBranch.set(pipeline.watch, [...(byBranch.get(pipeline.watch) ?? []), pipeline.id]);
      }
      status.branches = [...byBranch.keys()];
      if (byBranch.size === 0) return;
      const origin = await originOf(path);
      for (const [branch, pipelines] of byBranch) {
        const sha = await lsRemote(origin, branch);
        if (!sha) continue;
        const known = store.head(projectId, branch);
        store.setHead(projectId, branch, sha);
        if (!known || known === sha) continue;
        for (const pipeline of pipelines) {
          if (runner.hasQueued(projectId, pipeline)) continue;
          runner.enqueue({ projectId, pipeline, trigger: 'watch', branch });
        }
      }
    } catch (error) {
      status.error = (error as Error).message;
    } finally {
      this.statuses.set(projectId, status);
    }
  }
}
