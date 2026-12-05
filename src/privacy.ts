import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';

/** System Settings › Privacy & Security › Full Disk Access. */
export const PRIVACY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';

/**
 * macOS protects Documents, Desktop, Downloads and iCloud Drive: a program
 * you haven't allowed gets EPERM even though the file is there. Homebrew's
 * node counts as a new program after every upgrade, so this comes back.
 */
export function blockedByMacOS(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' && (error as NodeJS.ErrnoException | null)?.code === 'EPERM';
}

export type FolderAccess = 'ok' | 'blocked' | 'missing';

export async function canRead(path: string): Promise<FolderAccess> {
  try {
    await readdir(path);
    return 'ok';
  } catch (error) {
    if (blockedByMacOS(error)) return 'blocked';
    return 'missing';
  }
}

/** The node program macOS has to allow: the real file, which is what Full Disk Access lists. */
export function nodeProgram(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

export function blockedExplanation(nodePath: string): string {
  return (
    'macOS is stopping Kiln from opening this folder. Background programs need your permission for ' +
    'Documents, Desktop and Downloads, and Homebrew’s node counts as a new program each time it updates. ' +
    `Allow ${nodePath} in Full Disk Access, then restart Kiln.`
  );
}
