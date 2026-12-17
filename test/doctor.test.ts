import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDoctor } from '../src/doctor.ts';
import type { CommandResult, DoctorInput } from '../src/doctor.ts';

const GB = 1024 ** 3;

type Responses = Record<string, CommandResult | 'missing'>;

function input(responses: Responses, overrides: Partial<DoctorInput> = {}): DoctorInput {
  return {
    platform: 'darwin',
    nodeVersion: 'v26.5.1',
    projects: [{ id: 1, name: 'Soma', path: '/code/soma', kind: 'flutter', hasPodfile: true }],
    freeBytes: async () => 80 * GB,
    kilnUsageBytes: async () => 2 * GB,
    run: async (command, args) => {
      const key = [command, ...args].join(' ');
      const match = Object.keys(responses).find((k) => key.startsWith(k));
      const answer = match ? responses[match] : 'missing';
      if (answer === 'missing') throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      return answer;
    },
    ...overrides,
  };
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

const healthy: Responses = {
  'git --version': ok('git version 2.50.1'),
  'xcodebuild -version': ok('Xcode 26.3\nBuild version 17C52'),
  'flutter --version': ok('Flutter 3.44.8 • channel stable'),
  'fastlane --version': ok('fastlane 2.242.0'),
  'pod --version': ok('1.17.0'),
  'java -version': { code: 0, stdout: '', stderr: 'openjdk version "21.0.6" 2025-01-21' },
  'git ls-remote': ok('abc123\tHEAD'),
};

function find(checks: Awaited<ReturnType<typeof runDoctor>>, id: string) {
  const check = checks.find((c) => c.id === id);
  assert.ok(check, `no check ${id}`);
  return check;
}

test('a ready Mac passes every check, with versions', async () => {
  const checks = await runDoctor(input(healthy, { androidSdk: '/sdk' }));
  for (const check of checks) assert.notEqual(check.status, 'fail', `${check.id}: ${check.detail}`);
  assert.match(find(checks, 'xcode').detail, /26\.3/);
  assert.match(find(checks, 'flutter').detail, /3\.44\.8/);
  assert.match(find(checks, 'java').detail, /21\.0\.6/);
});

test('a missing tool fails with the command that fixes it', async () => {
  const { 'fastlane --version': _gone, ...rest } = healthy;
  const checks = await runDoctor(input(rest, { androidSdk: '/sdk' }));
  const fastlane = find(checks, 'fastlane');
  assert.equal(fastlane.status, 'fail');
  assert.equal(fastlane.fix?.command, 'brew install fastlane');
});

test('tools no project needs are not asked for', async () => {
  const checks = await runDoctor(
    input({ 'git --version': ok('git version 2.50.1'), 'git ls-remote': ok('abc\tHEAD') }, {
      projects: [{ id: 1, name: 'Site', path: '/code/site', kind: 'web', hasPodfile: false }],
    }),
  );
  for (const id of ['xcode', 'flutter', 'pod', 'java', 'android-sdk']) {
    assert.equal(find(checks, id).status, 'skip', id);
  }
});

test('an unaccepted Xcode licence is explained', async () => {
  const checks = await runDoctor(
    input({
      ...healthy,
      'xcodebuild -version': { code: 69, stdout: '', stderr: 'You have not agreed to the Xcode license agreements.' },
    }),
  );
  const xcode = find(checks, 'xcode');
  assert.equal(xcode.status, 'fail');
  assert.equal(xcode.fix?.command, 'sudo xcodebuild -license accept');
});

test('low disk space warns, very low fails, and Kiln says what it uses', async () => {
  const warn = find(await runDoctor(input(healthy, { freeBytes: async () => 16 * GB })), 'disk');
  assert.equal(warn.status, 'warn');
  assert.match(warn.detail, /16(\.\d)? GB free/);
  assert.match(warn.detail, /Kiln uses 2(\.\d)? GB/);
  const fail = find(await runDoctor(input(healthy, { freeBytes: async () => 4 * GB })), 'disk');
  assert.equal(fail.status, 'fail');
});

test('a project git can’t fetch in the background points at the SSH passphrase', async () => {
  const checks = await runDoctor(
    input({
      ...healthy,
      'git ls-remote': { code: 128, stdout: '', stderr: 'git@github.com: Permission denied (publickey).' },
    }),
  );
  const access = find(checks, 'git-access-1');
  assert.equal(access.status, 'fail');
  assert.match(access.title, /Soma/);
  assert.equal(access.fix?.command, 'ssh-add --apple-use-keychain ~/.ssh/id_ed25519');
});

test('an old Node is caught', async () => {
  const node = find(await runDoctor(input(healthy, { nodeVersion: 'v22.1.0' })), 'node');
  assert.equal(node.status, 'fail');
});

test('iOS tools are not asked for off macOS', async () => {
  const checks = await runDoctor(input(healthy, { platform: 'linux' }));
  assert.equal(find(checks, 'xcode').status, 'skip');
  assert.match(find(checks, 'xcode').detail, /Mac/);
});

test('on Linux, fixes don’t mention Homebrew or Mac folders', async () => {
  const checks = await runDoctor(
    input({}, { platform: 'linux', nodeVersion: 'v22.1.0', freeBytes: async () => 15 * GB, androidSdk: undefined, projects: [{ id: 1, name: 'App', path: '/code/app', kind: 'android', hasPodfile: false }] }),
  );
  for (const id of ['node', 'git', 'fastlane', 'java', 'android-sdk', 'disk']) {
    const check = find(checks, id);
    assert.notEqual(check.status, 'ok', id);
    const fix = `${check.fix?.text ?? ''} ${check.fix?.command ?? ''}`;
    assert.doesNotMatch(fix, /brew|Library|Xcode|Mac/, `${id}: ${fix}`);
  }
  assert.match(find(checks, 'java').fix?.text ?? '', /package manager/);
  assert.match(find(checks, 'fastlane').fix?.command ?? '', /gem install fastlane/);
  assert.equal(find(checks, 'pod').status, 'skip');
});

test('a project folder macOS blocks fails with the way to allow it', async () => {
  const checks = await runDoctor(input(healthy, { canRead: async () => 'blocked', nodePath: '/opt/homebrew/opt/node/bin/node' }));
  const check = find(checks, 'folder-access-1');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /macOS/);
  assert.equal(check.fix?.privacy, true);
  assert.equal(check.fix?.command, 'kiln service restart');
  assert.match(check.fix?.text ?? '', /\/opt\/homebrew\/opt\/node\/bin\/node/);
  assert.equal(find(checks, 'git-access-1').status, 'skip', 'git can’t run in a folder it can’t open');
});

test('a readable project folder passes quietly', async () => {
  const checks = await runDoctor(input(healthy, { canRead: async () => 'ok' }));
  assert.equal(find(checks, 'folder-access-1').status, 'ok');
});

test('the Android SDK is found where Android Studio puts it on each system', async () => {
  const { findAndroidSdk } = await import('../src/doctor.ts');
  const only = (path: string) => (p: string) => p === path;
  assert.equal(findAndroidSdk({ ANDROID_HOME: '/sdk' }, '/home/dan', only('/sdk')), '/sdk');
  assert.equal(findAndroidSdk({ ANDROID_SDK_ROOT: '/old' }, '/home/dan', only('/old')), '/old');
  assert.equal(findAndroidSdk({}, '/Users/dan', only('/Users/dan/Library/Android/sdk')), '/Users/dan/Library/Android/sdk');
  assert.equal(findAndroidSdk({}, '/home/dan', only('/home/dan/Android/Sdk')), '/home/dan/Android/Sdk');
  assert.equal(findAndroidSdk({}, '/home/dan', () => false), undefined);
});
