import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { Runner } from '../src/runner.ts';
import { FileSecrets } from '../src/secrets.ts';
import { startServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { Watcher } from '../src/watcher.ts';

const TOKEN = 'c'.repeat(48);
let server: Server;
let port: number;
let root: string;
let app: string;

function call(path: string, method = 'GET', body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Cookie: `kiln_token=${TOKEN}`,
          'X-Kiln': '1',
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'kiln-setup-root-'));
  app = join(root, 'code', 'lumen');
  const files: Record<string, string> = {
    'pubspec.yaml': 'name: lumen\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'ios/Runner.xcodeproj/project.pbxproj':
      'isa = XCBuildConfiguration;\nbuildSettings = {\nDEVELOPMENT_TEAM = ABCDE12345;\nPRODUCT_BUNDLE_IDENTIFIER = com.example.lumen;\n};\nname = Release;\n',
    'android/app/build.gradle': 'android {\n  defaultConfig {\n    applicationId "com.example.lumen"\n  }\n}\n',
  };
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(app, name)), { recursive: true });
    writeFileSync(join(app, name), body);
  }
  execFileSync('git', ['init', '-q'], { cwd: app });
  mkdirSync(join(root, 'code', 'notes'));

  const home = join(root, '.kiln');
  mkdirSync(home);
  const store = new Store(join(home, 'kiln.db'));
  const secrets = new FileSecrets(join(home, 'secrets.json'));
  const runner = new Runner({ store, home, secrets, keepAwake: false, notify: false });
  const watcher = new Watcher({ store, runner, heads: async () => new Map() });
  server = await startServer({ store, runner, watcher, secrets, token: TOKEN, port: 0, root, platform: 'darwin' });
  port = (server.address() as AddressInfo).port;
});

after(() => server.close());

test('the folder browser lists folders, git projects first, and stays inside its root', async () => {
  const listing = await call(`/api/browse?path=${encodeURIComponent(join(root, 'code'))}`);
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.json.entries.map((e: { name: string }) => e.name), ['lumen', 'notes']);
  assert.equal(listing.json.entries[0].isRepo, true);
  assert.equal((await call(`/api/browse?path=${encodeURIComponent('/etc')}`)).status, 400);
});

test('detect and preview describe the app without writing anything', async () => {
  const found = await call('/api/detect', 'POST', { path: app });
  assert.equal(found.status, 200);
  assert.equal(found.json.kind, 'flutter');
  assert.equal(found.json.ios.bundleId, 'com.example.lumen');
  assert.equal(found.json.hasConfig, false);

  const preview = await call('/api/setup/preview', 'POST', {
    path: app,
    choices: { checks: true, ios: true, android: true, watch: 'beta' },
  });
  assert.equal(preview.status, 200);
  assert.deepEqual(parseConfig(preview.json.kilnYml).pipelines.map((p) => p.id), ['checks', 'ios-beta', 'android-beta']);
  assert.ok(!existsSync(join(app, 'kiln.yml')));
});

test('setup writes kiln.yml and the Fastfile, and adds the project once', async () => {
  const done = await call('/api/setup', 'POST', {
    path: app,
    choices: { checks: true, ios: true, android: false, release: true, releaseBranch: 'main' },
  });
  assert.equal(done.status, 201);
  assert.equal(done.json.wroteFastfile, true);
  assert.deepEqual(done.json.wroteWorkflows, ['.kiln/workflows/ios-release.yml']);
  assert.match(readFileSync(join(app, '.kiln', 'workflows', 'ios-release.yml'), 'utf8'), /fastlane ios release/);
  assert.match(readFileSync(join(app, 'fastlane', 'Fastfile'), 'utf8'), /lane :release/);
  assert.match(readFileSync(join(app, 'fastlane', 'Fastfile'), 'utf8'), /com\.example\.lumen/);
  assert.deepEqual(parseConfig(readFileSync(join(app, 'kiln.yml'), 'utf8')).pipelines.map((p) => p.id), ['checks', 'ios-beta']);

  const again = await call('/api/setup', 'POST', { path: app, choices: { checks: true, ios: true } });
  assert.equal(again.status, 409);

  const detail = await call(`/api/projects/${done.json.project.id}`);
  const p8 = detail.json.secrets.find((s: { name: string }) => s.name === 'ASC_KEY_P8');
  assert.equal(p8.file, 'p8');
  assert.deepEqual(p8.usedBy.map((w: { id: string }) => w.id), ['ios-beta', 'ios-release']);
  const github = detail.json.secrets.find((s: { name: string }) => s.name === 'GITHUB_TOKEN');
  assert.deepEqual(github.usedBy, []);
  assert.match(p8.help, /Admin/);
  assert.equal(detail.json.app.bundleId, 'com.example.lumen');
});

test('nothing chosen is explained', async () => {
  const res = await call('/api/setup/preview', 'POST', { path: app, choices: {} });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /at least one/);
});

test('a key store lists its aliases and fingerprints', { skip: spawnSync('keytool', ['-help']).error !== undefined }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-ks-'));
  const file = join(dir, 'upload.jks');
  execFileSync('keytool', [
    '-genkeypair', '-keystore', file, '-storepass', 'secret123', '-keypass', 'secret123', '-alias', 'upload',
    '-keyalg', 'RSA', '-keysize', '2048', '-validity', '365', '-dname', 'CN=Test',
  ], { stdio: 'ignore' });
  const base64 = readFileSync(file).toString('base64');
  const ok = await call('/api/keystore', 'POST', { base64, password: 'secret123' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.aliases[0].alias, 'upload');
  assert.match(ok.json.aliases[0].sha1, /^([0-9A-F]{2}:){19}[0-9A-F]{2}$/);
  const wrong = await call('/api/keystore', 'POST', { base64, password: 'nope-nope' });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error, /password/);
});

test('branches can be listed for a folder being added', async () => {
  const res = await call(`/api/branches?path=${encodeURIComponent(app)}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.hasRemote, false);
  assert.equal(typeof res.json.checkedAt, 'string');
  assert.equal((await call(`/api/branches?path=${encodeURIComponent('/etc')}`)).status, 400);
});

test('a repository link is cloned into Kiln’s folder and can then be detected', async () => {
  const bare = mkdtempSync(join(tmpdir(), 'kiln-remote-app-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(bare, 'notes.git')]);
  execFileSync('git', ['add', '.'], { cwd: app });
  execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'first'], { cwd: app });
  execFileSync('git', ['push', '-q', join(bare, 'notes.git'), 'HEAD:main'], { cwd: app });
  const res = await call('/api/clone', 'POST', { url: `file://${join(bare, 'notes.git')}` });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(existsSync(join(res.json.path, 'pubspec.yaml')));
  const found = await call('/api/detect', 'POST', { path: res.json.path });
  assert.equal(found.json.kind, 'flutter');
  const bad = await call('/api/clone', 'POST', { url: 'not a link' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /repository link/);
});
