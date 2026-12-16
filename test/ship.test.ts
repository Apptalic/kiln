import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { shipTag, waitForNpm } from '../src/ship.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' },
  }).trim();

function checkout(files: Record<string, string>): { dir: string; origin: string } {
  const origin = mkdtempSync(join(tmpdir(), 'kiln-ship-origin-'));
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  const dir = mkdtempSync(join(tmpdir(), 'kiln-ship-'));
  git(dir, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');
  return { dir, origin };
}

const pkg = (version: string) => JSON.stringify({ name: 'demo', version });

test('a new version is tagged on the commit being built and pushed', async () => {
  const { dir, origin } = checkout({ 'package.json': pkg('1.2.0'), 'CHANGELOG.md': '# Changelog\n\n## 1.2.0\n\n- New.\n' });
  const lines: string[] = [];
  const result = await shipTag({ cwd: dir, log: (line) => lines.push(line) });
  assert.deepEqual(result, { tag: 'v1.2.0', released: true });
  assert.equal(git(origin, 'rev-parse', 'v1.2.0^{commit}'), git(dir, 'rev-parse', 'HEAD'));
  assert.match(lines.join('\n'), /Tagged v1\.2\.0/);
});

test('a tag only in Kiln’s copy, not on origin, is moved to this commit and pushed', async () => {
  const { dir, origin } = checkout({ 'package.json': pkg('1.3.0') });
  git(dir, 'tag', 'v1.3.0');
  writeFileSync(join(dir, 'README.md'), 'later\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'later');
  const result = await shipTag({ cwd: dir, log: () => undefined });
  assert.deepEqual(result, { tag: 'v1.3.0', released: true });
  assert.equal(git(origin, 'rev-parse', 'v1.3.0^{commit}'), git(dir, 'rev-parse', 'HEAD'));
});

test('a version that is already tagged is left alone', async () => {
  const { dir } = checkout({ 'package.json': pkg('1.2.0') });
  await shipTag({ cwd: dir, log: () => undefined });
  writeFileSync(join(dir, 'README.md'), 'changed\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'second');
  const lines: string[] = [];
  const result = await shipTag({ cwd: dir, log: (line) => lines.push(line) });
  assert.deepEqual(result, { tag: 'v1.2.0', released: false });
  assert.match(lines.join('\n'), /v1\.2\.0 is already released/);
});

test('a changelog without the version’s section stops the release', async () => {
  const { dir, origin } = checkout({ 'package.json': pkg('2.0.0'), 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n- New.\n' });
  await assert.rejects(shipTag({ cwd: dir, log: () => undefined }), /CHANGELOG\.md has no "## 2\.0\.0" section/);
  assert.equal(git(origin, 'tag', '--list'), '');
});

test('a version can be given instead of read from package.json', async () => {
  const { dir, origin } = checkout({ 'README.md': 'app\n', 'CHANGELOG.md': '## [3.1.0] - 2026-12-16\n' });
  const result = await shipTag({ cwd: dir, version: '3.1.0', log: () => undefined });
  assert.equal(result.tag, 'v3.1.0');
  assert.equal(git(origin, 'tag', '--list'), 'v3.1.0');
  await assert.rejects(shipTag({ cwd: dir, version: 'not a version', log: () => undefined }), /isn’t a version/);
});

test('without package.json or a version there is nothing to tag', async () => {
  const { dir } = checkout({ 'README.md': 'app\n' });
  await assert.rejects(shipTag({ cwd: dir, log: () => undefined }), /package\.json/);
});

test('waiting for npm ends once the version is served', async () => {
  const asked: string[] = [];
  let calls = 0;
  await waitForNpm({
    name: '@scope/demo',
    version: '1.2.0',
    fetch: async (url) => {
      asked.push(String(url));
      calls += 1;
      return new Response('', { status: calls < 3 ? 404 : 200 });
    },
    sleep: async () => undefined,
    timeoutMs: 60_000,
    log: () => undefined,
  });
  assert.equal(calls, 3);
  assert.equal(asked[0], 'https://registry.npmjs.org/@scope%2fdemo/1.2.0');
});

test('waiting for npm gives up after the time limit, saying what to check', async () => {
  let now = 0;
  await assert.rejects(
    waitForNpm({
      name: 'demo',
      version: '1.2.0',
      fetch: async () => new Response('', { status: 404 }),
      sleep: async (ms) => void (now += ms),
      clock: () => now,
      timeoutMs: 60_000,
      log: () => undefined,
    }),
    /demo@1\.2\.0 isn’t on npm after 1 min.*GitHub Actions/s,
  );
});
