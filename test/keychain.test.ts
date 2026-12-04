import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { KeychainSecrets } from '../src/secrets.ts';

// Touches the real login Keychain, so it runs only when asked:
//   KILN_TEST_KEYCHAIN=1 npm test
const run = process.platform === 'darwin' && process.env.KILN_TEST_KEYCHAIN === '1';

test('the Keychain stores short and very long secrets, and removes them fully', { skip: !run }, async () => {
  const keychain = new KeychainSecrets();
  const project = 900000 + Math.floor(Math.random() * 99999);
  const short = 'line one\nline "two" with $HOME';
  const long = randomBytes(6000).toString('base64');
  try {
    await keychain.set(project, 'SHORT', short);
    await keychain.set(project, 'LONG', long);
    assert.equal(await keychain.get(project, 'SHORT'), short);
    assert.equal(await keychain.get(project, 'LONG'), long);
    await keychain.set(project, 'LONG', 'now short again');
    assert.equal(await keychain.get(project, 'LONG'), 'now short again');
    await keychain.set(project, 'LONG', long);
  } finally {
    await keychain.remove(project, 'SHORT');
    await keychain.remove(project, 'LONG');
  }
  assert.equal(await keychain.get(project, 'SHORT'), undefined);
  assert.equal(await keychain.get(project, 'LONG'), undefined);
  assert.equal(await keychain.get(project, 'LONG#1'), undefined);
});

test('two Kiln data folders never see each other’s secrets', { skip: !run }, async () => {
  const project = 900000 + Math.floor(Math.random() * 99999);
  const main = new KeychainSecrets();
  const other = new KeychainSecrets('test-ns');
  try {
    await other.set(project, 'TOKEN', 'from-the-other-folder');
    assert.equal(await main.get(project, 'TOKEN'), undefined);
    assert.equal(await other.get(project, 'TOKEN'), 'from-the-other-folder');
  } finally {
    await other.remove(project, 'TOKEN');
  }
});
