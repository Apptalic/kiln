import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

test('a second Kiln on a busy port leaves the running build alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-cli-'));
  const repo = mkdtempSync(join(tmpdir(), 'kiln-cli-repo-'));
  writeFileSync(join(repo, 'kiln.yml'), 'pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const store = new Store(join(home, 'kiln.db'));
  const project = store.addProject(repo, 'Demo');
  const running = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  store.updateRun(running.id, { status: 'running', startedAt: new Date().toISOString() });

  const busy = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => busy.once('listening', resolve));
  const port = (busy.address() as AddressInfo).port;
  try {
    const result = spawnSync(process.execPath, [CLI, 'start', '--no-open', '--port', String(port)], {
      env: { ...process.env, KILN_HOME: home },
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /in use/);
    assert.equal(store.run(running.id)?.status, 'running');
  } finally {
    busy.close();
  }
});

test('kiln borrow explains a code that isn’t whole', () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-cli-'));
  const result = spawnSync(process.execPath, [CLI, 'borrow', 'add', 'kiln1:nope'], { env: { ...process.env, KILN_HOME: home }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /isn’t complete/);
});
