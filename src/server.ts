import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { CONFIG_FILE, ConfigError, hasConfig, loadConfig, readConfig } from './config.ts';
import { addWorkflow, deleteWorkflow, saveWorkflow, writeNewWorkflows } from './workflows.ts';
import type { WorkflowSpec } from './workflows.ts';
import { blockedExplanation, nodeProgram, PRIVACY_SETTINGS_URL } from './privacy.ts';
import { keystoreAliases, testAppStoreConnect, testGooglePlay } from './connect.ts';
import { listBranches } from './branches.ts';
import { cloneRepo, listGithubRepos } from './github-repos.ts';
import type { RepoListing } from './github-repos.ts';
import type { BranchList } from './branches.ts';
import { detectProject } from './detect.ts';
import { describeSchedule } from './schedule.ts';
import { appEvent, appRun, EventTracker } from './events.ts';
import { folderBytes, liveDoctorInput, runDoctor } from './doctor.ts';
import { choicesFrom, describeSecret, generateSetup } from './generate.ts';
import { isDone } from './runner.ts';
import type { LogEvent, Runner } from './runner.ts';
import type { SecretStore } from './secrets.ts';
import type { UpdateChecker } from './updates.ts';
import type { BorrowRecord, RunRecord, Store } from './store.ts';
import type { Watcher } from './watcher.ts';
import type { Borrower } from './borrow.ts';
import { openSharingSettings } from './lend.ts';
import type { Lender } from './lend.ts';
import { PairError } from './ssh.ts';
import { storeLabel, storeView } from './stores.ts';
import { underService } from './service.ts';

export interface ServerOptions {
  store: Store;
  runner: Runner;
  watcher: Watcher;
  secrets: SecretStore;
  token: string;
  port: number;
  /** The folder the folder browser and setup may use. Defaults to your home folder. */
  root?: string;
  /** The system Kiln runs on. Defaults to this one; tests set it. */
  platform?: NodeJS.Platform;
  /** Who may build on this Mac. */
  lender?: Lender;
  /** The Macs this computer may use. */
  borrower?: Borrower;
  /** Tells the page when a newer Kiln is out. Left out in tests. */
  updates?: UpdateChecker;
}

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
const MAX_BODY = 1024 * 1024;

function readSpec(value: unknown): WorkflowSpec {
  const spec = (value ?? {}) as Record<string, unknown>;
  const strings = (list: unknown) => (Array.isArray(list) ? list.map((item) => String(item)) : []);
  const timeout = Number(spec.timeout);
  if (typeof spec.title !== 'string' || !spec.title.trim()) throw new HttpError(400, 'Give the workflow a name.');
  if (!Number.isFinite(timeout) || timeout <= 0) throw new HttpError(400, 'The time limit should be a number of minutes.');
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  return {
    title: spec.title,
    branches: strings(spec.branches),
    schedule: typeof spec.schedule === 'string' ? spec.schedule : '',
    timeout,
    steps: steps.map((raw) => {
      const step = (raw ?? {}) as Record<string, unknown>;
      return { name: String(step.name ?? ''), run: String(step.run ?? '') };
    }),
    artifacts: strings(spec.artifacts),
    secrets: strings(spec.secrets),
  };
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'That request is too large.');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'That request was not valid JSON.');
  }
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

function sameToken(a: string | undefined, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '');
  return match?.[1];
}

