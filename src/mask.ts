const MIN_LENGTH = 4;

/**
 * Returns a function that hides secret values in a line of log output,
 * writing the secret's name in their place, like [ASC_KEY_ID]. Each line of a
 * multi-line secret (such as a private key) is hidden on its own, since logs
 * arrive a line at a time. Very short values are left alone, or every "a" in
 * the log would vanish.
 */
export function createMasker(secrets: Record<string, string>): (line: string) => string {
  const parts = new Map<string, string>();
  for (const [name, secret] of Object.entries(secrets)) {
    for (const part of [secret, ...secret.split(/\r?\n/)].map((p) => p.trim())) {
      if (part.length >= MIN_LENGTH && !parts.has(part)) parts.set(part, `[${name}]`);
    }
  }
  const ordered = [...parts].sort(([a], [b]) => b.length - a.length);
  return (line) => ordered.reduce((text, [part, label]) => text.split(part).join(label), line);
}

const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** Takes out terminal colour and cursor codes, which a web page can't show. */
export function stripColours(line: string): string {
  return line.replace(ANSI, '');
}
