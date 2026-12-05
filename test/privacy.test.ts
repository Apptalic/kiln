import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, configReadError } from '../src/config.ts';
import { blockedByMacOS, PRIVACY_SETTINGS_URL } from '../src/privacy.ts';

const eperm = Object.assign(new Error("EPERM: operation not permitted, open '/Users/me/Documents/app/kiln.yml'"), { code: 'EPERM' });
const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });

test('macOS folder protection is told apart from a missing file', () => {
  assert.equal(blockedByMacOS(eperm, 'darwin'), true);
  assert.equal(blockedByMacOS(enoent, 'darwin'), false);
  assert.equal(blockedByMacOS(eperm, 'linux'), false, 'only macOS has this protection');
});

test('a blocked kiln.yml says macOS blocked it, not that it is missing', () => {
  const blocked = configReadError(eperm, '/Users/me/Documents/app', 'darwin');
  assert.ok(blocked instanceof ConfigError);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.message, /macOS/);
  assert.doesNotMatch(blocked.message, /kiln init/);

  const missing = configReadError(enoent, '/Users/me/Documents/app', 'darwin');
  assert.equal(missing.blocked, false);
  assert.match(missing.message, /kiln init/);
});

test('the settings link opens Full Disk Access', () => {
  assert.equal(PRIVACY_SETTINGS_URL, 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
});
