import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type InstallMethod = 'homebrew' | 'npm' | 'source';

export interface UpdateStatus {
  current: string;
  latest?: string;
  updateAvailable: boolean;
  /** What to run to update, matching how Kiln was installed. */
  command?: string;
}

/** Kiln's own version, from its package.json. */
export function currentVersion(): string {
  const file = fileURLToPath(new URL('../package.json', import.meta.url));
  return JSON.parse(readFileSync(file, 'utf8')).version;
}

/** Compares x.y.z versions; a pre-release (1.0.0-beta) is older than its release. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.replace(/^v/, '').split('-', 2);
    return { parts: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const diff = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  return x.pre && y.pre ? Math.sign(x.pre.localeCompare(y.pre)) : 0;
}

export function installMethod(scriptPath: string): InstallMethod {
  if (/\/Cellar\/kiln\/|\/opt\/kiln\//.test(scriptPath)) return 'homebrew';
  if (/\/node_modules\/kiln-ci\//.test(scriptPath)) return 'npm';
  return 'source';
}

export function updateCommand(method: InstallMethod, serviceInstalled: boolean): string {
  const update = {
    homebrew: 'brew upgrade apptalic/tap/kiln',
    npm: 'npm install -g kiln-ci@latest',
    source: 'git pull && npm install',
  }[method];
  return serviceInstalled ? `${update} && kiln service restart` : update;
}

async function latestFromNpm(): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/kiln-ci/latest', {
    headers: { Accept: 'application/json', 'User-Agent': 'kiln-ci' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`npm said ${response.status}`);
  return (await response.json()).version;
}

const EVERY_FEW_HOURS = 6 * 60 * 60 * 1000;

/**
 * Asks npm for Kiln's latest version at most every few hours. Nothing about
 * you or your projects is sent: it's the same request as `npm view`.
 */
export class UpdateChecker {
  private readonly options: {
    current: string;
    method: InstallMethod;
    serviceInstalled: boolean;
    fetchLatest?: () => Promise<string>;
    disabled?: boolean;
    now?: () => number;
  };
  private latest?: string;
  private checkedAt = -Infinity;
  private pending?: Promise<void>;

  constructor(options: UpdateChecker['options']) {
    this.options = options;
  }

  async status(): Promise<UpdateStatus> {
    const { current, method, serviceInstalled, disabled } = this.options;
    if (disabled) return { current, updateAvailable: false };
    const now = (this.options.now ?? Date.now)();
    if (now - this.checkedAt > EVERY_FEW_HOURS) {
      this.pending ??= (async () => {
        try {
          this.latest = await (this.options.fetchLatest ?? latestFromNpm)();
        } catch {
          // Offline or npm unreachable: say nothing rather than guess.
        } finally {
          this.checkedAt = now;
          this.pending = undefined;
        }
      })();
      await this.pending;
    }
    const updateAvailable = Boolean(this.latest && compareVersions(this.latest, current) > 0);
    return {
      current,
      latest: this.latest,
      updateAvailable,
      command: updateAvailable ? updateCommand(method, serviceInstalled) : undefined,
    };
  }
}

/**
 * Homebrew keeps each version in its own Cellar folder and removes old ones,
 * so the background service points at the `opt` link, which follows upgrades.
 */
export function upgradeSafePath(path: string, exists: (path: string) => boolean): string {
  const match = path.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.*)$/);
  if (!match) return path;
  const stable = `${match[1]}/opt/${match[2]}/${match[3]}`;
  return exists(stable) ? stable : path;
}
