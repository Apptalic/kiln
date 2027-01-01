import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Borrower } from '../src/borrow.ts';
import { Lender } from '../src/lend.ts';
import {
  authorizedLine,
  callMac,
  createKeyPair,
  decodeInvite,
  editAuthorizedKeys,
  encodeInvite,
  inviteKey,
  isPublicKey,
  plainText,
  sshArgs,
  updateAuthorizedKeys,
} from '../src/ssh.ts';
import { Store } from '../src/store.ts';

const ID = '0123456789abcdef';
const pair = createKeyPair();
const invite = {
  id: ID,
  name: 'Tunde’s Mac',
  addresses: ['tundes-mac.local', '192.168.1.20'],
  port: 22,
  user: 'tunde',
  hostKey: createKeyPair().publicKey,
  seed: pair.seed,
  expires: Math.floor(Date.now() / 1000) + 3600,
};
const folder = () => mkdtempSync(join(tmpdir(), 'kiln-pair-'));
const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

function lender(platform: NodeJS.Platform = 'darwin') {
  const home = folder();
  const store = new Store(join(home, 'kiln.db'));
  const authorizedKeys = join(home, 'keys');
  const run = async () => ({ code: 1, stdout: '', stderr: '' });
  return { store, authorizedKeys, mac: new Lender({ store, home, node: '/node', cli: '/cli', platform, authorizedKeys, run }) };
}

test('ssh-keygen reads the keys Kiln writes', () => {
  const file = join(folder(), 'key');
  writeFileSync(file, pair.privateKey, { mode: 0o600 });
  const pub = execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' });
  assert.equal(pub.trim().split(' ').slice(0, 2).join(' '), pair.publicKey);
});

test('an invite code survives being wrapped by a chat app', () => {
  const code = encodeInvite(invite);
  assert.ok(code.length < 450, `${code.length} characters`);
  assert.deepEqual(decodeInvite(code), invite);
  assert.equal(inviteKey(decodeInvite(code)), pair.privateKey);
  assert.deepEqual(decodeInvite(`  ${code.match(/.{1,40}/g)!.join('\n ')}\n`), invite);
});

test('a cut, changed or expired code is refused in plain words', () => {
  const code = encodeInvite(invite);
  assert.throws(() => decodeInvite(code.slice(0, -4)), /isn’t complete/);
  assert.throws(() => decodeInvite(code.replace(/.(?=.{20}$)/, (c) => (c === 'A' ? 'B' : 'A'))), /isn’t complete/);
  assert.throws(() => decodeInvite('hello'), /isn’t complete/);
  assert.throws(() => decodeInvite(encodeInvite({ ...invite, expires: 1000 })), /run out/);
});

test('a code can’t smuggle options into ssh', () => {
  const bad = [{ addresses: ['-oProxyCommand=x'] }, { user: '-lroot' }, { id: '../../etc' }, { port: 0 }, { addresses: [] }, { addresses: ['a b'] }];
  for (const change of bad) {
    assert.throws(() => decodeInvite(encodeInvite({ ...invite, ...change })), /isn’t complete/, JSON.stringify(change));
  }
});

test('ssh ignores your own settings and accepts only the pinned Mac', () => {
  const args = sshArgs(invite, 'tundes-mac.local', { key: '/a b/key', knownHosts: '/a b/100%/known' });
  assert.deepEqual(args.slice(0, 2), ['-F', 'none']);
  for (const wanted of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'IdentityAgent=none', 'UserKnownHostsFile="/a b/100%%/known"']) {
    assert.ok(args.includes(wanted), wanted);
  }
  assert.deepEqual(args.slice(-3), ['--', 'tundes-mac.local', 'kiln']);
});

test('only one bare ed25519 key is accepted', () => {
  assert.ok(isPublicKey(pair.publicKey));
  const bad = [`${pair.publicKey} me@home`, `${pair.publicKey}\nssh-ed25519 AAAA`, `command="sh" ${pair.publicKey}`, 'ssh-rsa AAAA', 7, undefined];
  for (const key of bad) assert.ok(!isPublicKey(key), String(key));
});

test('names from another computer can’t control your terminal', () => {
  assert.equal(plainText('Bad\u001b[2J\nMac\u202e'), 'Bad [2J Mac');
  assert.equal(plainText('x'.repeat(200)).length, 60);
});

