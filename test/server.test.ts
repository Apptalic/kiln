import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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

function call(
  path: string,
  options: { method?: string; host?: string; cookie?: boolean; kiln?: boolean; body?: unknown } = {},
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
  const watcher = new Watcher({ store, runner, lsRemote: async () => undefined });
  projectId = store.addProject(repo, 'Demo').id;
  sharedStore = store;
  const updates = new UpdateChecker({ current: '0.5.2', method: 'npm', serviceInstalled: false, fetchLatest: async () => '0.6.0' });
  server = await startServer({ store, runner, watcher, secrets, token: TOKEN, port: 0, updates });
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
  const res = await call('/api/restart', { method: 'POST', kiln: true });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /background/);
  assert.equal(JSON.parse((await call('/api/state')).body).restartable, false);
});
