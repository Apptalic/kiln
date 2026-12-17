import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkTitle, machine } from './desktop.ts';

const exec = promisify(execFile);

export interface Branch {
  name: string;
  /** On this Mac. */
  local: boolean;
  /** On the remote (GitHub, GitLab…). Kiln builds what's there. */
  remote: boolean;
  current: boolean;
}

export interface BranchList {
  current?: string;
  hasRemote: boolean;
  /** What to call the remote: GitHub, GitLab, Bitbucket, or "the remote". */
  remoteName: string;
  /** Why the remote's branches couldn't be read, in plain words. */
  remoteError?: string;
  branches: Branch[];
}

/** Git with no prompts, so a missing login fails fast instead of hanging. */
async function git(cwd: string, args: string[], timeout = 20_000): Promise<string> {
  const { stdout } = await exec('git', args, {
    cwd,
    timeout,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10',
    },
  });
  return stdout;
}

function explain(error: unknown): string {
  const text = String((error as { stderr?: string }).stderr ?? (error as Error).message ?? '');
  if (/publickey|passphrase|Authentication failed|could not read Username/i.test(text)) {
    return `Kiln can’t log in to the remote without a prompt. See ${checkTitle()} for the fix.`;
  }
  if (/Could not resolve host|unable to access|timed out|Network is unreachable/i.test(text)) {
    return `Couldn’t reach the remote. Is this ${machine()} online?`;
  }
  if (/does not appear to be a git repository|not found|Repository not found/i.test(text)) {
    return `The remote couldn’t be found, or this ${machine()}’s git login can’t see it.`;
  }
  return 'Couldn’t read the remote’s branches.';
}

/** The project's branches, from this Mac and from its remote. */
export async function listBranches(path: string): Promise<BranchList> {
  const current = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || undefined;
  const local = (await git(path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).catch(() => ''))
    .split('\n')
    .map((b) => b.trim())
    .filter(Boolean);
  const hasRemote = Boolean((await git(path, ['remote']).catch(() => '')).split('\n').includes('origin'));
  const url = hasRemote ? (await git(path, ['remote', 'get-url', 'origin']).catch(() => '')).trim() : '';
  const remoteName = /github\.com/.test(url)
    ? 'GitHub'
    : /gitlab/.test(url)
      ? 'GitLab'
      : /bitbucket/.test(url)
        ? 'Bitbucket'
        : 'the remote';

  let remote: string[] = [];
  let remoteError: string | undefined;
  if (hasRemote) {
    try {
      remote = (await git(path, ['ls-remote', '--heads', 'origin']))
        .split('\n')
        .map((line) => line.split('\t')[1]?.replace(/^refs\/heads\//, ''))
        .filter((b): b is string => Boolean(b));
    } catch (error) {
      remoteError = explain(error);
    }
  }

  const names = [...new Set([...local, ...remote])];
  const branches = names
    .map((name) => ({ name, local: local.includes(name), remote: remote.includes(name), current: name === current }))
    .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
  return { current, hasRemote, remoteName, remoteError, branches };
}