export function startServer(options: ServerOptions): Promise<Server> {
  const { store, runner, watcher, secrets, token, port } = options;
  const platform = options.platform ?? process.platform;
  let allowedHosts = new Set<string>();


  function inHome(raw: unknown): string {
    const home = options.root ?? homedir();
    const text = String(raw ?? '').trim().replace(/^~(?=\/|$)/, home);
    const path = resolve(text || home);
    if (path !== home && !path.startsWith(`${home}${sep}`)) {
      throw new HttpError(400, 'Kiln only looks inside your home folder.');
    }
    return path;
  }

  async function secretValues(projectId: number, names: string[]) {
    const values: Record<string, string> = {};
    for (const name of names) {
      const value = await secrets.get(projectId, name);
      if (!value) throw new HttpError(400, `Add ${describeSecret(name).label} first.`);
      values[name] = value;
    }
    return values;
  }


let repoCache: { at: number; listing: RepoListing } | undefined;
  const branchCache = new Map<string, { at: number; list: BranchList }>();
  async function branchesFor(path: string, refresh: boolean): Promise<BranchList & { checkedAt: string }> {
    const cached = branchCache.get(path);
    if (!refresh && cached && Date.now() - cached.at < 30_000) {
      return { ...cached.list, checkedAt: new Date(cached.at).toISOString() };
    }
    const list = await listBranches(path);
    const at = Date.now();
    branchCache.set(path, { at, list });
    return { ...list, checkedAt: new Date(at).toISOString() };
  }

  async function projectDetail(id: number) {
    const project = store.project(id);
    if (!project) throw new HttpError(404, 'No such project.');
    let pipelines: { id: string; title: string; secrets: string[] }[] = [];
    let error: string | undefined;
    let blocked: { explanation: string; nodePath: string } | undefined;
    let required: string[] = [];
    try {
      const config = await loadConfig(project.path);
      pipelines = config.pipelines.map((p) => ({
        id: p.id,
        title: p.title,
        watch: p.watch,
        branches: p.branches,
        file: p.file,
        schedule: p.schedule && describeSchedule(p.schedule),
        scheduleText: p.scheduleText,
        steps: p.steps,
        artifacts: p.artifacts,
        secrets: p.secrets,
        timeoutMinutes: p.timeoutMinutes,
      }));
      required = [...new Set(config.pipelines.flatMap((p) => p.secrets))].sort();
    } catch (e) {
      error = (e as Error).message;
      if (e instanceof ConfigError && e.blocked) {
        const nodePath = nodeProgram();
        blocked = { explanation: blockedExplanation(nodePath), nodePath };
      }
    }
    const app = await detectProject(project.path).catch(() => undefined);
    const saved = store.secretNames(id);
    const names = [...new Set([...required, ...saved.map((s) => s.name), 'GITHUB_TOKEN'])].sort();
    const home = homedir();
    return {
      ...project,
      displayPath: project.path.startsWith(`${home}/`) ? `~${project.path.slice(home.length)}` : project.path,
      configFile: CONFIG_FILE,
      app: app && { kind: app.kind, bundleId: app.ios?.bundleId, packageName: app.android?.packageName },
      exists: existsSync(project.path),
      pipelines,
      error,
      blocked,
      watch: watcher.status(id),
      secrets: names.map((name) => ({
        ...describeSecret(name),
        name,
        required: required.includes(name),
        optional: name === 'GITHUB_TOKEN' && !required.includes(name),
        set: saved.some((s) => s.name === name),
        updatedAt: saved.find((s) => s.name === name)?.updatedAt,
        usedBy: pipelines.filter((p) => p.secrets.includes(name)).map((p) => ({ id: p.id, title: p.title })),
      })),
      runs: store.runs({ projectId: id, limit: 30 }),
      inStores: store.latestInStores(id).map((entry) => ({ ...entry, label: storeLabel(entry.store, entry.track) })),
    };
  }

  function streamEvents(req: IncomingMessage, res: ServerResponse, runId?: number) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    const sendEvent = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let tail: NodeJS.Timeout | undefined;
    let readMore = () => undefined as void;
    if (runId !== undefined) {
      const log = runner.logPath(runId);
      const current = store.run(runId);
      // A "kiln run" in another process writes this log: follow the file.
      if (current && current.owner !== runner.pid && !isDone(current.status)) {
        let offset = 0;
        const decoder = new StringDecoder('utf8');
        readMore = () => {
          if (!existsSync(log)) return;
          const size = statSync(log).size;
          if (size <= offset) return;
          const buffer = Buffer.alloc(size - offset);
          const fd = openSync(log, 'r');
          try {
            offset += readSync(fd, buffer, 0, buffer.length, offset);
          } finally {
            closeSync(fd);
          }
          const text = decoder.write(buffer);
          if (text) sendEvent('log', { runId, text });
        };
        readMore();
        tail = setInterval(readMore, 500);
      } else if (existsSync(log)) {
        sendEvent('log', { runId, text: readFileSync(log, 'utf8') });
      } else if (current && isDone(current.status)) {
        sendEvent('log', { runId, text: 'This run’s log was cleared to save space. Kiln keeps the logs and files of each project’s latest runs.\n' });
      }
      if (current) sendEvent('run', current);
    }
    const onRun = (run: RunRecord) => {
      if (runId === undefined || run.id === runId) {
        if (tail && isDone(run.status)) {
          readMore();
          clearInterval(tail);
          tail = undefined;
        }
        sendEvent('run', run);
      }
    };
    const onLog = (event: LogEvent) => {
      if (event.runId === runId) sendEvent('log', event);
    };
    runner.on('run', onRun);
    if (runId !== undefined) runner.on('log', onLog);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      clearInterval(tail);
      runner.off('run', onRun);
      runner.off('log', onLog);
    });
  }

  function pipelineTitles(projectPath: string): Map<string, string> {
    try {
      return new Map(readConfig(projectPath).pipelines.map((p) => [p.id, p.title]));
    } catch {
      return new Map();
    }
  }

  function namesFor(run: RunRecord, req: IncomingMessage) {
    const project = store.project(run.projectId);
    return {
      projectName: project?.name ?? '',
      pipelineTitle: (project && pipelineTitles(project.path).get(run.pipeline)) ?? run.pipeline,
      baseUrl: `http://${req.headers.host}`,
    };
  }

  function streamAppEvents(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(': kiln events v1\n\n');
    const tracker = new EventTracker();
    const onRun = (run: RunRecord) => {
      const type = tracker.next(run);
      if (!type) return;
      res.write(`event: ${type}\ndata: ${JSON.stringify(appEvent(type, run, namesFor(run, req)))}\n\n`);
    };
    runner.on('run', onRun);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      runner.off('run', onRun);
    });
  }

  /** What connected apps may do: follow builds, start a workflow, cancel a run. */
  async function handleAppApi(req: IncomingMessage, res: ServerResponse, parts: string[]) {
    const method = req.method ?? 'GET';
    const id = Number(parts[1]);
    if (parts[0] === 'state' && parts.length === 1 && method === 'GET') {
      return send(res, 200, {
        v: 1,
        activeRunId: runner.busyRunId ?? null,
        projects: store.projects().map((project) => {
          const titles = pipelineTitles(project.path);
          const names = (run: RunRecord) => ({
            projectName: project.name,
            pipelineTitle: titles.get(run.pipeline) ?? run.pipeline,
            baseUrl: `http://${req.headers.host}`,
          });
          return {
            id: project.id,
            name: project.name,
            pipelines: [...titles].map(([pipelineId, title]) => ({ id: pipelineId, title })),
            runs: store.runs({ projectId: project.id, limit: 10 }).map((run) => appRun(run, names(run))),
          };
        }),
      });
    }
    if (parts[0] === 'events' && parts.length === 1 && method === 'GET') return streamAppEvents(req, res);
    if (parts[0] === 'projects' && parts[2] === 'runs' && parts.length === 3 && method === 'POST') {
      if (!Number.isInteger(id) || !store.project(id)) throw new HttpError(404, 'No such project.');
      const body = await readJson(req);
      try {
        const run = runner.enqueue({
          projectId: id,
          pipeline: String(body.pipeline ?? ''),
          branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
          trigger: 'app',
        });
        return send(res, 201, appRun(run, namesFor(run, req)));
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    }
    if (parts[0] === 'runs' && Number.isInteger(id)) {
      const run = store.run(id);
      if (!run) throw new HttpError(404, 'No such run.');
      if (parts.length === 2 && method === 'GET') return send(res, 200, appRun(run, namesFor(run, req)));
      if (parts[2] === 'cancel' && parts.length === 3 && method === 'POST') {
        return send(res, 200, { cancelled: runner.cancel(id) });
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && req.headers['x-kiln'] !== '1') {
      throw new HttpError(403, 'Missing the X-Kiln header.');
    }
    const parts = path.split('/').filter(Boolean).slice(1);
    const id = Number(parts[1]);

    if (parts[0] === 'state' && method === 'GET') {
      return send(res, 200, {
        projects: store.projects().map((p) => {
          // A running build matters more than one waiting behind it.
          const recent = store.runs({ projectId: p.id, limit: 20 });
          return { ...p, lastRun: recent.find((r) => r.status === 'running') ?? recent[0] };
        }),
        activeRunId: runner.busyRunId,
        secretsKind: secrets.kind,
        onMac: platform === 'darwin',
        restartable: underService(),
      });
    }
    if (parts[0] === 'events' && method === 'GET') return streamEvents(req, res);
    if (parts[0] === 'v1') return handleAppApi(req, res, parts.slice(1));
    if (parts[0] === 'apps') {
      if (parts.length === 1 && method === 'GET') return send(res, 200, store.apps());
      if (parts.length === 1 && method === 'POST') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name.trim().slice(0, 60) : '';
        if (!name) throw new HttpError(400, 'Give the app a name, such as Vox.');
        return send(res, 201, store.connectApp(name));
      }
      if (parts.length === 2 && Number.isInteger(id) && method === 'DELETE') {
        store.removeApp(id);
        return send(res, 200, { ok: true });
      }
    }
    if (parts[0] === 'lend' && options.lender) {
      const lender = options.lender;
      if (parts.length === 1 && method === 'GET') {
        return send(res, 200, { people: lender.list(), remoteLogin: lender.supported && Boolean(await lender.hostKey()) });
      }
      if (parts.length === 1 && method === 'POST') {
        const { code, lend } = await lender.invite(String((await readJson(req)).name ?? ''));
        return send(res, 201, { code, person: lend });
      }
      if (parts[1] === 'settings' && method === 'POST') {
        if (lender.supported) openSharingSettings();
        return send(res, 200, { ok: true });
      }
      if (parts.length === 2 && method === 'DELETE') {
        lender.remove(parts[1]);
        return send(res, 200, { ok: true });
      }
    }
    if (parts[0] === 'borrow' && options.borrower) {
      const borrower = options.borrower;
      const mac = ({ id, name, addedAt, facts, checkedAt }: BorrowRecord) => ({ id, name, addedAt, facts, checkedAt });
      if (parts.length === 1 && method === 'GET') return send(res, 200, borrower.list().map(mac));
      if (parts.length === 1 && method === 'POST') return send(res, 201, mac(await borrower.add(String((await readJson(req)).code ?? ''))));
      if (parts[1] === 'look' && method === 'POST') return send(res, 200, await borrower.look(String((await readJson(req)).code ?? '')));
      if (parts.length === 3 && parts[2] === 'check' && method === 'POST') return send(res, 200, mac(await borrower.check(parts[1])));
      if (parts.length === 2 && method === 'DELETE') return send(res, 200, await borrower.remove(parts[1]));
    }
    if (parts[0] === 'restart' && method === 'POST') {
      if (!underService()) {
        throw new HttpError(400, 'Kiln isn’t running in the background, so it can’t restart itself. Stop it and run kiln again.');
      }
      if (runner.activeRunId !== undefined) throw new HttpError(409, 'A build is running. Restart when it has finished.');
      send(res, 202, { restarting: true });
      // launchd (KeepAlive) and systemd (Restart=always) start it again straight away.
      setTimeout(() => process.exit(0), 300);
      return;
    }
    if (parts[0] === 'privacy' && method === 'POST') {
      if (process.platform !== 'darwin') throw new HttpError(400, 'This is only needed on macOS.');
      const body = await readJson(req);
      const args = body.action === 'reveal' ? ['-R', nodeProgram()] : [PRIVACY_SETTINGS_URL];
      execFile('open', args, () => undefined);
      return send(res, 200, { ok: true });
    }
    if (parts[0] === 'version' && method === 'GET') {
      const status = await options.updates?.status();
      return send(res, 200, status ?? { updateAvailable: false });
    }



    if (parts[0] === 'doctor') {
      const workspaces = dirname(runner.workspaceDir(0));
      if (parts.length === 1 && method === 'GET') {
        return send(res, 200, { checks: await runDoctor(await liveDoctorInput(store, dirname(workspaces))) });
      }
      if (parts[1] === 'clear' && method === 'POST') {
        if (runner.busyRunId !== undefined) {
          throw new HttpError(409, 'A build is running. Clear the build copies when it has finished.');
        }
        const freed = await folderBytes(workspaces);
        await rm(workspaces, { recursive: true, force: true });
        return send(res, 200, { freed });
      }
    }
    if (parts[0] === 'browse' && method === 'GET') {
      const path = inHome(url.searchParams.get('path'));
      if (!existsSync(path) || !statSync(path).isDirectory()) throw new HttpError(404, `There's no folder at "${path}".`);
      const entries = readdirSync(path, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'Library')
        .map((e) => ({ name: e.name, path: join(path, e.name), isRepo: existsSync(join(path, e.name, '.git')) }))
        .sort((a, b) => Number(b.isRepo) - Number(a.isRepo) || a.name.localeCompare(b.name));
      const home = options.root ?? homedir();
      return send(res, 200, {
        path,
        display: path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path,
        parent: path === home ? null : dirname(path),
        isRepo: existsSync(join(path, '.git')),
        entries,
      });
    }


    if (parts[0] === 'github' && parts[1] === 'repos' && method === 'GET') {
      if (!repoCache || url.searchParams.has('refresh') || Date.now() - repoCache.at > 5 * 60_000) {
        repoCache = { at: Date.now(), listing: await listGithubRepos() };
      }
      return send(res, 200, { ...repoCache.listing, checkedAt: new Date(repoCache.at).toISOString() });
    }
    if (parts[0] === 'clone' && method === 'POST') {
      const body = await readJson(req);
      const reposDir = join(dirname(dirname(runner.workspaceDir(0))), 'repos');
      try {
        const cloned = await cloneRepo({ input: String(body.url ?? ''), reposDir });
        return send(res, 200, { path: inHome(cloned.path), reused: cloned.reused, name: cloned.link.name });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, (error as Error).message);
      }
    }
    if (parts[0] === 'branches' && method === 'GET') {
      const path = inHome(url.searchParams.get('path'));
      if (!existsSync(join(path, '.git'))) throw new HttpError(400, 'That folder is not a git repository.');
      return send(res, 200, await branchesFor(path, url.searchParams.has('refresh')));
    }
    if (parts[0] === 'detect' && method === 'POST') {
      const path = inHome((await readJson(req)).path);
      if (!existsSync(join(path, '.git'))) throw new HttpError(400, 'That folder is not a git repository.');
      return send(res, 200, {
        ...(await detectProject(path)),
        path,
        hasConfig: hasConfig(path),
        added: store.projectByPath(path)?.id,
      });
    }
    if (parts[0] === 'setup' && method === 'POST') {
      const body = await readJson(req);
      const path = inHome(body.path);
      if (!existsSync(join(path, '.git'))) throw new HttpError(400, 'That folder is not a git repository.');
      const detected = await detectProject(path);
      if (!detected.supported) throw new HttpError(400, detected.notSupportedReason ?? 'This app can’t be set up yet.');
      let setup;
      try {
        setup = generateSetup(detected, choicesFrom(body.choices, platform));
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
      if (parts[1] === 'preview') return send(res, 200, setup);
      if (existsSync(join(path, CONFIG_FILE)) && body.overwrite !== true) {
        throw new HttpError(409, `${CONFIG_FILE} already exists in this project.`);
      }
      await writeFile(join(path, CONFIG_FILE), setup.kilnYml);
      if (setup.fastfile) {
        await mkdir(join(path, 'fastlane'), { recursive: true });
        await writeFile(join(path, 'fastlane', 'Fastfile'), setup.fastfile);
      }
      const wroteWorkflows = writeNewWorkflows(path, setup.workflows);
      const project = store.addProject(path, detected.name);
      return send(res, 201, { project, missingLanes: setup.missingLanes, wroteFastfile: Boolean(setup.fastfile), wroteWorkflows });
    }
    if (parts[0] === 'keystore' && method === 'POST') {
      const body = await readJson(req);
      if (typeof body.base64 !== 'string' || typeof body.password !== 'string') {
        throw new HttpError(400, 'Add the key store file and its password.');
      }
      try {
        return send(res, 200, { aliases: await keystoreAliases(body.base64, body.password) });
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    }
    if (parts[0] === 'projects') {
      if (parts.length === 1 && method === 'POST') {
        const body = await readJson(req);
        const path = String(body.path ?? '').trim().replace(/^~(?=\/)/, process.env.HOME ?? '~');
        if (!path || !existsSync(path) || !statSync(path).isDirectory()) {
          throw new HttpError(400, `There's no folder at "${path}".`);
        }
        if (!existsSync(join(path, '.git'))) {
          throw new HttpError(400, 'That folder is not a git repository.');
        }
        const given = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
        const fromConfig = await loadConfig(path).then((c) => c.name).catch(() => undefined);
        return send(res, 201, store.addProject(path, given ?? fromConfig));
      }
      if (!Number.isInteger(id)) throw new HttpError(404, 'No such project.');
      if (parts.length === 2 && method === 'GET') return send(res, 200, await projectDetail(id));
      if (parts.length === 2 && method === 'DELETE') {
        for (const secret of store.secretNames(id)) await secrets.remove(id, secret.name);
        store.removeProject(id);
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'runs' && method === 'POST') {
        const body = await readJson(req);
        try {
          const run = runner.enqueue({
            projectId: id,
            pipeline: String(body.pipeline ?? ''),
            branch: typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined,
            trigger: 'manual',
          });
          return send(res, 201, run);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      }
      if (parts[2] === 'workflows') {
        const project = store.project(id);
        if (!project) throw new HttpError(404, 'No such project.');
        try {
          if (parts.length === 3 && method === 'POST') {
            const body = await readJson(req);
            const from = typeof body.from === 'string' && body.from ? body.from : undefined;
            const file = addWorkflow(project.path, String(body.id ?? '').trim(), readSpec(body.spec), from);
            void watcher.tick();
            return send(res, 201, { file });
          }
          const workflow = decodeURIComponent(parts[3] ?? '');
          if (parts.length === 4 && method === 'PUT') {
            const body = await readJson(req);
            const file = saveWorkflow(project.path, workflow, readSpec(body.spec));
            void watcher.tick();
            return send(res, 200, { file });
          }
          if (parts.length === 4 && method === 'DELETE') {
            const file = deleteWorkflow(project.path, workflow);
            void watcher.tick();
            return send(res, 200, { file });
          }
        } catch (error) {
          if (error instanceof ConfigError) throw new HttpError(400, error.message);
          throw error;
        }
      }
      if (parts[2] === 'branches' && method === 'GET') {
        const project = store.project(id);
        if (!project) throw new HttpError(404, 'No such project.');
        return send(res, 200, await branchesFor(project.path, url.searchParams.has('refresh')));
      }
      if (parts[2] === 'test' && method === 'POST') {
        const project = store.project(id);
        if (!project) throw new HttpError(404, 'No such project.');
        const detected = await detectProject(project.path);
        if (parts[3] === 'appstore') {
          if (!detected.ios?.bundleId) throw new HttpError(400, 'Kiln couldn’t find this app’s iOS bundle ID.');
          const v = await secretValues(id, ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8']);
          return send(res, 200, await testAppStoreConnect({
            keyId: v.ASC_KEY_ID, issuerId: v.ASC_ISSUER_ID, p8: v.ASC_KEY_P8, bundleId: detected.ios.bundleId,
          }));
        }
        if (parts[3] === 'play') {
          if (!detected.android?.packageName) throw new HttpError(400, 'Kiln couldn’t find this app’s Android package name.');
          const v = await secretValues(id, ['PLAY_JSON_KEY']);
          return send(res, 200, await testGooglePlay({ json: v.PLAY_JSON_KEY, packageName: detected.android.packageName }));
        }
      }
      if (parts[2] === 'stores' && parts[3] === 'check' && method === 'POST') {
        const project = store.project(id);
        if (!project) throw new HttpError(404, 'No such project.');
        const detected = await detectProject(project.path);
        const saved = new Set(store.secretNames(id).map((s) => s.name));
        const has = (names: string[]) => names.every((name) => saved.has(name));
        const checks: { label: string; ok: boolean; message: string }[] = [];
        const at = new Date().toISOString();
        if (detected.ios?.bundleId) {
          const names = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8'];
          if (!has(names)) {
            checks.push({ label: 'TestFlight', ok: false, message: 'Add the App Store Connect key under Secrets first.' });
          } else {
            const v = await secretValues(id, names);
            const result = await testAppStoreConnect({ keyId: v.ASC_KEY_ID, issuerId: v.ASC_ISSUER_ID, p8: v.ASC_KEY_P8, bundleId: detected.ios.bundleId });
            if (result.latest) {
              store.rememberInStore(id, { platform: 'ios', store: 'testflight', version: result.version, build: result.latest, at });
            }
            checks.push({
              label: 'TestFlight',
              ok: result.ok,
              message: result.ok ? (result.latest ? `Newest build: ${result.latest}${result.version ? ` (version ${result.version})` : ''}.` : 'No builds yet.') : result.message,
            });
          }
        }
        if (detected.android?.packageName) {
          if (!has(['PLAY_JSON_KEY'])) {
            checks.push({ label: 'Play internal testing', ok: false, message: 'Add the Google Play key under Secrets first.' });
          } else {
            const v = await secretValues(id, ['PLAY_JSON_KEY']);
            const result = await testGooglePlay({ json: v.PLAY_JSON_KEY, packageName: detected.android.packageName });
            if (result.latest) {
              store.rememberInStore(id, { platform: 'android', store: 'play', track: 'internal', build: result.latest, at });
            }
            checks.push({
              label: 'Play internal testing',
              ok: result.ok,
              message: result.ok ? (result.latest ? `Newest version code: ${result.latest}.` : 'No releases yet.') : result.message,
            });
          }
        }
        if (!checks.length) throw new HttpError(400, 'Kiln found no iOS or Android app in this project to look up.');
        return send(res, 200, {
          checks,
          inStores: store.latestInStores(id).map((entry) => ({ ...entry, label: storeLabel(entry.store, entry.track) })),
        });
      }
      if (parts[2] === 'secrets' && parts[3]) {
        const name = parts[3];
        if (!SECRET_NAME.test(name)) throw new HttpError(400, 'Secret names are UPPER_CASE, like ASC_KEY_ID.');
        if (!store.project(id)) throw new HttpError(404, 'No such project.');
        if (method === 'PUT') {
          const body = await readJson(req);
          const value = typeof body.value === 'string' ? body.value : '';
          if (!value) throw new HttpError(400, 'The secret is empty.');
          await secrets.set(id, name, value);
          store.rememberSecret(id, name);
          return send(res, 200, { ok: true });
        }
        if (method === 'DELETE') {
          await secrets.remove(id, name);
          store.forgetSecret(id, name);
          return send(res, 200, { ok: true });
        }
      }
    }

    if (parts[0] === 'runs') {
      if (parts.length === 1 && method === 'GET') {
        const projectId = url.searchParams.get('projectId');
        return send(res, 200, store.runs({ projectId: projectId ? Number(projectId) : undefined, limit: 100 }));
      }
      const run = store.run(id);
      if (!run) throw new HttpError(404, 'No such run.');
      if (parts.length === 2 && method === 'GET') {
        const others = run.commit
          ? store
              .runs({ projectId: run.projectId, limit: 50 })
              .filter((other) => other.id !== run.id && other.commit === run.commit)
              .flatMap((other) => other.stores)
          : [];
        return send(res, 200, {
          ...run,
          project: store.project(run.projectId),
          storeView: storeView(run.status, run.stores, others),
        });
      }
      if (parts[2] === 'events' && method === 'GET') return streamEvents(req, res, id);
      if (parts[2] === 'log' && method === 'GET') {
        const log = runner.logPath(id);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return existsSync(log) ? createReadStream(log).pipe(res) : res.end('');
      }
      if (parts[2] === 'cancel' && method === 'POST') {
        return send(res, 200, { cancelled: runner.cancel(id) });
      }
      if (parts[2] === 'artifacts' && parts[3] && method === 'GET') {
        const name = basename(decodeURIComponent(parts[3]));
        const file = join(runner.artifactsDir(id), name);
        if (!run.artifacts.includes(name) || !existsSync(file)) throw new HttpError(404, 'No such file.');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
          'Content-Length': statSync(file).size,
        });
        return createReadStream(file).pipe(res);
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  function serveUi(res: ServerResponse, path: string) {
    const file = path === '/' ? 'index.html' : basename(path);
    const full = join(UI_DIR, file);
    if (!existsSync(full)) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[extname(full)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    createReadStream(full).pipe(res);
  }

  const server = createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) {
        res.writeHead(421).end('Kiln only answers on localhost.');
        return;
      }
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const given = url.searchParams.get('token');
      if (given && sameToken(given, token)) {
        const next = url.searchParams.get('next') ?? '';
        res.writeHead(302, {
          'Set-Cookie': `kiln_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
          Location: /^#\/[\w/-]*$/.test(next) ? `/${next}` : '/',
        });
        res.end();
        return;
      }
      const appToken = url.pathname.startsWith('/api/v1/') ? bearer(req) : undefined;
      if (appToken) {
        if (!store.appByToken(appToken)) {
          send(res, 401, { error: 'That app token isn’t connected. Connect the app again in Kiln.' });
          return;
        }
        await handleAppApi(req, res, url.pathname.split('/').filter(Boolean).slice(2));
        return;
      }
      if (!sameToken(cookie(req, 'kiln_token'), token)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Open Kiln with the link "kiln" printed in your terminal.');
        return;
      }
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url.pathname, url);
      else serveUi(res, url.pathname);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof PairError ? 400 : 500;
      if (!res.headersSent) send(res, status, { error: (error as Error).message });
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actual = (server.address() as AddressInfo).port;
      allowedHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
      resolve(server);
    });
  });
}
