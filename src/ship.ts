import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

type Log = (line: string) => void;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout.trim();
}

function readPackage(cwd: string): { name?: string; version?: string } | undefined {
  const file = join(cwd, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('package.json isn’t valid JSON.');
  }
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "## 1.2.0", "## [1.2.0]" or "## 1.2.0 - 2026-12-16" all count. */
function changelogHas(cwd: string, version: string): boolean | undefined {
  const file = join(cwd, 'CHANGELOG.md');
  if (!existsSync(file)) return undefined;
  const heading = new RegExp(`^##\\s+\\[?v?${escape(version)}\\]?(\\s|$)`, 'm');
  return heading.test(readFileSync(file, 'utf8'));
}

/**
 * Tags the commit being built with its version and pushes the tag to origin,
 * unless that version is tagged already. Pushing the tag is what starts a
 * GitHub Actions release.
 */
export async function shipTag(options: { cwd: string; version?: string; log: Log }): Promise<{ tag: string; released: boolean }> {
  const { cwd, log } = options;
  const version = options.version ?? readPackage(cwd)?.version;
  if (!version) {
    throw new Error('Kiln reads the version from package.json. Add a "version" there, or pass --version 1.2.0.');
  }
  if (!VERSION.test(version)) throw new Error(`"${version}" isn’t a version like 1.2.0.`);
  const tag = `v${version}`;

  const remote = await git(cwd, ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]).catch((error) => {
    throw new Error(`Couldn’t reach origin to check the tags: ${((error as { stderr?: string }).stderr ?? String(error)).trim()}`);
  });
  if (remote) {
    log(`${tag} is already released. Nothing to do: bump the version to release again.`);
    return { tag, released: false };
  }
  if (changelogHas(cwd, version) === false) {
    throw new Error(`CHANGELOG.md has no "## ${version}" section. Add one with what’s new, then merge again.`);
  }

  const commit = await git(cwd, ['rev-parse', 'HEAD']);
  // Kiln's copy may hold the tag from the project folder; origin is what counts.
  await git(cwd, ['tag', '--force', tag, commit]);
  try {
    await git(cwd, ['push', '--quiet', 'origin', `refs/tags/${tag}`]);
  } catch (error) {
    await git(cwd, ['tag', '-d', tag]).catch(() => undefined);
    throw new Error(`Couldn’t push ${tag}: ${((error as { stderr?: string }).stderr ?? String(error)).trim()}`);
  }
  log(`Tagged ${tag} on ${commit.slice(0, 7)} and pushed it.`);
  return { tag, released: true };
}

export interface WaitForNpmOptions {
  name: string;
  version: string;
  timeoutMs: number;
  log: Log;
  fetch?: (url: string) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  everyMs?: number;
}

/** Waits until the npm registry serves this version of the package. */
export async function waitForNpm(options: WaitForNpmOptions): Promise<void> {
  const {
    name,
    version,
    timeoutMs,
    log,
    fetch: get = (url) => fetch(url),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    clock = Date.now,
    everyMs = 15_000,
  } = options;
  const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`;
  const started = clock();
  let lastNote = started;
  log(`Waiting for npm to serve ${name}@${version}…`);
  for (;;) {
    const response = await get(url).catch(() => undefined);
    if (response?.ok) {
      log(`${name}@${version} is on npm.`);
      return;
    }
    if (clock() - started >= timeoutMs) {
      throw new Error(
        `${name}@${version} isn’t on npm after ${Math.round(timeoutMs / 60_000)} min. ` +
          'Check the release run in GitHub Actions for this tag.',
      );
    }
    await sleep(everyMs);
    if (clock() - lastNote >= 60_000) {
      lastNote = clock();
      log(`Still waiting (${Math.round((clock() - started) / 60_000)} min).`);
    }
  }
}

export function packageName(cwd: string): string {
  const name = readPackage(cwd)?.name;
  if (!name) throw new Error('Kiln reads the package name from package.json, which has none.');
  return name;
}

export function packageVersion(cwd: string): string {
  const version = readPackage(cwd)?.version;
  if (!version) throw new Error('package.json has no "version".');
  return version;
}
