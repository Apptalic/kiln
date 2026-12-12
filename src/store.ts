import { mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled';
export type RunTrigger = 'manual' | 'watch' | 'cli' | 'schedule';

export interface Project {
  id: number;
  name: string;
  path: string;
  createdAt: string;
}

export interface RunRecord {
  id: number;
  projectId: number;
  pipeline: string;
  status: RunStatus;
  trigger: RunTrigger;
  branch?: string;
  commit?: string;
  commitMessage?: string;
  /** Why it failed or was stopped, in plain words. */
  message?: string;
  failedStep?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  artifacts: string[];
  /** The process that runs this build: the background Kiln or a "kiln run". */
  owner?: number;
}

type Row = Record<string, string | number | null>;

const now = () => new Date().toISOString();

function toRun(row: Row): RunRecord {
  const text = (key: string) => (row[key] === null ? undefined : String(row[key]));
  return {
    id: Number(row.id),
    projectId: Number(row.project_id),
    pipeline: String(row.pipeline),
    status: row.status as RunStatus,
    trigger: row.trigger as RunTrigger,
    branch: text('branch'),
    commit: text('commit_sha'),
    commitMessage: text('commit_message'),
    message: text('message'),
    failedStep: text('failed_step'),
    queuedAt: String(row.queued_at),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    artifacts: JSON.parse(String(row.artifacts ?? '[]')),
    owner: row.owner_pid === null || row.owner_pid === undefined ? undefined : Number(row.owner_pid),
  };
}

function toProject(row: Row): Project {
  return {
    id: Number(row.id),
    name: String(row.name),
    path: String(row.path),
    createdAt: String(row.created_at),
  };
}

const COLUMNS: Record<string, string> = {
  status: 'status',
  branch: 'branch',
  commit: 'commit_sha',
  commitMessage: 'commit_message',
  message: 'message',
  failedStep: 'failed_step',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  artifacts: 'artifacts',
  owner: 'owner_pid',
};

/** Projects, run history, secret names and branch heads, in one SQLite file. */
export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        pipeline TEXT NOT NULL,
        status TEXT NOT NULL,
        trigger TEXT NOT NULL,
        branch TEXT,
        commit_sha TEXT,
        commit_message TEXT,
        message TEXT,
        failed_step TEXT,
        queued_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        artifacts TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS runs_by_project ON runs(project_id, id DESC);
      CREATE TABLE IF NOT EXISTS secrets (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, name)
      );
      CREATE TABLE IF NOT EXISTS schedules (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        pipeline TEXT NOT NULL,
        last_slot TEXT NOT NULL,
        PRIMARY KEY (project_id, pipeline)
      );
      CREATE TABLE IF NOT EXISTS heads (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        branch TEXT NOT NULL,
        sha TEXT NOT NULL,
        PRIMARY KEY (project_id, branch)
      );
    `);
    const columns = (this.db.prepare('PRAGMA table_info(runs)').all() as Row[]).map((c) => c.name);
    if (!columns.includes('owner_pid')) this.db.exec('ALTER TABLE runs ADD COLUMN owner_pid INTEGER');
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  addProject(path: string, name?: string): Project {
    const full = resolve(path);
    const existing = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(full) as Row | undefined;
    if (existing) return toProject(existing);
    const result = this.db
      .prepare('INSERT INTO projects (name, path, created_at) VALUES (?, ?, ?)')
      .run(name ?? basename(full), full, now());
    return this.project(Number(result.lastInsertRowid))!;
  }

  projects(): Project[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY name').all() as Row[]).map(toProject);
  }

  project(id: number): Project | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return row ? toProject(row) : undefined;
  }

  projectByPath(path: string): Project | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE path = ?').get(resolve(path)) as
      | Row
      | undefined;
    return row ? toProject(row) : undefined;
  }

  removeProject(id: number): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  createRun(input: {
    projectId: number;
    pipeline: string;
    trigger: RunTrigger;
    branch?: string;
    commit?: string;
    owner?: number;
  }): RunRecord {
    const result = this.db
      .prepare(
        `INSERT INTO runs (project_id, pipeline, status, trigger, branch, commit_sha, queued_at, owner_pid)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)`,
      )
      .run(
        input.projectId,
        input.pipeline,
        input.trigger,
        input.branch ?? null,
        input.commit ?? null,
        now(),
        input.owner ?? null,
      );
    return this.run(Number(result.lastInsertRowid))!;
  }

  updateRun(id: number, patch: Partial<Omit<RunRecord, 'id' | 'projectId' | 'pipeline' | 'trigger' | 'queuedAt'>>): RunRecord {
    const entries = Object.entries(patch).filter(([key]) => key in COLUMNS);
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${COLUMNS[key]} = ?`).join(', ');
      const values = entries.map(([key, value]) =>
        key === 'artifacts' ? JSON.stringify(value ?? []) : value === undefined ? null : (value as string | number),
      );
      this.db.prepare(`UPDATE runs SET ${sets} WHERE id = ?`).run(...values, id);
    }
    return this.run(id)!;
  }

  run(id: number): RunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  runs(filter: { projectId?: number; status?: RunStatus; limit?: number } = {}): RunRecord[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (filter.projectId !== undefined) {
      where.push('project_id = ?');
      values.push(filter.projectId);
    }
    if (filter.status) {
      where.push('status = ?');
      values.push(filter.status);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return (
      this.db
        .prepare(`SELECT * FROM runs ${clause} ORDER BY id DESC LIMIT ?`)
        .all(...values, filter.limit ?? 50) as Row[]
    ).map(toRun);
  }

  secretNames(projectId: number): { name: string; updatedAt: string }[] {
    return (
      this.db
        .prepare('SELECT name, updated_at FROM secrets WHERE project_id = ? ORDER BY name')
        .all(projectId) as Row[]
    ).map((row) => ({ name: String(row.name), updatedAt: String(row.updated_at) }));
  }

  rememberSecret(projectId: number, name: string): void {
    this.db
      .prepare(
        `INSERT INTO secrets (project_id, name, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id, name) DO UPDATE SET updated_at = excluded.updated_at`,
      )
      .run(projectId, name, now());
  }

  forgetSecret(projectId: number, name: string): void {
    this.db.prepare('DELETE FROM secrets WHERE project_id = ? AND name = ?').run(projectId, name);
  }

  head(projectId: number, branch: string): string | undefined {
    const row = this.db
      .prepare('SELECT sha FROM heads WHERE project_id = ? AND branch = ?')
      .get(projectId, branch) as Row | undefined;
    return row ? String(row.sha) : undefined;
  }

  /** The last scheduled time Kiln acted on for a pipeline, as an ISO string. */
  lastScheduled(projectId: number, pipeline: string): string | undefined {
    const row = this.db
      .prepare('SELECT last_slot FROM schedules WHERE project_id = ? AND pipeline = ?')
      .get(projectId, pipeline) as Row | undefined;
    return row ? String(row.last_slot) : undefined;
  }

  setLastScheduled(projectId: number, pipeline: string, slot: string): void {
    this.db
      .prepare(
        `INSERT INTO schedules (project_id, pipeline, last_slot) VALUES (?, ?, ?)
         ON CONFLICT (project_id, pipeline) DO UPDATE SET last_slot = excluded.last_slot`,
      )
      .run(projectId, pipeline, slot);
  }

  setHead(projectId: number, branch: string, sha: string): void {
    this.db
      .prepare(
        `INSERT INTO heads (project_id, branch, sha) VALUES (?, ?, ?)
         ON CONFLICT (project_id, branch) DO UPDATE SET sha = excluded.sha`,
      )
      .run(projectId, branch, sha);
  }
}
