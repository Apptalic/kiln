import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MacFacts } from './lend.ts';
import type { StoreName, StorePlatform, StoreResult } from './stores.ts';

export type RunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled';
export type RunTrigger = 'manual' | 'watch' | 'cli' | 'schedule' | 'app';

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
  /** What the build sent to the app stores, as its lanes reported it. */
  stores: StoreResult[];
}

/** The newest build Kiln knows a store has, per store and track. */
export interface StoreLatest {
  platform: StorePlatform;
  store: StoreName;
  track?: string;
  version?: string;
  build: number;
  at: string;
  /** The run that sent it. */
  runId?: number;
}

/** Another app on this Mac, such as Vox, that may follow builds and start or cancel them. */
export interface ConnectedApp {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** Someone who may build on this Mac, or an invite that hasn't been used yet. */
export interface LendRecord {
  id: string;
  name: string;
  createdAt: string;
  /** When an unused invite stops working. */
  expiresAt: string;
  pairedAt?: string;
  lastUsedAt?: string;
}

/** A Mac someone lends to this computer. Its private key is in a file, not here. */
export interface BorrowRecord {
  id: string;
  name: string;
  addresses: string[];
  port: number;
  user: string;
  hostKey: string;
  addedAt: string;
  facts?: MacFacts;
  checkedAt?: string;
}

const APP_TOKEN_PREFIX = 'kiln_app_';
const fingerprint = (token: string) => createHash('sha256').update(token).digest('hex');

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
    stores: JSON.parse(String(row.stores ?? '[]')),
  };
}

function toApp(row: Row): ConnectedApp {
  return {
    id: Number(row.id),
    name: String(row.name),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? undefined : String(row.last_used_at),
  };
}

const optional = (value: string | number | null | undefined) => (value === null || value === undefined ? undefined : String(value));

function toLend(row: Row): LendRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    pairedAt: optional(row.paired_at),
    lastUsedAt: optional(row.last_used_at),
  };
}

