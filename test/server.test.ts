import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Runner } from '../src/runner.ts';
import { FileSecrets } from '../src/secrets.ts';
import { startServer } from '../src/server.ts';
import type { Server } from 'node:http';
import { UpdateChecker } from '../src/updates.ts';
import { Store } from '../src/store.ts';
import { Watcher } from '../src/watcher.ts';

const TOKEN = 'a'.repeat(48);
let server: Server;
let port: number;
let projectId: number;
let sharedStore: Store;
let sharedRunner: Runner;

function call(
  path: string,
  options: { method?: string; host?: string; cookie?: boolean; kiln?: boolean; body?: unknown; bearer?: string } = {},
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          Host: options.host ?? `127.0.0.1:${port}`,
          ...(options.cookie === false ? {} : { Cookie: `kiln_token=${TOKEN}` }),
          ...(options.kiln ? { 'X-Kiln': '1' } : {}),
          ...(options.bearer ? { Authorization: `Bearer ${options.bearer}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

before(async () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-srv-'));
  const repo = mkdtempSync(join(tmpdir(), 'kiln-srv-repo-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'kiln.yml'), 'pipelines:\n  build:\n    secrets: [API_KEY]\n    steps:\n      - run: "true"\n');
  const store = new Store(join(home, 'kiln.db'));
  const secrets = new FileSecrets(join(home, 'secrets.json'));
  const runner = new Runner({ store, home, secrets, keepAwake: false, notify: false });
  const watcher = new Watcher({ store, runner, heads: async () => new Map() });
  projectId = store.addProject(repo, 'Demo').id;
  sharedStore = store;
  sharedRunner = runner;
  const updates = new UpdateChecker({ current: '0.5.2', method: 'npm', serviceInstalled: false, fetchLatest: async () => '0.6.0' });
  server = await startServer({ store, runner, watcher, secrets, token: TOKEN, port: 0, updates, platform: 'darwin' });
  port = (server.address() as AddressInfo).port;
});

after(() => server.close());

test('refuses any host name other than localhost', async () => {
  assert.equal((await call('/api/state', { host: 'evil.example:80' })).status, 421);
});

test('refuses requests without the token', async () => {
  assert.equal((await call('/api/state', { cookie: false })).status, 401);
  assert.equal((await call('/', { cookie: false })).status, 401);
});

test('the token link sets a private cookie and sends you on', async () => {
  const res = await call(`/?token=${TOKEN}`, { cookie: false });
  assert.equal(res.status, 302);
  assert.match(String(res.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.equal((await call(`/?token=${'b'.repeat(48)}`, { cookie: false })).status, 401);
});

test('the link can land on a Kiln page, never another site', async () => {
  const inside = await call(`/?token=${TOKEN}&next=${encodeURIComponent('#/run/3')}`, { cookie: false });
  assert.equal(inside.headers.location, '/#/run/3');
  const outside = await call(`/?token=${TOKEN}&next=${encodeURIComponent('//evil.example')}`, { cookie: false });
  assert.equal(outside.headers.location, '/');
});

test('changes need the X-Kiln header', async () => {
  const res = await call(`/api/projects/${projectId}/secrets/API_KEY`, { method: 'PUT', body: { value: 'x1234' } });
  assert.equal(res.status, 403);
});

test('secrets are saved but never sent back', async () => {
  const put = await call(`/api/projects/${projectId}/secrets/API_KEY`, {
    method: 'PUT',
    kiln: true,
    body: { value: 'very-secret-value' },
  });
  assert.equal(put.status, 200);
  const detail = await call(`/api/projects/${projectId}`);
  assert.equal(detail.status, 200);
  assert.doesNotMatch(detail.body, /very-secret-value/);
  const secret = JSON.parse(detail.body).secrets.find((s: { name: string }) => s.name === 'API_KEY');
  assert.equal(secret.set, true);
});

test('bad secret names and unknown pipelines are refused with a reason', async () => {
  const name = await call(`/api/projects/${projectId}/secrets/lower`, { method: 'PUT', kiln: true, body: { value: 'x' } });
  assert.equal(name.status, 400);
  const run = await call(`/api/projects/${projectId}/runs`, { method: 'POST', kiln: true, body: { pipeline: 'nope' } });
  assert.equal(run.status, 400);
  assert.match(run.body, /No pipeline/);
});

test('downloads only serve a run’s own files', async () => {
  const res = await call('/api/runs/1/artifacts/..%2F..%2Fkiln.db');
  assert.equal(res.status, 404);
});

test('the page is served with a strict content policy', async () => {
  const res = await call('/');
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-security-policy']), /default-src 'self'/);
});

test('the sidebar shows a running build ahead of one queued after it (#9)', async () => {
  const running = sharedStore.createRun({ projectId, pipeline: 'build', trigger: 'manual' });
  sharedStore.updateRun(running.id, { status: 'running', startedAt: new Date().toISOString() });
  sharedStore.createRun({ projectId, pipeline: 'build', trigger: 'watch' });
  const state = JSON.parse((await call('/api/state')).body);
  const project = state.projects.find((p: { id: number }) => p.id === projectId);
  assert.equal(project.lastRun.id, running.id);
  assert.equal(project.lastRun.status, 'running');
});

test('Check my Mac lists its checks, and clearing build copies reports what it freed', async () => {
  const checks = JSON.parse((await call('/api/doctor')).body).checks;
  assert.ok(checks.some((c: { id: string }) => c.id === 'disk'));
  assert.ok(checks.every((c: { status: string }) => ['ok', 'warn', 'fail', 'skip'].includes(c.status)));
  const cleared = await call('/api/doctor/clear', { method: 'POST', kiln: true });
  assert.equal(cleared.status, 200);
  assert.equal(typeof JSON.parse(cleared.body).freed, 'number');
});

test('tells the page when a newer Kiln is out', async () => {
  const res = await call('/api/version');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    current: '0.5.2',
    latest: '0.6.0',
    updateAvailable: true,
    command: 'npm install -g kiln-ci@latest',
  });
  assert.equal((await call('/api/version', { cookie: false })).status, 401);
});

test('restarting needs the background service', async () => {
  // Kiln 0.14.0 and older pass their own service name to builds, including this test when Kiln runs it.
  const before = { xpc: process.env.XPC_SERVICE_NAME, kiln: process.env.KILN_SERVICE };
  delete process.env.XPC_SERVICE_NAME;
  delete process.env.KILN_SERVICE;
  try {
    const res = await call('/api/restart', { method: 'POST', kiln: true });
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, /background/);
    assert.equal(JSON.parse((await call('/api/state')).body).restartable, false);
  } finally {
    if (before.xpc !== undefined) process.env.XPC_SERVICE_NAME = before.xpc;
    if (before.kiln !== undefined) process.env.KILN_SERVICE = before.kiln;
  }
});

function readEvents(path: string, until: (text: string) => boolean, bearer?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const auth = bearer ? { Authorization: `Bearer ${bearer}` } : { Cookie: `kiln_token=${TOKEN}` };
    const req = request(
      { host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, ...auth } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
          if (until(text)) {
            req.destroy();
            resolve(text);
          }
        });
      },
    );
    req.on('error', (error) => (error.message.includes('aborted') || error.message.includes('socket hang up') ? undefined : reject(error)));
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('No such event arrived.'));
    });
    req.end();
  });
}

test('a build kiln run is doing in another process shows as the running build, with its log live', async () => {
  const cliProcess = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    for (const stale of sharedStore.runs({ status: 'running' })) sharedStore.updateRun(stale.id, { status: 'failed' });
    const run = sharedStore.createRun({ projectId, pipeline: 'build', trigger: 'cli', owner: cliProcess.pid });
    sharedStore.updateRun(run.id, { status: 'running', startedAt: new Date().toISOString() });
    const state = JSON.parse((await call('/api/state')).body);
    assert.equal(state.activeRunId, run.id);

    const log = sharedRunner.logPath(run.id);
    mkdirSync(join(log, '..'), { recursive: true });
    writeFileSync(log, 'first line\n');
    const events = readEvents(`/api/runs/${run.id}/events`, (text) => text.includes('later line'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    appendFileSync(log, 'later line\n');
    const text = await events;
    assert.match(text, /first line/);
    assert.match(text, /later line/);
    sharedStore.updateRun(run.id, { status: 'passed', finishedAt: new Date().toISOString() });
  } finally {
    cliProcess.kill();
  }
});

test('workflows can be duplicated, edited and deleted from the page', async () => {
  const spec = {
    title: 'Production',
    branches: ['main'],
    schedule: '',
    timeout: 45,
    steps: [{ name: 'Ship', run: 'echo ship' }],
    artifacts: [],
    secrets: ['API_KEY'],
  };
  const path = `/api/projects/${projectId}/workflows`;
  assert.equal((await call(path, { method: 'POST', body: { id: 'production', spec } })).status, 403);
  const created = await call(path, { method: 'POST', kiln: true, body: { id: 'production', from: 'build', spec } });
  assert.equal(created.status, 201);
  assert.equal(JSON.parse(created.body).file, '.kiln/workflows/production.yml');
  let detail = JSON.parse((await call(`/api/projects/${projectId}`)).body);
  const production = detail.pipelines.find((p: { id: string }) => p.id === 'production');
  assert.deepEqual(production.branches, ['main']);
  assert.deepEqual(production.steps, [{ name: 'Ship', run: 'echo ship' }]);
  assert.equal(production.file, '.kiln/workflows/production.yml');

  const bad = await call(`${path}/production`, { method: 'PUT', kiln: true, body: { spec: { ...spec, schedule: 'someday' } } });
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body).error, /schedule/);
  const saved = await call(`${path}/production`, { method: 'PUT', kiln: true, body: { spec: { ...spec, branches: ['main', 'hotfix/*'] } } });
  assert.equal(saved.status, 200);
  detail = JSON.parse((await call(`/api/projects/${projectId}`)).body);
  assert.deepEqual(detail.pipelines.find((p: { id: string }) => p.id === 'production').branches, ['main', 'hotfix/*']);

  assert.equal((await call(`${path}/production`, { method: 'DELETE', kiln: true })).status, 200);
  detail = JSON.parse((await call(`/api/projects/${projectId}`)).body);
  assert.deepEqual(detail.pipelines.map((p: { id: string }) => p.id), ['build']);
  const last = await call(`${path}/build`, { method: 'DELETE', kiln: true });
  assert.equal(last.status, 400);
});

async function connectApp(name = 'Vox'): Promise<{ id: number; token: string }> {
  const created = await call('/api/apps', { method: 'POST', kiln: true, body: { name } });
  assert.equal(created.status, 201);
  const body = JSON.parse(created.body);
  return { id: body.app.id, token: body.token };
}

test('connected apps are added from the page, listed without their tokens, and removed', async () => {
  const { id, token } = await connectApp();
  const list = await call('/api/apps');
  assert.equal(list.status, 200);
  assert.ok(JSON.parse(list.body).some((app: { id: number; name: string }) => app.id === id && app.name === 'Vox'));
  assert.doesNotMatch(list.body, new RegExp(token));

  assert.equal((await call('/api/apps', { method: 'POST', kiln: true, body: { name: '  ' } })).status, 400);

  assert.equal((await call('/api/v1/state', { cookie: false, bearer: token })).status, 200);
  assert.equal((await call(`/api/apps/${id}`, { method: 'DELETE', kiln: true })).status, 200);
  assert.equal((await call('/api/v1/state', { cookie: false, bearer: token })).status, 401);
});

test('an app sees projects, workflows and runs, but no paths, logs or secrets', async () => {
  const { token } = await connectApp();
  const state = await call('/api/v1/state', { cookie: false, bearer: token });
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.equal(body.v, 1);
  const demo = body.projects.find((p: { id: number }) => p.id === projectId);
  assert.equal(demo.name, 'Demo');
  assert.deepEqual(demo.pipelines, [{ id: 'build', title: 'build' }]);
  assert.ok(Array.isArray(demo.runs));
  assert.equal(demo.path, undefined);
  assert.doesNotMatch(state.body, /kiln-srv-repo/);

  for (const path of ['/api/state', '/api/runs', `/api/projects/${projectId}`, `/api/projects/${projectId}/secrets`]) {
    assert.equal((await call(path, { cookie: false, bearer: token })).status, 401, path);
  }
  assert.equal((await call('/api/apps', { method: 'POST', cookie: false, bearer: token, body: { name: 'More' } })).status, 401);
  assert.equal((await call('/api/v1/state', { cookie: false, bearer: 'kiln_app_nope' })).status, 401);
  assert.equal((await call('/api/v1/state', { cookie: false })).status, 401);
});

test('an app can start a workflow and cancel the run, and hears about it on the event stream', async () => {
  const { token } = await connectApp();
  const heard = readEvents('/api/v1/events', (text) => text.includes('kiln.run.queued'), token);
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(
    (await call(`/api/v1/projects/${projectId}/runs`, { method: 'POST', cookie: false, bearer: token, body: { pipeline: 'nope' } })).status,
    400,
  );
  const started = await call(`/api/v1/projects/${projectId}/runs`, {
    method: 'POST',
    cookie: false,
    bearer: token,
    body: { pipeline: 'build' },
  });
  assert.equal(started.status, 201);
  const run = JSON.parse(started.body);
  assert.equal(run.trigger, 'app');
  assert.equal(run.pipeline.id, 'build');

  const text = await heard;
  const data = JSON.parse(text.split('event: kiln.run.queued\ndata: ')[1].split('\n')[0]);
  assert.equal(data.v, 1);
  assert.equal(data.run.project.name, 'Demo');

  const fetched = await call(`/api/v1/runs/${run.id}`, { cookie: false, bearer: token });
  assert.equal(fetched.status, 200);
  assert.equal(JSON.parse(fetched.body).id, run.id);

  const cancelled = await call(`/api/v1/runs/${run.id}/cancel`, { method: 'POST', cookie: false, bearer: token });
  assert.equal(cancelled.status, 200);
  assert.equal((await call('/api/v1/runs/999999', { cookie: false, bearer: token })).status, 404);
});
