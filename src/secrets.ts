import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { SecretSource } from './runner.ts';

const exec = promisify(execFile);

export interface SecretStore extends SecretSource {
  set(projectId: number, name: string, value: string): Promise<void>;
  remove(projectId: number, name: string): Promise<void>;
  readonly kind: string;
}

const SERVICE = 'kiln-ci';

/** Longest piece stored in one keyring item; secret-tool reads 8192 bytes at most. */
const KEYRING_PIECE = 4096;

/** Longest piece written in one Keychain command; its interactive mode limits line length. */
const PIECE = 1500;

/**
 * Secrets in the macOS login Keychain. Values are stored base64-encoded, so
 * multi-line keys come back exactly as they went in, and are written through
 * stdin so they never show up in the process list. Long values, such as an
 * Android key store, are split into pieces: the first item then says how many.
 */
export class KeychainSecrets implements SecretStore {
  readonly kind = 'macOS Keychain';
  private readonly namespace: string;

  /**
   * [namespace] keeps two Kiln data folders from sharing Keychain items. The
   * default folder uses none, as Kiln always has.
   */
  constructor(namespace = '') {
    this.namespace = namespace;
  }

  private account(projectId: number, name: string): string {
    return this.namespace ? `${this.namespace}:${projectId}/${name}` : `${projectId}/${name}`;
  }

  private async read(item: string): Promise<string | undefined> {
    try {
      const { stdout } = await exec('security', ['find-generic-password', '-s', SERVICE, '-a', item, '-w']);
      return stdout.replace(/\n$/, '');
    } catch {
      return undefined;
    }
  }

  private run(commands: string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let failed = false;
      child.stderr.on('data', () => (failed = true));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 && !failed
          ? resolve()
          : // The tool echoes back what it was given, which may be part of a secret.
            reject(new Error('The Keychain refused to save this secret. Check that your login Keychain is unlocked.')),
      );
      // If the tool quits early, the write fails too; the exit code says why.
      child.stdin.on('error', () => undefined);
      child.stdin.end(commands.map((c) => `${c}\n`).join(''));
    });
  }

  async get(projectId: number, name: string): Promise<string | undefined> {
    const item = this.account(projectId, name);
    const stored = await this.read(item);
    if (stored === undefined) return undefined;
    let encoded = stored;
    const pieces = stored.match(/^pieces:(\d+)$/);
    if (pieces) {
      encoded = '';
      for (let i = 1; i <= Number(pieces[1]); i++) {
        const piece = await this.read(`${item}#${i}`);
        if (piece === undefined) return undefined;
        encoded += piece;
      }
      return Buffer.from(encoded, 'base64').toString('utf8');
    }
    return stored.startsWith('b64:') ? Buffer.from(stored.slice(4), 'base64').toString('utf8') : stored;
  }

  async set(projectId: number, name: string, value: string): Promise<void> {
    const item = this.account(projectId, name);
    await this.remove(projectId, name);
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    const add = (acct: string, data: string) =>
      `add-generic-password -U -s "${SERVICE}" -a "${acct}" -l "Kiln: ${name}" -w "${data}"`;
    if (encoded.length + 4 <= PIECE) {
      await this.run([add(item, `b64:${encoded}`)]);
      return;
    }
    const pieces: string[] = [];
    for (let i = 0; i < encoded.length; i += PIECE) pieces.push(encoded.slice(i, i + PIECE));
    await this.run([...pieces.map((piece, i) => add(`${item}#${i + 1}`, piece)), add(item, `pieces:${pieces.length}`)]);
  }

  async remove(projectId: number, name: string): Promise<void> {
    const item = this.account(projectId, name);
    const stored = await this.read(item);
    const count = Number(stored?.match(/^pieces:(\d+)$/)?.[1] ?? 0);
    const del = (acct: string) =>
      exec('security', ['delete-generic-password', '-s', SERVICE, '-a', acct]).catch(() => undefined);
    for (let i = 1; i <= count; i++) await del(`${item}#${i}`);
    await del(item);
  }
}

const account = (projectId: number, name: string) => `${projectId}/${name}`;

/** For systems without a Keychain: a JSON file only this user can read. */
export class FileSecrets implements SecretStore {
  readonly kind = 'private file';
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private async read(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  private async write(values: Record<string, string>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(values, null, 2), { mode: 0o600 });
    await chmod(this.file, 0o600);
  }

  async get(projectId: number, name: string): Promise<string | undefined> {
    return (await this.read())[account(projectId, name)];
  }

  async set(projectId: number, name: string, value: string): Promise<void> {
    const values = await this.read();
    values[account(projectId, name)] = value;
    await this.write(values);
  }

  async remove(projectId: number, name: string): Promise<void> {
    const values = await this.read();
    delete values[account(projectId, name)];
    await this.write(values);
  }
}

/**
 * Secrets in the Linux desktop keyring (GNOME Keyring, KWallet), through
 * secret-tool. Values go in base64 through stdin, so they never show up in
 * the process list and multi-line keys come back exactly.
 */
export class KeyringSecrets implements SecretStore {
  readonly kind = 'system keyring';
  private readonly namespace: string;
  private readonly tool: string;

  constructor(namespace = '', tool = 'secret-tool') {
    this.namespace = namespace;
    this.tool = tool;
  }

