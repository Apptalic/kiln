import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cloneRepo, listGithubRepos, parseRepoUrl } from '../src/github-repos.ts';

test('reads every common way of writing a repository link', () => {
  const expected = { host: 'github.com', owner: 'Apptalic', name: 'kiln' };
  for (const input of [
    'https://github.com/Apptalic/kiln',
    'https://github.com/Apptalic/kiln.git',
    'https://github.com/Apptalic/kiln/',
    'git@github.com:Apptalic/kiln.git',
    'ssh://git@github.com/Apptalic/kiln.git',
    'Apptalic/kiln',
    '  github.com/Apptalic/kiln  ',
  ]) {
    const parsed = parseRepoUrl(input);
    assert.deepEqual({ host: parsed.host, owner: parsed.owner, name: parsed.name }, expected, input);
  }
  assert.equal(parseRepoUrl('https://gitlab.com/team/app.git').host, 'gitlab.com');
  assert.throws(() => parseRepoUrl('not a link'), /repository link/);
  assert.throws(() => parseRepoUrl('https://github.com/only-owner'), /repository link/);
  assert.throws(() => parseRepoUrl('https://github.com/a/b; rm -rf ~'), /repository link/);
});

test('clones into Kiln’s folder, and reuses an earlier clone', async () => {
  const bare = mkdtempSync(join(tmpdir(), 'kiln-origin-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(bare, 'app.git')]);
  const seed = mkdtempSync(join(tmpdir(), 'kiln-seed-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: seed });
  writeFileSync(join(seed, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
  execFileSync('git', ['add', '.'], { cwd: seed });
  execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'first'], { cwd: seed });
  execFileSync('git', ['push', '-q', join(bare, 'app.git'), 'main'], { cwd: seed });

  const reposDir = mkdtempSync(join(tmpdir(), 'kiln-repos-'));
  const url = `file://${join(bare, 'app.git')}`;
  const first = await cloneRepo({ input: url, reposDir });
  assert.ok(existsSync(join(first.path, 'pubspec.yaml')));
  assert.equal(first.reused, false);
  const again = await cloneRepo({ input: url, reposDir });
  assert.equal(again.path, first.path);
  assert.equal(again.reused, true);
});

test('a link that can’t be cloned says why', async () => {
  const reposDir = mkdtempSync(join(tmpdir(), 'kiln-repos-'));
  await assert.rejects(
    cloneRepo({ input: `file://${join(tmpdir(), 'kiln-not-a-repo-xyz', 'none.git')}`, reposDir }),
    /couldn’t be cloned|not found|access/i,
  );
});

test('lists your repositories and your organisations’, newest first', async () => {
  const calls: string[] = [];
  const result = await listGithubRepos(async (command, args) => {
    calls.push([command, ...args].join(' '));
    if (args[0] === 'auth') return { code: 0, stdout: '', stderr: 'Logged in to github.com' };
    if (args[0] === 'api') return { code: 0, stdout: 'Apptalic\n', stderr: '' };
    const owner = args[2] && !args[2].startsWith('--') ? args[2] : 'me';
    const repos =
      owner === 'Apptalic'
        ? [{ nameWithOwner: 'Apptalic/Soma', isPrivate: true, description: 'Cycle app', url: 'u', sshUrl: 's', updatedAt: '2026-12-04T00:00:00Z' }]
        : [{ nameWithOwner: 'me/site', isPrivate: false, description: '', url: 'u2', sshUrl: 's2', updatedAt: '2026-11-01T00:00:00Z' }];
    return { code: 0, stdout: JSON.stringify(repos), stderr: '' };
  });
  assert.equal(result.available, true);
  assert.deepEqual(result.repos.map((r) => r.fullName), ['Apptalic/Soma', 'me/site']);
  assert.equal(result.repos[0].private, true);
  assert.ok(calls.some((c) => c.includes('repo list Apptalic')));
});

test('without the GitHub CLI, or logged out, it says how to fix it', async () => {
  const missing = await listGithubRepos(async () => {
    throw Object.assign(new Error('nope'), { code: 'ENOENT' });
  });
  assert.equal(missing.available, false);
  assert.match(missing.reason ?? '', /brew install gh/);

  const loggedOut = await listGithubRepos(async () => ({ code: 1, stdout: '', stderr: 'not logged in' }));
  assert.equal(loggedOut.available, false);
  assert.match(loggedOut.reason ?? '', /gh auth login/);
});