function toBorrow(row: Row): BorrowRecord {
  const facts = optional(row.facts);
  return {
    id: String(row.id),
    name: String(row.name),
    addresses: JSON.parse(String(row.addresses)),
    port: Number(row.port),
    user: String(row.user),
    hostKey: String(row.host_key),
    addedAt: String(row.added_at),
    facts: facts ? JSON.parse(facts) : undefined,
    checkedAt: optional(row.checked_at),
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
  stores: 'stores',
};

/** Projects, run history, secret names and branch heads, in one SQLite file. */
export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file, { timeout: 5000 });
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
      CREATE TABLE IF NOT EXISTS apps (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        token_sha256 TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS lends (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        paired_at TEXT,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS borrows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        addresses TEXT NOT NULL,
        port INTEGER NOT NULL,
        user TEXT NOT NULL,
        host_key TEXT NOT NULL,
        added_at TEXT NOT NULL,
        facts TEXT,
        checked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS heads (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        branch TEXT NOT NULL,
        sha TEXT NOT NULL,
        PRIMARY KEY (project_id, branch)
      );
      CREATE TABLE IF NOT EXISTS store_latest (
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        store TEXT NOT NULL,
        track TEXT NOT NULL DEFAULT '',
        version TEXT,
        build INTEGER NOT NULL,
        at TEXT NOT NULL,
        run_id INTEGER,
        PRIMARY KEY (project_id, store, track)
      );
    `);
    const columns = (this.db.prepare('PRAGMA table_info(runs)').all() as Row[]).map((c) => c.name);
    if (!columns.includes('owner_pid')) this.db.exec('ALTER TABLE runs ADD COLUMN owner_pid INTEGER');
    if (!columns.includes('stores')) this.db.exec("ALTER TABLE runs ADD COLUMN stores TEXT NOT NULL DEFAULT '[]'");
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
        key === 'artifacts' || key === 'stores' ? JSON.stringify(value ?? []) : value === undefined ? null : (value as string | number),
      );
      this.db.prepare(`UPDATE runs SET ${sets} WHERE id = ?`).run(...values, id);
    }
    return this.run(id)!;
  }

  /**
   * Marks a queued run as running, unless another live Kiln process is
   * running a build: then nothing changes and that build is returned. One
   * write transaction, so two Kilns can't both start at once.
   */
  claimStart(id: number, pid: number, alive: (pid: number) => boolean): RunRecord | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const running = (this.db.prepare("SELECT * FROM runs WHERE status = 'running' AND id != ?").all(id) as Row[])
        .map(toRun)
        .find((run) => run.owner !== undefined && run.owner !== pid && alive(run.owner));
      if (!running) {
        this.db
          .prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?")
          .run(now(), id);
      }
      this.db.exec('COMMIT');
      return running;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Remembers a build a store now has, unless Kiln already knows of a newer one. */
  rememberInStore(projectId: number, entry: StoreLatest): void {
    const track = entry.track ?? '';
    const before = this.db
      .prepare('SELECT build FROM store_latest WHERE project_id = ? AND store = ? AND track = ?')
      .get(projectId, entry.store, track) as Row | undefined;
    if (before && Number(before.build) > entry.build) return;
    this.db
      .prepare(
        `INSERT INTO store_latest (project_id, platform, store, track, version, build, at, run_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, store, track) DO UPDATE SET
           platform = excluded.platform,
           version = CASE WHEN excluded.build = store_latest.build THEN COALESCE(excluded.version, store_latest.version) ELSE excluded.version END,
           run_id = CASE WHEN excluded.build = store_latest.build THEN COALESCE(excluded.run_id, store_latest.run_id) ELSE excluded.run_id END,
           build = excluded.build,
           at = excluded.at`,
      )
      .run(projectId, entry.platform, entry.store, track, entry.version ?? null, entry.build, entry.at, entry.runId ?? null);
  }

  latestInStores(projectId: number): StoreLatest[] {
    return (
      this.db
        .prepare('SELECT * FROM store_latest WHERE project_id = ? ORDER BY platform, store, track')
        .all(projectId) as Row[]
    ).map((row) => {
      const entry: StoreLatest = {
        platform: row.platform as StorePlatform,
        store: row.store as StoreName,
        track: row.track ? String(row.track) : undefined,
        version: row.version === null ? undefined : String(row.version),
        build: Number(row.build),
        at: String(row.at),
        runId: row.run_id === null ? undefined : Number(row.run_id),
      };
      for (const key of Object.keys(entry) as (keyof StoreLatest)[]) if (entry[key] === undefined) delete entry[key];
      return entry;
    });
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

  apps(): ConnectedApp[] {
    return (this.db.prepare('SELECT * FROM apps ORDER BY id').all() as Row[]).map(toApp);
  }

  /** The token is shown once; Kiln keeps only its SHA-256. */
  connectApp(name: string): { app: ConnectedApp; token: string } {
    const token = APP_TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const result = this.db
      .prepare('INSERT INTO apps (name, token_sha256, created_at) VALUES (?, ?, ?)')
      .run(name, fingerprint(token), now());
    const row = this.db.prepare('SELECT * FROM apps WHERE id = ?').get(Number(result.lastInsertRowid)) as Row;
    return { app: toApp(row), token };
  }

  appByToken(token: string): ConnectedApp | undefined {
    if (!token.startsWith(APP_TOKEN_PREFIX)) return undefined;
    const row = this.db.prepare('SELECT * FROM apps WHERE token_sha256 = ?').get(fingerprint(token)) as Row | undefined;
    if (!row) return undefined;
    const usedAt = now();
    this.db.prepare('UPDATE apps SET last_used_at = ? WHERE id = ?').run(usedAt, Number(row.id));
    return toApp({ ...row, last_used_at: usedAt });
  }

  removeApp(id: number): void {
    this.db.prepare('DELETE FROM apps WHERE id = ?').run(id);
  }

  /** Runs [work] while no other Kiln process can change the database. */
  locked<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  lends(): LendRecord[] {
    return (this.db.prepare('SELECT * FROM lends ORDER BY created_at, id').all() as Row[]).map(toLend);
  }

  lend(id: string): LendRecord | undefined {
    const row = this.db.prepare('SELECT * FROM lends WHERE id = ?').get(id) as Row | undefined;
    return row && toLend(row);
  }

  addLend(lend: { id: string; name: string; expiresAt: string }): void {
    this.db.prepare('INSERT INTO lends (id, name, created_at, expires_at) VALUES (?, ?, ?, ?)').run(lend.id, lend.name, now(), lend.expiresAt);
  }

  /** True only for the first caller, so an invite works once. */
  pairLend(id: string): boolean {
    return this.db.prepare('UPDATE lends SET paired_at = ? WHERE id = ? AND paired_at IS NULL').run(now(), id).changes === 1;
  }

  touchLend(id: string): void {
    this.db.prepare('UPDATE lends SET last_used_at = ? WHERE id = ?').run(now(), id);
  }

  removeLend(id: string): void {
    this.db.prepare('DELETE FROM lends WHERE id = ?').run(id);
  }

  borrows(): BorrowRecord[] {
    return (this.db.prepare('SELECT * FROM borrows ORDER BY added_at, id').all() as Row[]).map(toBorrow);
  }

  borrow(id: string): BorrowRecord | undefined {
    const row = this.db.prepare('SELECT * FROM borrows WHERE id = ?').get(id) as Row | undefined;
    return row && toBorrow(row);
  }

  addBorrow(mac: { id: string; name: string; addresses: string[]; port: number; user: string; hostKey: string }): void {
    this.db
      .prepare('INSERT INTO borrows (id, name, addresses, port, user, host_key, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(mac.id, mac.name, JSON.stringify(mac.addresses), mac.port, mac.user, mac.hostKey, now());
  }

  saveFacts(id: string, facts: MacFacts): void {
    this.db.prepare('UPDATE borrows SET facts = ?, checked_at = ? WHERE id = ?').run(JSON.stringify(facts), now(), id);
  }

  removeBorrow(id: string): void {
    this.db.prepare('DELETE FROM borrows WHERE id = ?').run(id);
  }
}
