import type { RunStatus } from './store.ts';

export function githubRepo(remote: string): { owner: string; repo: string } | undefined {
  const match = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? { owner: match[1], repo: match[2] } : undefined;
}

export function githubState(status: RunStatus): 'pending' | 'success' | 'failure' | 'error' {
  switch (status) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'failure';
    case 'cancelled':
      return 'error';
    default:
      return 'pending';
  }
}

/** Puts the run's result on the commit, the way hosted CI does. */
export async function postCommitStatus(input: {
  remote: string;
  sha: string;
  token: string;
  pipeline: string;
  status: RunStatus;
  description: string;
}): Promise<void> {
  const repo = githubRepo(input.remote);
  if (!repo) return;
  const response = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/statuses/${input.sha}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'kiln-ci',
      },
      body: JSON.stringify({
        state: githubState(input.status),
        context: `kiln/${input.pipeline}`,
        description: input.description.slice(0, 140),
      }),
    },
  );
  if (!response.ok) throw new Error(`GitHub status failed: ${response.status}`);
}
