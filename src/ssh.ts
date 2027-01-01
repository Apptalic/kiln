import { spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A problem said in plain words, safe to show as it is. */
export class PairError extends Error {}

const KEY_TYPE = 'ssh-ed25519';
const MAX_REPLY = 64 * 1024;

function field(data: Buffer | string): Buffer {
  const body = Buffer.from(data as string);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

const publicBlob = (raw: Buffer) => Buffer.concat([field(KEY_TYPE), field(raw)]);

export interface KeyPair {
  /** "ssh-ed25519 AAAA…", with no comment. */
  publicKey: string;
  /** The 32 secret bytes the whole key comes from, in base64url. */
  seed: string;
  /** In OpenSSH's own format, ready to write to a file. */
  privateKey: string;
}

/** An ed25519 key pair in OpenSSH's format, which Node can't write by itself. */
export function createKeyPair(): KeyPair {
  return keyPairFrom(randomBytes(32));
}

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

function keyPairFrom(seed: Buffer): KeyPair {
  const secretKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const pub = Buffer.from(createPublicKey(secretKey).export({ format: 'jwk' }).x!, 'base64url');
  const check = createHash('sha256').update(pub).digest().subarray(0, 4);
  let secret = Buffer.concat([check, check, field(KEY_TYPE), field(pub), field(Buffer.concat([seed, pub])), field('kiln')]);
  const padding = (8 - (secret.length % 8)) % 8;
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: padding }, (_, i) => i + 1))]);
  const count = Buffer.from([0, 0, 0, 1]);
  const whole = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    field('none'),
    field('none'),
    field(''),
    count,
    field(publicBlob(pub)),
    field(secret),
  ]);
  const lines = whole.toString('base64').match(/.{1,70}/g)!.join('\n');
  return {
    seed: seed.toString('base64url'),
    publicKey: `${KEY_TYPE} ${publicBlob(pub).toString('base64')}`,
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}

/** Accepts exactly one bare ed25519 public key: no options, comment or second line. */
export function isPublicKey(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(text);
  if (!match) return false;
  const blob = Buffer.from(match[1], 'base64');
  return blob.length === 51 && blob.subarray(0, 19).equals(publicBlob(Buffer.alloc(32)).subarray(0, 19));
}

/** Names and versions come from another computer: one short line, no control characters. */
export function plainText(text: unknown, max = 60): string {
  return String(text ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ---- Invite codes --------------------------------------------------------

export interface Invite {
  id: string;
  /** The Mac's name. */
  name: string;
  /** Where to reach it, best first. */
  addresses: string[];
  port: number;
  user: string;
  /** The Mac's own SSH key, so nothing else can answer in its place. */
  hostKey: string;
  /** The seed of a key that can only finish pairing, once. */
  seed: string;
  /** Seconds since 1970. */
  expires: number;
}

const PREFIX = 'kiln1:';
const checksum = (body: string) => createHash('sha256').update(body).digest('base64url').slice(0, 8);
const BROKEN = 'That code isn’t complete. Copy the whole code, starting with kiln1:, and try again.';

export function isLendId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
}

/** Never lets an address or user be read as an option by ssh. */
export function isAddress(text: unknown): text is string {
  return typeof text === 'string' && /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252})$/.test(text);
}

const isUser = (text: unknown): text is string => typeof text === 'string' && /^[A-Za-z0-9_][\w.-]{0,63}$/.test(text);

/** The private key an invite carries. */
export function inviteKey(invite: Invite): string {
  return keyPairFrom(Buffer.from(invite.seed, 'base64url')).privateKey;
}

export function encodeInvite(invite: Invite): string {
  const body = Buffer.from(
    JSON.stringify([invite.id, invite.name, invite.addresses, invite.port, invite.user, invite.hostKey.split(' ')[1], invite.seed, invite.expires]),
  ).toString('base64url');
  return `${PREFIX}${body}.${checksum(body)}`;
}

export function decodeInvite(text: string, now = Date.now()): Invite {
  const code = text.replace(/\s+/g, '');
  const match = /^kiln1:([\w-]+)\.([\w-]{8})$/.exec(code);
  if (!match || checksum(match[1]) !== match[2]) throw new PairError(BROKEN);
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  } catch {
    throw new PairError(BROKEN);
  }
  if (!Array.isArray(parts) || parts.length !== 8) throw new PairError(BROKEN);
  const [id, name, addresses, port, user, hostKey, seed, expires] = parts;
  const valid =
    isLendId(id) &&
    Array.isArray(addresses) &&
    addresses.length > 0 &&
    addresses.length <= 5 &&
    addresses.every(isAddress) &&
    Number.isInteger(port) &&
    port > 0 &&
    port < 65536 &&
    isUser(user) &&
    isPublicKey(`${KEY_TYPE} ${hostKey}`) &&
    typeof seed === 'string' &&
    /^[\w-]{43}$/.test(seed) &&
    Number.isInteger(expires);
  if (!valid) throw new PairError(BROKEN);
  if (expires * 1000 <= now) throw new PairError('That code has run out. Ask for a new one: codes last an hour.');
  return {
    id,
    name: plainText(name) || 'their Mac',
    addresses,
    port,
    user,
    hostKey: `${KEY_TYPE} ${hostKey}`,
    seed,
    expires,
  };
}

// ---- authorized_keys -----------------------------------------------------

const marker = (id: string) => `kiln-lend:${id}`;
const quoted = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;

