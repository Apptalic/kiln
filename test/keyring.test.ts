import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSecretStore, KeyringSecrets, keyringWorks, pickSecretStore } from '../src/secrets.ts';

/** A stand-in for secret-tool that keeps each item in a file, as the real keyring would. */
function fakeSecretTool(options: { broken?: boolean } = {}): { tool: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-keyring-'));
  const tool = join(dir, 'secret-tool');
  writeFileSync(
    tool,
    `#!/bin/bash
${options.broken ? 'echo "Cannot autolaunch D-Bus without X11 $DISPLAY" >&2; exit 1' : ''}
cmd="$1"; shift
[ "$cmd" = store ] && shift
key=$(printf '%s_' "$@" | tr -c 'A-Za-z0-9_' '_')
file="${dir}/item-$key"
case "$cmd" in
  # Like GNOME Keyring, storing again adds a second item, and lookup finds the first.
  # secret-tool reads at most 8192 bytes from stdin.
  store) if [ -f "$file" ]; then head -c 8192 > "$file.second"; else head -c 8192 > "$file"; fi ;;
  lookup) [ -f "$file" ] || exit 1; cat "$file" ;;
  clear) rm -f "$file" "$file.second" ;;
esac
`,
  );
  chmodSync(tool, 0o755);
  return { tool, dir };
}

test('Linux keeps secrets in the system keyring when there is one', () => {
  assert.equal(pickSecretStore({ platform: 'darwin', keyring: false, fileHasSecrets: false }), 'keychain');
  assert.equal(pickSecretStore({ platform: 'linux', keyring: true, fileHasSecrets: false }), 'keyring');
  assert.equal(pickSecretStore({ platform: 'linux', keyring: false, fileHasSecrets: false }), 'file', 'servers and WSL have no keyring');
  assert.equal(pickSecretStore({ platform: 'linux', keyring: true, fileHasSecrets: true }), 'file', 'secrets already saved stay where they are');
});

test('the store chosen first is kept, even if the keyring is locked when Kiln starts', () => {
  assert.equal(pickSecretStore({ platform: 'linux', keyring: false, fileHasSecrets: false, remembered: 'keyring' }), 'keyring');
  assert.equal(pickSecretStore({ platform: 'linux', keyring: true, fileHasSecrets: false, remembered: 'file' }), 'file');
  assert.equal(pickSecretStore({ platform: 'darwin', keyring: false, fileHasSecrets: false, remembered: 'file' }), 'keychain');
});

test('Kiln remembers which store it chose', () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = createSecretStore(join(home, 'secrets.json'), '', { platform: 'linux', keyring: () => false, choiceFile: join(home, 'secrets-store') });
  assert.equal(store.kind, 'private file');
  assert.equal(readFileSync(join(home, 'secrets-store'), 'utf8').trim(), 'file');
  const again = createSecretStore(join(home, 'secrets.json'), '', { platform: 'linux', keyring: () => true, choiceFile: join(home, 'secrets-store') });
  assert.equal(again.kind, 'private file');
});

test('the keyring stores multi-line secrets exactly, and removes them', async () => {
  const { tool } = fakeSecretTool();
  const keyring = new KeyringSecrets('', tool);
  const value = 'line one\nline "two" with $HOME\n';
  await keyring.set(7, 'KEY', value);
  assert.equal(await keyring.get(7, 'KEY'), value);
  await keyring.set(7, 'KEY', 'replaced');
  assert.equal(await keyring.get(7, 'KEY'), 'replaced');
  assert.equal(await keyring.get(8, 'KEY'), undefined);
  await keyring.remove(7, 'KEY');
  assert.equal(await keyring.get(7, 'KEY'), undefined);
});

test('a secret longer than secret-tool reads at once, like an Android key store, comes back whole', async () => {
  const { tool } = fakeSecretTool();
  const keyring = new KeyringSecrets('', tool);
  const long = 'k'.repeat(30000);
  await keyring.set(7, 'JKS', long);
  assert.equal(await keyring.get(7, 'JKS'), long);
  await keyring.set(7, 'JKS', 'short now');
  assert.equal(await keyring.get(7, 'JKS'), 'short now');
  await keyring.remove(7, 'JKS');
  assert.equal(await keyring.get(7, 'JKS'), undefined);
});

test('two Kiln data folders never see each other’s keyring items', async () => {
  const { tool } = fakeSecretTool();
  await new KeyringSecrets('other', tool).set(7, 'KEY', 'from the other folder');
  assert.equal(await new KeyringSecrets('', tool).get(7, 'KEY'), undefined);
});

test('a value never appears in secret-tool’s arguments', async () => {
  const { tool, dir } = fakeSecretTool();
  await new KeyringSecrets('', tool).set(7, 'KEY', 'TOPSECRET');
  assert.ok(readdirSync(dir).every((name) => !name.includes('TOPSECRET')));
});

test('a keyring that can’t be reached, or no secret-tool, counts as no keyring', () => {
  assert.equal(keyringWorks(fakeSecretTool().tool), true);
  assert.equal(keyringWorks(fakeSecretTool({ broken: true }).tool), false);
  assert.equal(keyringWorks('/nowhere/secret-tool'), false);
});

test('saving fails with a plain message when the keyring refuses', async () => {
  const keyring = new KeyringSecrets('', fakeSecretTool({ broken: true }).tool);
  await assert.rejects(keyring.set(7, 'KEY', 'TOPSECRET'), (error: Error) => {
    assert.match(error.message, /keyring/);
    assert.doesNotMatch(error.message, /TOPSECRET/);
    return true;
  });
});

// Touches a real keyring, so it runs only when asked (the Linux job on GitHub does):
//   KILN_TEST_KEYRING=1 npm test
const realKeyring = process.platform === 'linux' && process.env.KILN_TEST_KEYRING === '1';

test('the real system keyring stores, replaces and removes a secret', { skip: !realKeyring }, async () => {
  assert.equal(keyringWorks(), true);
  const keyring = new KeyringSecrets('kiln-test');
  const value = `line one\nline "two"\n${'x'.repeat(30000)}`;
  try {
    await keyring.set(1, 'KEY', value);
    assert.equal(await keyring.get(1, 'KEY'), value);
    await keyring.set(1, 'KEY', 'short');
    assert.equal(await keyring.get(1, 'KEY'), 'short');
  } finally {
    await keyring.remove(1, 'KEY');
  }
  assert.equal(await keyring.get(1, 'KEY'), undefined);
});
