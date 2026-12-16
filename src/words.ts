import type { RunStatus } from './store.ts';

/** Workflows named like this check the code; the rest build, release or deploy it. */
export const CHECK_PATTERN = /(^|[-_\s])(checks?|tests?|lint|verify)($|[-_\s])/i;

export function isCheck(pipeline: string): boolean {
  return CHECK_PATTERN.test(pipeline);
}

/** A check that works has passed; a build, release or deploy that works has succeeded. */
export function statusWord(status: RunStatus, pipeline: string): string {
  switch (status) {
    case 'passed':
      return isCheck(pipeline) ? 'Passed' : 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'running':
      return 'Running';
    case 'queued':
      return 'Queued';
  }
}
