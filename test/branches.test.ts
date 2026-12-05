import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listBranches } from '../src/branches.ts';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function setup() {
  const remote = mkdtempSync(join(tmpdir(), 'kiln-remote-'));
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const repo = mkdtempSync(join(tmpdir(), 'kiln-local-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'beta');
  git(repo, 'push', '-q', 'origin', 'beta');
  git(repo, 'checkout', '-q', '-b', 'only-here');
  git(repo, 'checkout', '-q', 'main');
  // A branch someone else pushed, which this Mac has never checked out.
  git(repo, 'push', '-q', 'origin', 'main:release/1.2');
  return { repo, remote };
}

test('lists branches from the Mac and the remote, and where each one is', async () => {
  const { repo } = setup();
  const list = await listBranches(repo);
  assert.equal(list.current, 'main');
  assert.equal(list.hasRemote, true);
  assert.equal(list.remoteError, undefined);
  const byName = Object.fromEntries(list.branches.map((b) => [b.name, b]));
  assert.deepEqual(byName.main, { name: 'main', local: true, remote: true, current: true });
  assert.deepEqual(byName.beta, { name: 'beta', local: true, remote: true, current: false });
  assert.deepEqual(byName['release/1.2'], { name: 'release/1.2', local: false, remote: true, current: false });
  assert.deepEqual(byName['only-here'], { name: 'only-here', local: true, remote: false, current: false });
  assert.equal(list.branches[0].name, 'main', 'the current branch comes first');
});

test('a project with no remote lists its own branches', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'kiln-solo-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  git(repo, 'branch', 'beta');
  const list = await listBranches(repo);
  assert.equal(list.hasRemote, false);
  assert.deepEqual(list.branches.map((b) => b.name), ['main', 'beta']);
});

test('an unreachable remote still lists local branches and says why', async () => {
  const { repo } = setup();
  git(repo, 'remote', 'set-url', 'origin', join(tmpdir(), 'kiln-no-such-remote'));
  const list = await listBranches(repo);
  assert.ok(list.remoteError);
  assert.ok(list.branches.some((b) => b.name === 'beta' && b.local));
});
