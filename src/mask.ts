const MIN_LENGTH = 4;
export const MASK = '••••';

/**
 * Returns a function that hides secret values in a line of log output. Each
 * line of a multi-line secret (such as a private key) is hidden on its own,
 * since logs arrive a line at a time. Very short values are left alone, or
 * every "a" in the log would vanish.
 */
export function createMasker(secrets: string[]): (line: string) => string {
  const parts = [
    ...new Set(
      secrets
        .flatMap((secret) => [secret, ...secret.split(/\r?\n/)])
        .map((part) => part.trim())
        .filter((part) => part.length >= MIN_LENGTH),
    ),
  ].sort((a, b) => b.length - a.length);
  return (line) => parts.reduce((text, part) => text.split(part).join(MASK), line);
}
