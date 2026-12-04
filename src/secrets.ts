import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { SecretSource } from './runner.ts';

const exec = promisify(execFile);

export interface SecretStore extends SecretSource {
  set(projectId: number, name: string, value: string): Promise<void>;
  remove(projectId: number, name: string): Promise<void>;
  readonly kind: string;
}

const SERVICE = 'kiln-ci';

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

export function createSecretStore(fallbackFile: string, namespace = ''): SecretStore {
  return process.platform === 'darwin' ? new KeychainSecrets(namespace) : new FileSecrets(fallbackFile);
}