test('a borrower’s key may start one fixed command and nothing else', () => {
  const line = authorizedLine({ id: ID, publicKey: pair.publicKey, program: '/Users/tunde/.kiln/lend/serve' });
  assert.equal(line, `restrict,command="'/Users/tunde/.kiln/lend/serve' ${ID}" ${pair.publicKey} kiln-lend:${ID}`);
  const unused = authorizedLine({ id: ID, publicKey: pair.publicKey, program: '/serve', invite: new Date(2027, 0, 2, 3, 4, 5) });
  assert.match(unused, /^restrict,command="'\/serve' 0123456789abcdef invite",expiry-time="20270102030405" /);
  assert.throws(() => authorizedLine({ id: ID, publicKey: pair.publicKey, program: '/a"b' }), /safe line/);
  assert.throws(() => authorizedLine({ id: 'x y', publicKey: pair.publicKey, program: '/a' }), /safe line/);
});

test('editing authorized_keys leaves everyone else’s lines alone', () => {
  const others = `# my keys\nssh-ed25519 AAAAmine me@home\n\n# kiln-lend:${ID}\nssh-rsa AAAB kiln-lend:ffffffffffffffff`;
  const added = editAuthorizedKeys(others, ID, `restrict KEY kiln-lend:${ID}`);
  assert.equal(added, `${others}\nrestrict KEY kiln-lend:${ID}\n`);
  assert.equal(editAuthorizedKeys(added, ID, `restrict NEW kiln-lend:${ID}`), `${others}\nrestrict NEW kiln-lend:${ID}\n`);
  assert.equal(editAuthorizedKeys(added, ID), `${others}\n`);
  assert.equal(editAuthorizedKeys(others, ID), others);
});

test('authorized_keys keeps its permissions and its symlink, and starts out private', () => {
  const dir = folder();
  const real = join(dir, 'real');
  const link = join(dir, 'link');
  writeFileSync(real, 'ssh-ed25519 A me\n');
  chmodSync(real, 0o644);
  symlinkSync(real, link);
  updateAuthorizedKeys(link, ID, `K kiln-lend:${ID}`);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(statSync(real).mode & 0o777, 0o644);
  assert.match(readFileSync(real, 'utf8'), /^ssh-ed25519 A me\nK /);
  const fresh = join(dir, '.ssh', 'authorized_keys');
  updateAuthorizedKeys(fresh, ID, `K kiln-lend:${ID}`);
  assert.equal(statSync(fresh).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, '.ssh')).mode & 0o777, 0o700);
});

