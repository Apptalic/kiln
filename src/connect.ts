import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface ConnectionResult {
  ok: boolean;
  message: string;
  /** The store's newest build number or version code, when it has one. */
  latest?: number;
  /** The version that build belongs to, when the store said. */
  version?: string;
}

/** TestFlight's newest build, from fastlane's latest_testflight_build_number output. */
export function testflightLatest(stdout: string): { latest?: number; version?: string } {
  const build = Number(stdout.match(/Result:\s*(\d+)/)?.[1] ?? 0);
  const version = stdout.match(/Latest upload for version (\S+) on/)?.[1];
  return build ? { latest: build, version } : {};
}

/** Play's newest version code on a track, from google_play_track_version_codes output. */
export function playLatest(stdout: string): number | undefined {
  const codes = stdout.match(/Result:\s*\[([^\]]*)\]/)?.[1] ?? '';
  return codes.split(',').map((c) => Number(c.trim())).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => b - a)[0];
}

export interface KeyAlias {
  alias: string;
  sha1?: string;
}

/** A private folder for key files, removed afterwards. */
async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'kiln-key-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const UTF8_ENV = { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };

/** The line that says what went wrong, skipping fastlane's own chatter. */
function lastLine(text: string): string {
  const lines = text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.replace(/^\[[\d:]+\]:\s*/, '').trim())
    .filter((l) => l && !/related GitHub issues|fastlane finished|^\+-|^\||Looking for|run with --verbose/i.test(l));
  return lines.find((l) => /error|invalid|denied|not found|failed/i.test(l)) ?? lines.at(-1) ?? '';
}

/** Lists the keys in an Android key store, with each one's SHA-1 to compare with Play. */
export async function keystoreAliases(base64: string, password: string): Promise<KeyAlias[]> {
  return withTempDir(async (dir) => {
    const file = join(dir, 'upload.jks');
    await writeFile(file, Buffer.from(base64, 'base64'), { mode: 0o600 });
    let stdout: string;
    try {
      ({ stdout } = await exec('keytool', ['-list', '-v', '-keystore', file, '-storepass:env', 'KILN_STOREPASS'], {
        env: { ...process.env, KILN_STOREPASS: password },
      }));
    } catch (error) {
      const text = `${(error as { stdout?: string }).stdout ?? ''}${(error as { stderr?: string }).stderr ?? ''}`;
      if (/password was incorrect/i.test(text)) throw new Error('That password doesn’t open this key store.');
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('keytool isn’t installed. It comes with Java (for example with Android Studio).');
      }
      throw new Error('Kiln couldn’t read this key store. Check it’s a .jks or .keystore file.');
    }
    const aliases: KeyAlias[] = [];
    for (const section of stdout.split(/^Alias name: /m).slice(1)) {
      const alias = section.split('\n')[0].trim();
      const sha1 = section.match(/SHA1:\s*([0-9A-F:]+)/)?.[1];
      aliases.push({ alias, sha1 });
    }
    return aliases;
  });
}

/** Asks TestFlight for the app's latest build: proves the key, issuer and role work. */
export async function testAppStoreConnect(input: {
  keyId: string;
  issuerId: string;
  p8: string;
  bundleId: string;
}): Promise<ConnectionResult> {
  return withTempDir(async (dir) => {
    const keyFile = join(dir, 'asc.json');
    await writeFile(
      keyFile,
      JSON.stringify({ key_id: input.keyId, issuer_id: input.issuerId, key: input.p8 }),
      { mode: 0o600 },
    );
    try {
      const { stdout } = await exec(
        'fastlane',
        ['run', 'latest_testflight_build_number', `app_identifier:${input.bundleId}`, `api_key_path:${keyFile}`, 'initial_build_number:0'],
        { env: UTF8_ENV, timeout: 120_000, cwd: dir },
      );
      const { latest, version } = testflightLatest(stdout);
      return {
        ok: true,
        message: latest
          ? `Connected. TestFlight’s latest build of ${input.bundleId} is ${latest}, so the next one will be ${latest + 1}.`
          : `Connected. ${input.bundleId} has no TestFlight builds yet.`,
        latest,
        version,
      };
    } catch (error) {
      const text = `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, message: 'fastlane isn’t installed. Install it with: brew install fastlane' };
      }
      if (/401|NOT_AUTHORIZED|Authentication credentials are missing or invalid/i.test(text)) {
        return { ok: false, message: 'Apple refused this key. Check the issuer ID, and that the key hasn’t been revoked.' };
      }
      if (/Couldn't find app|No app with bundle identifier|could not find app/i.test(text)) {
        return { ok: false, message: `The key works, but App Store Connect has no app with the ID ${input.bundleId}.` };
      }
      return { ok: false, message: `The check failed: ${lastLine(text) || (error as Error).message}` };
    }
  });
}

/** Reads the app's latest internal-testing version code: proves the key can see the app. */
export async function testGooglePlay(input: { json: string; packageName: string }): Promise<ConnectionResult> {
  return withTempDir(async (dir) => {
    const keyFile = join(dir, 'play.json');
    await writeFile(keyFile, input.json, { mode: 0o600 });
    try {
      const { stdout } = await exec(
        'fastlane',
        ['run', 'google_play_track_version_codes', `package_name:${input.packageName}`, 'track:internal', `json_key:${keyFile}`],
        { env: UTF8_ENV, timeout: 120_000, cwd: dir },
      );
      const latest = playLatest(stdout);
      return {
        latest,
        ok: true,
        message:
          (latest
            ? `Connected. Play’s latest internal-testing version code is ${latest}.`
            : `Connected to ${input.packageName}.`) +
          ' Uploading also needs “Release apps to testing tracks” for this account in Play Console.',
      };
    } catch (error) {
      const text = `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, message: 'fastlane isn’t installed. Install it with: brew install fastlane' };
      }
      if (/does not have permission|403|PERMISSION_DENIED/i.test(text)) {
        return {
          ok: false,
          message: 'Google refused: this account has no access to the app yet. Invite its email in Play Console → Users and permissions.',
        };
      }
      if (/not found|404/i.test(text)) {
        return { ok: false, message: `Google Play has no app with the package ${input.packageName}, or the account can’t see it.` };
      }
      return { ok: false, message: `The check failed: ${lastLine(text) || (error as Error).message}` };
    }
  });
}
