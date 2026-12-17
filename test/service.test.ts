import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchAgent, serviceCommands, serviceFile, serviceKind, systemdUnit, underService } from '../src/service.ts';

const paths = { node: '/usr/bin/node', cli: '/opt/kiln/dist/cli.js', home: '/home/dan/.kiln', path: '/usr/local/bin:/usr/bin' };

test('macOS uses launchd and Linux uses a systemd user service', () => {
  assert.equal(serviceKind('darwin'), 'launchd');
  assert.equal(serviceKind('linux'), 'systemd');
  assert.equal(serviceKind('win32'), undefined);
  assert.equal(serviceFile('launchd', '/Users/dan'), '/Users/dan/Library/LaunchAgents/dev.kiln-ci.plist');
  assert.equal(serviceFile('systemd', '/home/dan'), '/home/dan/.config/systemd/user/kiln-ci.service');
});

test('the systemd unit starts Kiln at login, restarts it, and logs to Kiln’s folder', () => {
  const unit = systemdUnit(paths);
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/kiln\/dist\/cli.js" start --no-open$/m);
  assert.match(unit, /^Environment="KILN_HOME=\/home\/dan\/.kiln"$/m);
  assert.match(unit, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin"$/m);
  assert.match(unit, /^Environment="KILN_SERVICE=1"$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^StandardOutput=append:\/home\/dan\/.kiln\/logs\/kiln.out.log$/m);
  assert.match(unit, /^StandardError=append:\/home\/dan\/.kiln\/logs\/kiln.err.log$/m);
  assert.match(unit, /^WantedBy=default.target$/m);
});

test('the systemd unit escapes quotes, backslashes and percent signs', () => {
  const unit = systemdUnit({ ...paths, node: '/home/dan/my "odd" \\ dir/node', path: '/a%b' });
  assert.match(unit, /^ExecStart="\/home\/dan\/my \\"odd\\" \\\\ dir\/node" /m);
  assert.match(unit, /^Environment="PATH=\/a%%b"$/m);
});

test('the launchd agent also marks itself as the background Kiln', () => {
  const plist = launchAgent(paths);
  assert.match(plist, /<key>KILN_SERVICE<\/key><string>1<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<string>\/opt\/kiln\/dist\/cli.js<\/string>/);
});

test('installing, restarting and removing run the right commands', () => {
  const plist = '/Users/dan/Library/LaunchAgents/dev.kiln-ci.plist';
  assert.deepEqual(serviceCommands('launchd', 'install', plist, false), [['launchctl', 'load', '-w', plist]]);
  assert.deepEqual(serviceCommands('launchd', 'restart', plist, true), [
    ['launchctl', 'unload', plist],
    ['launchctl', 'load', '-w', plist],
  ]);
  assert.deepEqual(serviceCommands('systemd', 'install', 'x', false), [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', '--now', 'kiln-ci.service'],
  ]);
  assert.deepEqual(serviceCommands('systemd', 'restart', 'x', true), [
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', 'kiln-ci.service'],
    ['systemctl', '--user', 'restart', 'kiln-ci.service'],
  ]);
  assert.deepEqual(serviceCommands('systemd', 'uninstall', 'x', true), [['systemctl', '--user', 'disable', '--now', 'kiln-ci.service']]);
});

test('the background Kiln is recognised on both systems', () => {
  assert.equal(underService({ KILN_SERVICE: '1' }, 'linux'), true);
  assert.equal(underService({ KILN_SERVICE: '1' }, 'darwin'), true);
  assert.equal(underService({ XPC_SERVICE_NAME: 'dev.kiln-ci' }, 'darwin'), true, 'agents installed before this change');
  assert.equal(underService({ XPC_SERVICE_NAME: 'dev.kiln-ci' }, 'linux'), false);
  assert.equal(underService({}, 'linux'), false);
});
