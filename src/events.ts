import { isDone } from './runner.ts';
import type { RunRecord, RunStatus, RunTrigger } from './store.ts';
import { storeLabel } from './stores.ts';
import type { StoreName, StorePlatform, StoreStage } from './stores.ts';

export type AppEventType = 'kiln.run.queued' | 'kiln.run.started' | 'kiln.run.finished';

/** What another app sees of a run: no logs, files, commit messages or folders. */
export interface AppRun {
  id: number;
  status: RunStatus;
  trigger: RunTrigger;
  project: { id: number; name: string };
  pipeline: { id: string; title: string };
  branch?: string;
  commit?: string;
  failedStep?: string;
  message?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  seconds?: number;
  url: string;
  /** What the build sent to the app stores. */
  stores?: AppStoreResult[];
}

export interface AppStoreResult {
  platform: StorePlatform;
  store: StoreName;
  track?: string;
  /** Like "TestFlight" or "Play internal testing". */
  label: string;
  stage: StoreStage;
  version?: string;
  build: number;
}

export interface AppEvent {
  v: 1;
  type: AppEventType;
  at: string;
  run: AppRun;
}

export interface RunNames {
  projectName: string;
  pipelineTitle: string;
  baseUrl: string;
}

const MAX_MESSAGE = 200;

function shortMessage(message: string | undefined): string | undefined {
  const line = message?.split('\n')[0].trim();
  if (!line) return undefined;
  return line.length > MAX_MESSAGE ? `${line.slice(0, MAX_MESSAGE - 1)}…` : line;
}

export function appRun(run: RunRecord, names: RunNames): AppRun {
  const seconds =
    run.startedAt && run.finishedAt
      ? Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000))
      : undefined;
  const result: AppRun = {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    project: { id: run.projectId, name: names.projectName },
    pipeline: { id: run.pipeline, title: names.pipelineTitle },
    branch: run.branch,
    commit: run.commit?.slice(0, 7),
    failedStep: run.failedStep,
    message: shortMessage(run.message),
    queuedAt: run.queuedAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    seconds,
    url: `${names.baseUrl}/#/run/${run.id}`,
    stores: run.stores?.length
      ? run.stores.map(({ platform, store, track, stage, version, build }) => {
          const entry: AppStoreResult = { platform, store, track, label: storeLabel(store, track), stage, version, build };
          if (entry.track === undefined) delete entry.track;
          if (entry.version === undefined) delete entry.version;
          return entry;
        })
      : undefined,
  };
  for (const key of Object.keys(result) as (keyof AppRun)[]) {
    if (result[key] === undefined) delete result[key];
  }
  return result;
}

export function appEvent(type: AppEventType, run: RunRecord, names: RunNames, at = new Date()): AppEvent {
  return { v: 1, type, at: at.toISOString(), run: appRun(run, names) };
}

/** Kiln reports every small change to a run; apps hear only when it is queued, starts and ends. */
export class EventTracker {
  private seen = new Map<number, RunStatus>();

  next(run: RunRecord): AppEventType | undefined {
    const before = this.seen.get(run.id);
    if (before === run.status) return undefined;
    this.seen.set(run.id, run.status);
    if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value!);
    if (isDone(run.status)) {
      if (before !== undefined && isDone(before)) return undefined;
      return 'kiln.run.finished';
    }
    if (run.status === 'running') return 'kiln.run.started';
    if (before === undefined) return 'kiln.run.queued';
    return undefined;
  }
}
