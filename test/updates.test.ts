import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareVersions, installMethod, UpdateChecker, updateCommand, upgradeSafePath } from '../src/updates.ts';

test('compares versions the way people expect', () => {
  assert.equal(compareVersions('0.6.0', '0.5.2'), 1);
  assert.equal(compareVersions('0.5.2', '0.5.10'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1, 'a pre-release is older than the release');
  assert.equal(compareVersions('v0.6.0', '0.6.0'), 0);
});

test('knows how Kiln was installed from where it runs', () => {
  assert.equal(installMethod('/opt/homebrew/Cellar/kiln/0.5.2/libexec/lib/node_modules/kiln-ci/dist/cli.js'), 'homebrew');
  assert.equal(installMethod('/usr/local/opt/kiln/libexec/lib/node_modules/kiln-ci/dist/cli.js'), 'homebrew');
  assert.equal(installMethod('/opt/homebrew/lib/node_modules/kiln-ci/dist/cli.js'), 'npm');
  assert.equal(installMethod('/Users/me/code/kiln/src/cli.ts'), 'source');
});

test('the update command matches the install, and restarts the background Kiln', () => {
  assert.equal(updateCommand('homebrew', false), 'brew upgrade apptalic/tap/kiln');
  assert.equal(updateCommand('npm', false), 'npm install -g kiln-ci@latest');
  assert.equal(updateCommand('homebrew', true), 'brew upgrade apptalic/tap/kiln && kiln service restart');
  assert.equal(updateCommand('source', false), 'git pull && npm install');
});

test('says when a newer version is out, and asks npm only now and then', async () => {
  let asked = 0;
  let now = 0;
  const checker = new UpdateChecker({
    current: '0.5.2',
    method: 'homebrew',
    serviceInstalled: true,
    fetchLatest: async () => {
      asked++;
      return '0.6.0';
    },
    now: () => now,
  });
  const status = await checker.status();
  assert.deepEqual(status, {
    current: '0.5.2',
    latest: '0.6.0',
    updateAvailable: true,
    command: 'brew upgrade apptalic/tap/kiln && kiln service restart',
  });
  await checker.status();
  assert.equal(asked, 1, 'cached');
  now += 7 * 60 * 60 * 1000;
  await checker.status();
  assert.equal(asked, 2, 'asked again after a few hours');
});

test('no notice when up to date, offline, or switched off', async () => {
  const upToDate = await new UpdateChecker({ current: '0.6.0', method: 'npm', serviceInstalled: false, fetchLatest: async () => '0.6.0' }).status();
  assert.equal(upToDate.updateAvailable, false);

  const offline = await new UpdateChecker({
    current: '0.6.0',
    method: 'npm',
    serviceInstalled: false,
    fetchLatest: async () => {
      throw new Error('offline');
    },
  }).status();
  assert.equal(offline.updateAvailable, false);
  assert.equal(offline.latest, undefined);

  let asked = false;
  const off = await new UpdateChecker({
    current: '0.5.0',
    method: 'npm',
    serviceInstalled: false,
    disabled: true,
    fetchLatest: async () => ((asked = true), '9.9.9'),
  }).status();
  assert.equal(off.updateAvailable, false);
  assert.equal(asked, false);
});

test('the background service follows Homebrew upgrades', () => {
  const exists = () => true;
  assert.equal(
    upgradeSafePath('/opt/homebrew/Cellar/kiln/0.5.2/libexec/lib/node_modules/kiln-ci/dist/cli.js', exists),
    '/opt/homebrew/opt/kiln/libexec/lib/node_modules/kiln-ci/dist/cli.js',
  );
  assert.equal(upgradeSafePath('/opt/homebrew/Cellar/node/26.1.0/bin/node', exists), '/opt/homebrew/opt/node/bin/node');
  assert.equal(upgradeSafePath('/opt/homebrew/Cellar/node/26.1.0/bin/node', () => false), '/opt/homebrew/Cellar/node/26.1.0/bin/node');
  assert.equal(upgradeSafePath('/usr/local/bin/node', exists), '/usr/local/bin/node');
});
