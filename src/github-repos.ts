import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { CommandResult } from './doctor.ts';
import { checkTitle, machine } from './desktop.ts';

export interface RepoLink {
  host: string;
  owner: string;
  name: string;
  /** What to hand to git clone. */
  url: string;
}

export interface RemoteRepo {
  fullName: string;
  private: boolean;
  description: string;
  url: string;
  sshUrl: string;
  updatedAt: string;
}

type Run = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;

const SAFE = /^[\w.-]+$/;

function bad(): never {
  throw new Error('That doesn’t look like a repository link. Try https://github.com/owner/name or owner/name.');
}

/** Understands https, SSH and owner/name links, and refuses anything else. */
export function parseRepoUrl(raw: string): RepoLink {
  const input = raw.trim();
  if (input.startsWith('file://')) {
    const path = input.slice('file://'.length).replace(/\/$/, '');
    const parts = path.split('/').filter(Boolean);
    if (parts.length < 2) bad();
    return { host: 'local', owner: parts.at(-2)!, name: parts.at(-1)!.replace(/\.git$/, ''), url: input };
  }
  let host: string | undefined;
  let owner: string | undefined;
  let name: string | undefined;
  let match =
    input.match(/^https?:\/\/([\w.-]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/) ??
    input.match(/^ssh:\/\/[\w.-]+@([\w.-]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/) ??
    input.match(/^[\w.-]+@([\w.-]+):([^/\s]+)\/([^/\s]+?)(?:\.git)?$/) ??
    input.match(/^((?:github|gitlab|bitbucket)\.(?:com|org))\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (match) [, host, owner, name] = match;
  else if ((match = input.match(/^([^/\s]+)\/([^/\s]+)$/))) {
    host = 'github.com';
    [, owner, name] = match;
  }
  if (!host || !owner || !name || !SAFE.test(owner) || !SAFE.test(name) || !SAFE.test(host)) bad();
  const url = /^(https?:\/\/|ssh:\/\/|[\w.-]+@)/.test(input) ? input : `https://${host}/${owner}/${name}.git`;
  return { host, owner, name, url };
}

function defaultRun(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: { ...process.env, ...options.env }, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return reject(error);
        resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

const QUIET_GIT = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15',
};

function cloneProblem(stderr: string): Error {
  if (/publickey|Authentication failed|could not read Username|Permission denied/i.test(stderr)) {
    return new Error(`This ${machine()}’s git login can’t open that repository. Check you have access, and see ${checkTitle()}.`);
  }
  if (/not found|does not exist|Could not find|repository .* not found/i.test(stderr)) {
    return new Error(`That repository wasn’t found, or this ${machine()}’s git login can’t see it.`);
  }
  if (/Could not resolve host|unable to access|timed out/i.test(stderr)) {
    return new Error(`Couldn’t reach the server. Is this ${machine()} online?`);
  }
  return new Error('The repository couldn’t be cloned.');
}

/**
 * Clones a repository into Kiln's own folder (reposDir/host/owner/name), or
 * reuses an earlier clone. GitHub repositories are cloned over SSH when this
 * Mac's key works without a prompt, otherwise with the GitHub CLI's login.
 */
export async function cloneRepo(input: { input: string; reposDir: string; run?: Run }): Promise<{ path: string; reused: boolean; link: RepoLink }> {
  const run = input.run ?? defaultRun;
  const link = parseRepoUrl(input.input);
  const path = join(input.reposDir, link.host, link.owner, link.name);
  if (existsSync(join(path, '.git'))) {
    await run('git', ['fetch', '--quiet', 'origin'], { cwd: path, env: QUIET_GIT }).catch(() => undefined);
    return { path, reused: true, link };
  }
  await mkdir(dirname(path), { recursive: true });

  let result: CommandResult | undefined;
  if (link.host === 'github.com') {
    const ssh = `git@github.com:${link.owner}/${link.name}.git`;
    const sshWorks = await run('git', ['ls-remote', ssh, 'HEAD'], { env: QUIET_GIT })
      .then((r) => r.code === 0)
      .catch(() => false);
    if (sshWorks) {
      result = await run('git', ['clone', '--quiet', ssh, path], { env: QUIET_GIT });
    } else {
      result = await run('gh', ['repo', 'clone', `${link.owner}/${link.name}`, path, '--', '--quiet'], { env: QUIET_GIT }).catch(
        () => undefined,
      );
    }
  }
  if (!result || result.code !== 0) {
    const fallback = await run('git', ['clone', '--quiet', link.url, path], { env: QUIET_GIT }).catch((e: Error) => ({
      code: 1,
      stdout: '',
      stderr: e.message,
    }));
    if (fallback.code !== 0) throw cloneProblem(`${result?.stderr ?? ''}\n${fallback.stderr}`);
  }
  return { path, reused: false, link };
}

export interface RepoListing {
  available: boolean;
  reason?: string;
  repos: RemoteRepo[];
}

const FIELDS = 'nameWithOwner,isPrivate,description,url,sshUrl,updatedAt';

/** Your GitHub repositories and your organisations', newest first, through the GitHub CLI's login. */
export async function listGithubRepos(run: Run = defaultRun): Promise<RepoListing> {
  try {
    const auth = await run('gh', ['auth', 'status']);
    if (auth.code !== 0) {
      return { available: false, reason: 'The GitHub CLI isn’t logged in. Run: gh auth login', repos: [] };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { available: false, reason: 'To list your repositories, install the GitHub CLI: brew install gh', repos: [] };
    }
    throw error;
  }
  const owners = ['', ...(await run('gh', ['api', 'user/memberships/orgs', '--jq', '.[].organization.login']).then(
    (r) => (r.code === 0 ? r.stdout.split('\n').map((o) => o.trim()).filter((o) => SAFE.test(o)) : []),
    () => [],
  ))];
  const seen = new Map<string, RemoteRepo>();
  const results = await Promise.all(
    owners.map((owner) =>
      run('gh', ['repo', 'list', ...(owner ? [owner] : []), '--limit', '200', '--json', FIELDS]).catch(() => undefined),
    ),
  );
  for (const result of results) {
    if (!result || result.code !== 0) continue;
    for (const repo of JSON.parse(result.stdout || '[]')) {
      seen.set(repo.nameWithOwner, {
        fullName: repo.nameWithOwner,
        private: Boolean(repo.isPrivate),
        description: repo.description ?? '',
        url: repo.url,
        sshUrl: repo.sshUrl,
        updatedAt: repo.updatedAt,
      });
    }
  }
  const repos = [...seen.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { available: true, repos };
}