test('an invite pairs once, and its key can’t do anything else', async () => {
  const { store, authorizedKeys, mac } = lender();
  store.addLend({ id: ID, name: 'Ada', expiresAt: inAnHour() });
  const pairing = { type: 'pair', key: pair.publicKey };
  assert.match(String((await mac.answer(ID, false, { type: 'hello' })).error), /removed/);
  assert.match(String((await mac.answer(ID, true, { type: 'goodbye' })).error), /doesn’t know/);
  assert.match(String((await mac.answer(ID, true, { type: 'pair', key: `${pair.publicKey}\nevil` })).error), /complete/);
  const results = await Promise.all([mac.answer(ID, true, pairing), mac.answer(ID, true, pairing)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  const line = readFileSync(authorizedKeys, 'utf8');
  assert.match(line, /^restrict,command="[^"]+" ssh-ed25519 /);
  assert.doesNotMatch(line, / invite"|expiry-time/);
  assert.equal((await mac.answer(ID, true, pairing)).ok, false);
  assert.equal((await mac.answer(ID, false, { type: 'hello' })).ok, true);
  assert.equal((await mac.answer(ID, false, { type: 'goodbye' })).ok, true);
  assert.deepEqual(mac.list(), []);
  assert.equal(readFileSync(authorizedKeys, 'utf8').trim(), '');
});

test('a code that ran out is refused and cleaned up', async () => {
  const { store, authorizedKeys, mac } = lender();
  store.addLend({ id: ID, name: 'Ada', expiresAt: new Date(Date.now() - 1000).toISOString() });
  writeFileSync(authorizedKeys, `restrict K kiln-lend:${ID}\nmine\n`);
  assert.match(String((await mac.answer(ID, true, { type: 'hello' })).error), /run out/);
  assert.deepEqual(mac.list(), []);
  assert.equal(readFileSync(authorizedKeys, 'utf8'), 'mine\n');
});

test('anything that isn’t Kiln is turned away', async () => {
  const { store, mac } = lender();
  store.addLend({ id: ID, name: 'Ada', expiresAt: inAnHour() });
  for (const text of ['ls -la\n', '', '{"kiln":2}\n', 'x'.repeat(20_000)]) {
    const input = new PassThrough();
    const output = new PassThrough();
    input.end(text);
    await mac.serve(ID, true, input, output);
    assert.match(String(output.read()), /only works with Kiln/);
  }
});

test('inviting needs a Mac, a name and Remote Login, and leaves nothing behind', async () => {
  await assert.rejects(lender('linux').mac.invite('Ada'), /Only a Mac/);
  const { store, authorizedKeys, mac } = lender();
  await assert.rejects(mac.invite('  '), /Who is it for/);
  await assert.rejects(mac.invite('Ada'), /Remote Login is off/);
  assert.deepEqual(store.lends(), []);
  assert.ok(!existsSync(authorizedKeys));
});

/** A lender and a borrower joined directly, with SSH's part played by the key's own line. */
function joined() {
  const { store, authorizedKeys } = lender();
  let answering = true;
  let mac: Lender;
  const call: typeof callMac = async (target, privateKey, message) => {
    if (!answering) throw new Error('not answering');
    const file = join(folder(), 'key');
    writeFileSync(file, privateKey, { mode: 0o600 });
    const pub = execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).split(' ')[1].trim();
    const line = readFileSync(authorizedKeys, 'utf8').split('\n').find((l) => l.includes(pub));
    if (!line) throw new Error('not accepted');
    const reply = await mac.answer(target.id, / invite"/.test(line), message);
    if (reply.ok !== true) throw new Error(String(reply.error));
    return { reply, address: target.addresses.at(-1)! };
  };
  const answers: Record<string, string> = {
    'ssh-keyscan': `127.0.0.1 ${invite.hostKey}\n`,
    'scutil --get ComputerName': 'Tunde’s Mac\n',
    'scutil --get LocalHostName': 'tundes-mac\n',
    sw_vers: '27.1\n',
    xcodebuild: 'Xcode 27.2\nBuild version 1\n',
  };
  const run = async (command: string, args: string[]) => {
    const stdout = answers[command] ?? answers[[command, ...args].join(' ')];
    return { code: stdout ? 0 : 1, stdout: stdout ?? '', stderr: '' };
  };
  const home = folder();
  mac = new Lender({ store, home, node: '/node', cli: '/cli', platform: 'darwin', authorizedKeys, run, call });
  const computer = () => {
    const place = folder();
    return new Borrower({ store: new Store(join(place, 'kiln.db')), home: place, call });
  };
  return { mac, computer, authorizedKeys, sleep: () => (answering = false) };
}

test('a code is looked at, used once, then replaced by the borrower’s own key', async () => {
  const { mac, computer, authorizedKeys } = joined();
  const { code } = await mac.invite('Ada');
  assert.equal(decodeInvite(code).addresses[0], 'tundes-mac.local');
  const ada = computer();
  const { facts } = await ada.look(code);
  assert.deepEqual([facts.name, facts.macos, facts.xcode, facts.flutter], ['Tunde’s Mac', '27.1', '27.2', undefined]);
  assert.equal(mac.list()[0].pairedAt, undefined);
  const added = await ada.add(code);
  assert.equal(added.facts?.xcode, '27.2');
  assert.ok(mac.list()[0].pairedAt);
  assert.equal(readFileSync(authorizedKeys, 'utf8').trim().split('\n').length, 1);
  await assert.rejects(ada.add(code), /already connected/);
  await assert.rejects(computer().add(code), /not accepted/);
  await assert.rejects(mac.invite('ada'), /already on the list/);
  assert.deepEqual(await ada.remove(added.id), { told: true });
  assert.deepEqual([mac.list(), ada.list()], [[], []]);
});

test('a borrower can leave while the Mac is asleep, and the owner can remove them', async () => {
  const { mac, computer, sleep } = joined();
  const { code, lend } = await mac.invite('Ada');
  const ada = computer();
  await ada.add(code);
  mac.remove(lend.id);
  await assert.rejects(ada.check(lend.id), /not accepted/);
  sleep();
  assert.deepEqual(await ada.remove(lend.id), { told: false });
  assert.deepEqual(ada.list(), []);
});