/** What sshd allows this key to do: start one fixed Kiln command, and nothing else. */
export function authorizedLine(entry: { id: string; publicKey: string; program: string; invite?: Date }): string {
  if (!isLendId(entry.id) || !isPublicKey(entry.publicKey) || /[\r\n"\\]/.test(entry.program)) {
    throw new PairError('Kiln couldn’t write a safe line for that key.');
  }
  const command = `${quoted(entry.program)} ${entry.id}${entry.invite ? ' invite' : ''}`;
  const options = ['restrict', `command="${command}"`];
  if (entry.invite) options.push(`expiry-time="${stamp(entry.invite)}"`);
  return `${options.join(',')} ${entry.publicKey} ${marker(entry.id)}`;
}

/** sshd reads expiry-time in the computer's own time zone. */
function stamp(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/** Replaces this id's line (or removes it), leaving every other line exactly as it was. */
export function editAuthorizedKeys(text: string, id: string, line?: string): string {
  const mine = (row: string) => !row.trimStart().startsWith('#') && row.trimEnd().endsWith(` ${marker(id)}`);
  const rows = text.split('\n');
  const kept = rows.filter((row) => !mine(row));
  if (!line) return kept.length === rows.length ? text : kept.join('\n');
  const rest = kept.join('\n');
  return `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${line}\n`;
}

/** Call inside a database transaction, so two copies of Kiln never edit it at once. */
export function updateAuthorizedKeys(file: string, id: string, line?: string): void {
  if (!existsSync(file)) {
    if (!line) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }
  const target = existsSync(file) ? realpathSync(file) : file;
  const before = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const after = editAuthorizedKeys(before, id, line);
  if (after === before) return;
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
  const next = `${target}.kiln-${process.pid}`;
  try {
    writeFileSync(next, after, { mode });
    chmodSync(next, mode);
    renameSync(next, target);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

// ---- Talking to the Mac --------------------------------------------------

export interface Target {
  id: string;
  name: string;
  addresses: string[];
  port: number;
  user: string;
  hostKey: string;
}

export type Message = Record<string, unknown>;

const option = (path: string) => `"${path.replace(/%/g, '%%')}"`;

export function sshArgs(target: Target, address: string, files: { key: string; knownHosts: string }): string[] {
  const options = [
    'BatchMode=yes',
    'IdentitiesOnly=yes',
    'IdentityAgent=none',
    `IdentityFile=${option(files.key)}`,
    `UserKnownHostsFile=${option(files.knownHosts)}`,
    'GlobalKnownHostsFile=/dev/null',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    `HostKeyAlias=${marker(target.id).replace(':', '-')}`,
    `HostKeyAlgorithms=${KEY_TYPE}`,
    'PreferredAuthentications=publickey',
    'ConnectTimeout=8',
    'ServerAliveInterval=10',
    'ClearAllForwardings=yes',
    'LogLevel=ERROR',
  ];
  return ['-F', 'none', '-T', ...options.flatMap((o) => ['-o', o]), '-p', String(target.port), '-l', target.user, '--', address, 'kiln'];
}

interface Attempt {
  reply?: Message;
  stderr: string;
}

function attempt(args: string[], message: Message, timeoutMs: number): Promise<Attempt> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new PairError('Kiln needs the ssh command, and it isn’t installed here.') : error);
    });
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      out += text;
      if (out.length > MAX_REPLY) child.kill('SIGKILL');
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr = (stderr + text).slice(-4000)));
    child.stdin.on('error', () => undefined);
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ reply: readReply(out), stderr });
    });
    child.stdin.end(`${JSON.stringify({ kiln: 1, ...message })}\n`);
  });
}

/** Shell start-up files may print first, so look for Kiln's own line. */
function readReply(out: string): Message | undefined {
  for (const line of out.split('\n')) {
    if (!line.startsWith('{"kiln":')) continue;
    try {
      return JSON.parse(line) as Message;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Sends one message to the Mac and returns its answer and the address that worked. */
export async function callMac(
  target: Target,
  privateKey: string,
  message: Message,
  timeoutMs = 45_000,
): Promise<{ reply: Message; address: string }> {
  const folder = mkdtempSync(join(tmpdir(), 'kiln-ssh-'));
  const files = { key: join(folder, 'key'), knownHosts: join(folder, 'known_hosts') };
  writeFileSync(files.key, privateKey, { mode: 0o600 });
  writeFileSync(files.knownHosts, `${marker(target.id).replace(':', '-')} ${target.hostKey}\n`, { mode: 0o600 });
  let wrongMac = false;
  try {
    for (const address of target.addresses) {
      const { reply, stderr } = await attempt(sshArgs(target, address, files), message, timeoutMs);
      if (reply) {
        if (reply.ok === true) return { reply, address };
        throw new PairError(plainText(reply.error, 300) || `${target.name} refused, and didn’t say why.`);
      }
      if (/Permission denied/i.test(stderr)) {
        throw new PairError(`${target.name} didn’t accept this connection. The code may have been used or cancelled, or you were removed. Ask for a new code.`);
      }
      if (/Host key verification failed|IDENTIFICATION HAS CHANGED/i.test(stderr)) wrongMac = true;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  if (wrongMac) throw new PairError(`A different computer answered at ${target.name}’s address, so Kiln didn’t connect. Ask for a new code.`);
  throw new PairError(
    `${target.name} isn’t answering. Check that it’s awake, that Remote Login is on, and that both computers are on the same network or the same Tailscale.`,
  );
}