  private attributes(item: string): string[] {
    return ['service', SERVICE, 'account', item];
  }

  private item(projectId: number, name: string): string {
    return this.namespace ? `${this.namespace}:${projectId}/${name}` : `${projectId}/${name}`;
  }

  private async read(item: string): Promise<string | undefined> {
    try {
      const { stdout } = await exec(this.tool, ['lookup', ...this.attributes(item)]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private store(item: string, label: string, data: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.tool, ['store', `--label=${label}`, ...this.attributes(item)], { stdio: ['pipe', 'ignore', 'ignore'] });
      const refused = () => reject(new Error('The system keyring refused to save this secret. Check that it’s unlocked.'));
      child.on('error', refused);
      child.on('close', (code) => (code === 0 ? resolve() : refused()));
      // If secret-tool quits before reading, the write fails too; the exit code says why.
      child.stdin.on('error', () => undefined);
      child.stdin.end(data);
    });
  }

  async get(projectId: number, name: string): Promise<string | undefined> {
    const item = this.item(projectId, name);
    const stored = await this.read(item);
    if (stored === undefined) return undefined;
    let encoded = stored;
    const pieces = stored.match(/^pieces:(\d+)$/);
    if (pieces) {
      encoded = '';
      for (let i = 1; i <= Number(pieces[1]); i++) {
        const piece = await this.read(`${item}#${i}`);
        if (piece === undefined) return undefined;
        encoded += piece;
      }
    }
    return Buffer.from(encoded, 'base64').toString('utf8');
  }

  async set(projectId: number, name: string, value: string): Promise<void> {
    // Some keyrings add a second item rather than replacing the first.
    await this.remove(projectId, name);
    const item = this.item(projectId, name);
    const label = `Kiln: ${name}`;
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    if (encoded.length <= KEYRING_PIECE) return this.store(item, label, encoded);
    // secret-tool reads at most 8192 bytes, so long values go in pieces, named by the first item.
    let count = 0;
    for (let i = 0; i < encoded.length; i += KEYRING_PIECE) {
      count++;
      await this.store(`${item}#${count}`, label, encoded.slice(i, i + KEYRING_PIECE));
    }
    await this.store(item, label, `pieces:${count}`);
  }

  async remove(projectId: number, name: string): Promise<void> {
    const item = this.item(projectId, name);
    const count = Number((await this.read(item))?.match(/^pieces:(\d+)$/)?.[1] ?? 0);
    const clear = (acct: string) => exec(this.tool, ['clear', ...this.attributes(acct)]).catch(() => undefined);
    for (let i = 1; i <= count; i++) await clear(`${item}#${i}`);
    await clear(item);
  }
}

/** A lookup of an item that doesn't exist fails quietly when the keyring works, and with an error when it doesn't. */
export function keyringWorks(tool = 'secret-tool'): boolean {
  try {
    execFileSync(tool, ['lookup', 'service', SERVICE, 'account', 'kiln-probe'], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 3000 });
    return true;
  } catch (error) {
    const { code, stderr } = error as { code?: string; stderr?: Buffer };
    if (code === 'ENOENT' || code === 'ETIMEDOUT') return false;
    return !stderr || stderr.length === 0;
  }
}

export type SecretStoreKind = 'keychain' | 'keyring' | 'file';

export function pickSecretStore(input: {
  platform: NodeJS.Platform;
  keyring: boolean;
  fileHasSecrets: boolean;
  remembered?: SecretStoreKind;
}): SecretStoreKind {
  if (input.platform === 'darwin') return 'keychain';
  // A keyring that's still locked when Kiln starts at boot mustn't send secrets elsewhere.
  if (input.remembered === 'keyring' || input.remembered === 'file') return input.remembered;
  // Secrets saved before the keyring was used stay where they are.
  if (input.keyring && !input.fileHasSecrets) return 'keyring';
  return 'file';
}

function fileHasSecrets(file: string): boolean {
  try {
    return Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length > 0;
  } catch {
    return false;
  }
}

function remembered(file: string | undefined): SecretStoreKind | undefined {
  if (!file) return undefined;
  try {
    const kind = readFileSync(file, 'utf8').trim();
    return kind === 'keyring' || kind === 'file' ? kind : undefined;
  } catch {
    return undefined;
  }
}

export function createSecretStore(
  fallbackFile: string,
  namespace = '',
  options: { platform?: NodeJS.Platform; keyring?: () => boolean; choiceFile?: string } = {},
): SecretStore {
  const platform = options.platform ?? process.platform;
  const choiceFile = options.choiceFile ?? join(dirname(fallbackFile), 'secrets-store');
  const before = remembered(choiceFile);
  const kind = pickSecretStore({
    platform,
    keyring: platform === 'linux' && !before && (options.keyring ?? keyringWorks)(),
    fileHasSecrets: platform !== 'darwin' && fileHasSecrets(fallbackFile),
    remembered: before,
  });
  if (kind === 'keychain') return new KeychainSecrets(namespace);
  if (!before) {
    mkdirSync(dirname(choiceFile), { recursive: true, mode: 0o700 });
    writeFileSync(choiceFile, `${kind}\n`, { mode: 0o600 });
  }
  return kind === 'keyring' ? new KeyringSecrets(namespace) : new FileSecrets(fallbackFile);
}
