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
const account = (projectId: number, name: string) => `${projectId}/${name}`;

/**
 * Secrets in the macOS login Keychain. Values are stored base64-encoded, so
 * multi-line keys come back exactly as they went in, and are written through
 * stdin so they never show up in the process list.
 */
export class KeychainSecrets implements SecretStore {
  readonly kind = 'macOS Keychain';

  async get(projectId: number, name: string): Promise<string | undefined> {
    try {
      const { stdout } = await exec('security', [
        'find-generic-password',
        '-s',
        SERVICE,
        '-a',
        account(projectId, name),
        '-w',
      ]);
      const stored = stdout.replace(/\n$/, '');
      return stored.startsWith('b64:') ? Buffer.from(stored.slice(4), 'base64').toString('utf8') : stored;
    } catch {
      return undefined;
    }
  }

  async set(projectId: number, name: string, value: string): Promise<void> {
    const encoded = `b64:${Buffer.from(value, 'utf8').toString('base64')}`;
    const command = `add-generic-password -U -s "${SERVICE}" -a "${account(projectId, name)}" -l "Kiln: ${name}" -w "${encoded}"\n`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let error = '';
      child.stderr.on('data', (chunk) => (error += chunk));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 && !error.trim() ? resolve() : reject(new Error(`Keychain refused the secret: ${error.trim()}`)),
      );
      child.stdin.end(command);
    });
  }

  async remove(projectId: number, name: string): Promise<void> {
    await exec('security', ['delete-generic-password', '-s', SERVICE, '-a', account(projectId, name)]).catch(
      () => undefined,
    );
  }
}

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

export function createSecretStore(fallbackFile: string): SecretStore {
  return process.platform === 'darwin' ? new KeychainSecrets() : new FileSecrets(fallbackFile);
}
