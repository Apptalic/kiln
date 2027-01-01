import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectProject } from './detect.ts';
import type { Store } from './store.ts';
import type { AppKind } from './detect.ts';
import { blockedExplanation, canRead, nodeProgram } from './privacy.ts';
import type { FolderAccess } from './privacy.ts';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface CheckFix {
  text: string;
  /** A command to paste into Terminal. */
  command?: string;
  /** Offer to open Full Disk Access and show node in Finder. */
  privacy?: boolean;
  link?: string;
}

export interface Check {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  fix?: CheckFix;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DoctorProject {
  id: number;
  name: string;
  path: string;
  kind: AppKind;
  hasPodfile: boolean;
}

export interface DoctorInput {
  platform: NodeJS.Platform;
  nodeVersion: string;
  projects: DoctorProject[];
  freeBytes: () => Promise<number>;
  kilnUsageBytes: () => Promise<number>;
  /** Runs a command; throws an error with code ENOENT when it isn't installed. */
  run: (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;
  /** Where the Android SDK is, if found. */
  androidSdk?: string;
  /** Whether Kiln may open a folder; macOS can block it. */
  canRead?: (path: string) => Promise<FolderAccess>;
  /** The node program macOS needs to allow. */
  nodePath?: string;
}

const GB = 1024 ** 3;
const LOW_DISK = 25 * GB;
const VERY_LOW_DISK = 10 * GB;

function gb(bytes: number): string {
  const value = bytes / GB;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} GB`;
}

async function tool(
  input: DoctorInput,
  command: string,
  args: string[],
): Promise<{ found: boolean; result?: CommandResult }> {
  try {
    return { found: true, result: await input.run(command, args) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { found: false };
    return { found: true, result: { code: 1, stdout: '', stderr: (error as Error).message } };
  }
}

function firstLine(text: string): string {
  return text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
}

/** Checks this Mac has what the projects' builds need, and says how to fix what's missing. */
export async function runDoctor(input: DoctorInput): Promise<Check[]> {
  const kinds = new Set(input.projects.map((p) => p.kind));
  const mac = input.platform === 'darwin';
  const needIos = kinds.has('flutter') || kinds.has('ios');
  const needAndroid = kinds.has('flutter') || kinds.has('android');
  const needFlutter = kinds.has('flutter');
  const needPods = input.projects.some((p) => p.hasPodfile || p.kind === 'flutter');
  const needFastlane = needIos || needAndroid;
  const checks: Check[] = [];
  const skip = (id: string, title: string, detail: string) => checks.push({ id, title, status: 'skip', detail });

  // Node
  const major = Number(input.nodeVersion.replace(/^v/, '').split('.')[0]);
  const minor = Number(input.nodeVersion.split('.')[1]);
  const nodeOk = major > 23 || (major === 23 && minor >= 6);
  checks.push({
    id: 'node',
    title: 'Node.js',
    status: nodeOk ? 'ok' : 'fail',
    detail: nodeOk ? `${input.nodeVersion}` : `${input.nodeVersion} is too old; Kiln needs 23.6 or newer.`,
    fix: nodeOk
      ? undefined
      : mac
        ? { text: 'Update Node.', command: 'brew upgrade node', link: 'https://nodejs.org' }
        : { text: 'Update Node from nodejs.org or your package manager.', link: 'https://nodejs.org/en/download' },
  });

  // git
  const git = await tool(input, 'git', ['--version']);
  checks.push(
    git.found && git.result?.code === 0
      ? { id: 'git', title: 'git', status: 'ok', detail: firstLine(git.result.stdout).replace(/^git version /, '') }
      : {
          id: 'git',
          title: 'git',
          status: 'fail',
          detail: 'git isn’t installed.',
          fix: mac
            ? { text: 'Install Apple’s command line tools.', command: 'xcode-select --install' }
            : { text: 'Install git from your package manager.' },
        },
  );

  // Xcode
  if (!needIos) skip('xcode', 'Xcode', 'Not needed: no project builds for iOS.');
  else if (!mac) skip('xcode', 'Xcode', 'iOS builds need a Mac; this computer can still build Android.');
  else {
    const xcode = await tool(input, 'xcodebuild', ['-version']);
    const text = `${xcode.result?.stdout ?? ''}${xcode.result?.stderr ?? ''}`;
    if (!xcode.found || /requires Xcode|active developer directory/i.test(text)) {
      checks.push({
        id: 'xcode',
        title: 'Xcode',
        status: 'fail',
        detail: 'Xcode isn’t installed, or isn’t selected.',
        fix: {
          text: 'Install Xcode from the App Store, then select it.',
          command: 'sudo xcode-select -s /Applications/Xcode.app',
          link: 'https://apps.apple.com/app/xcode/id497799835',
        },
      });
    } else if (/license/i.test(text)) {
      checks.push({
        id: 'xcode',
        title: 'Xcode',
        status: 'fail',
        detail: 'The Xcode licence hasn’t been accepted, so Xcode won’t build.',
        fix: { text: 'Accept it once (it asks for your Mac password).', command: 'sudo xcodebuild -license accept' },
      });
    } else {
      checks.push({ id: 'xcode', title: 'Xcode', status: 'ok', detail: text.split('\n').filter(Boolean).join(', ') });
    }
  }

  // Flutter
  if (!needFlutter) skip('flutter', 'Flutter', 'Not needed: no Flutter projects.');
  else {
    const flutter = await tool(input, 'flutter', ['--version']);
    checks.push(
      flutter.found && flutter.result?.code === 0
        ? {
            id: 'flutter',
            title: 'Flutter',
            status: 'ok',
            detail: firstLine(flutter.result.stdout).split('•')[0].trim(),
          }
        : {
            id: 'flutter',
            title: 'Flutter',
            status: 'fail',
            detail: 'Flutter isn’t on the PATH Kiln uses.',
            fix: {
              text: 'Install Flutter, or add its bin folder to your PATH, then restart Kiln.',
              link: 'https://docs.flutter.dev/get-started/install',
            },
          },
    );
  }

  // fastlane
  if (!needFastlane) skip('fastlane', 'fastlane', 'Not needed: no app pipelines.');
  else {
    const fastlane = await tool(input, 'fastlane', ['--version']);
    const version = `${fastlane.result?.stdout ?? ''}`.match(/fastlane (\d+\.\d+\.\d+)/)?.[1];
    checks.push(
      fastlane.found && fastlane.result?.code === 0
        ? { id: 'fastlane', title: 'fastlane', status: 'ok', detail: version ?? 'Installed' }
        : {
            id: 'fastlane',
            title: 'fastlane',
            status: 'fail',
            detail: 'fastlane isn’t installed. It builds, signs and uploads the apps.',
            fix: mac
              ? { text: 'Install it with Homebrew.', command: 'brew install fastlane' }
              : { text: 'Install it with Ruby’s gem tool.', command: 'gem install fastlane', link: 'https://docs.fastlane.tools' },
          },
    );
  }

  // CocoaPods
  if (!needPods || !mac) skip('pod', 'CocoaPods', mac ? 'Not needed: no project uses CocoaPods.' : 'Only needed on a Mac.');
  else {
    const pod = await tool(input, 'pod', ['--version']);
    checks.push(
      pod.found && pod.result?.code === 0
        ? { id: 'pod', title: 'CocoaPods', status: 'ok', detail: firstLine(pod.result.stdout) }
        : {
            id: 'pod',
            title: 'CocoaPods',
            status: 'fail',
            detail: 'CocoaPods isn’t installed or doesn’t start. iOS builds need it.',
            fix: { text: 'Install it with Homebrew.', command: 'brew install cocoapods' },
          },
    );
  }

  // Java and the Android SDK
  if (!needAndroid) {
    skip('java', 'Java', 'Not needed: no project builds for Android.');
    skip('android-sdk', 'Android SDK', 'Not needed: no project builds for Android.');
  } else {
    const java = await tool(input, 'java', ['-version']);
    const javaText = `${java.result?.stdout ?? ''}${java.result?.stderr ?? ''}`;
    const javaVersion = javaText.match(/version "([^"]+)"/)?.[1];
    checks.push(
      java.found && java.result?.code === 0
        ? { id: 'java', title: 'Java', status: 'ok', detail: javaVersion ?? firstLine(javaText) }
        : {
            id: 'java',
            title: 'Java',
            status: 'fail',
            detail: 'Java isn’t installed. Android builds need it.',
            fix: mac
              ? { text: 'Install a JDK (17 or newer).', command: 'brew install --cask temurin' }
              : { text: 'Install a JDK, 17 or newer, from your package manager. On Ubuntu: sudo apt install openjdk-17-jdk' },
          },
    );
    checks.push(
      input.androidSdk
        ? { id: 'android-sdk', title: 'Android SDK', status: 'ok', detail: input.androidSdk }
        : {
            id: 'android-sdk',
            title: 'Android SDK',
            status: 'fail',
            detail: 'The Android SDK wasn’t found.',
            fix: {
              text: 'Install Android Studio, which installs the SDK, or set ANDROID_HOME to where it is.',
              link: 'https://developer.android.com/studio',
            },
          },
    );
  }

  // Disk space
  const free = await input.freeBytes();
  const used = await input.kilnUsageBytes().catch(() => 0);
  checks.push({
    id: 'disk',
    title: 'Disk space',
    status: free < VERY_LOW_DISK ? 'fail' : free < LOW_DISK ? 'warn' : 'ok',
    detail: `${gb(free)} free. Kiln uses ${gb(used)} for build copies, logs and files.`,
    fix:
      free >= LOW_DISK
        ? undefined
        : mac
          ? {
              text:
                'An iOS build needs several GB while it runs. Clear Kiln’s build copies below, or free space elsewhere ' +
                '(Xcode’s DerivedData folder is often the biggest win).',
              command: 'rm -rf ~/Library/Developer/Xcode/DerivedData',
            }
          : { text: 'An Android build needs several GB while it runs. Clear Kiln’s build copies below, or free space elsewhere (Gradle’s ~/.gradle/caches folder is often big).' },
  });

  // Each project's folder, then its git, fetched the way background builds fetch it
  for (const project of input.projects) {
    const access = input.canRead ? await input.canRead(project.path) : 'ok';
    if (input.canRead && access === 'blocked') {
      checks.push({
        id: `folder-access-${project.id}`,
        title: `${project.name}: open its folder`,
        status: 'fail',
        detail: 'macOS is stopping Kiln from opening this project’s folder, so it can’t read kiln.yml or build.',
        fix: { text: blockedExplanation(input.nodePath ?? 'node'), command: 'kiln service restart', privacy: true },
      });
      checks.push({
        id: `git-access-${project.id}`,
        title: `${project.name}: fetch in the background`,
        status: 'skip',
        detail: 'Checked once Kiln can open the folder.',
      });
      continue;
    }
    if (input.canRead && access === 'ok') {
      checks.push({ id: `folder-access-${project.id}`, title: `${project.name}: open its folder`, status: 'ok', detail: 'Kiln can read this project.' });
    }
    const id = `git-access-${project.id}`;
    const title = `${project.name}: fetch in the background`;
    let result: CommandResult;
    try {
      result = await input.run('git', ['ls-remote', 'origin', 'HEAD'], {
        cwd: project.path,
        env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
      });
    } catch (error) {
      result = { code: 1, stdout: '', stderr: (error as Error).message };
    }
    if (result.code === 0) {
      checks.push({ id, title, status: 'ok', detail: 'git can fetch without anyone at the keyboard.' });
    } else if (/publickey|passphrase|Host key verification/i.test(result.stderr)) {
      checks.push({
        id,
        title,
        status: 'fail',
        detail: 'git can’t log in to the server without a prompt, so watched branches can’t build.',
        fix: {
          text:
            'If your SSH key has a passphrase, let the Keychain remember it, and add UseKeychain yes and ' +
            'AddKeysToAgent yes for the host in ~/.ssh/config.',
          command: 'ssh-add --apple-use-keychain ~/.ssh/id_ed25519',
        },
      });
    } else if (/Could not resolve host|Network is unreachable|timed out/i.test(result.stderr)) {
      checks.push({ id, title, status: 'warn', detail: `Couldn’t reach the server. Is this ${mac ? 'Mac' : 'computer'} online?` });
    } else if (/No such remote|does not appear to be a git repository/i.test(result.stderr)) {
      checks.push({
        id,
        title,
        status: 'warn',
        detail: 'This project has no "origin" remote, so Kiln builds from the folder itself.',
      });
    } else {
      checks.push({ id, title, status: 'fail', detail: firstLine(result.stderr) || 'git couldn’t fetch.' });
    }
  }

  return checks;
}

// ---- The real Mac ------------------------------------------------------


export function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: { ...process.env, ...options.env }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return reject(error);
        resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr });
      },
    );
  });
}

/** The Android SDK: from the environment, or where Android Studio installs it on macOS and Linux. */
export function findAndroidSdk(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const candidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(home, 'Library', 'Android', 'sdk'), join(home, 'Android', 'Sdk')];
  return candidates.find((path): path is string => Boolean(path) && exists(path as string));
}

function androidSdk(): string | undefined {
  return findAndroidSdk();
}

async function folderBytes(path: string): Promise<number> {
  if (!existsSync(path)) return 0;
  const { stdout } = await runCommand('du', ['-sk', path]);
  return Number(stdout.split(/\s/)[0] || 0) * 1024;
}

/** What runDoctor needs, read from this Mac and Kiln's projects. */
export async function liveDoctorInput(store: Store, kilnHome: string): Promise<DoctorInput> {
  const projects: DoctorProject[] = [];
  for (const project of store.projects()) {
    const found = await detectProject(project.path).catch(() => undefined);
    projects.push({
      id: project.id,
      name: project.name,
      path: project.path,
      kind: found?.kind ?? 'unknown',
      hasPodfile: existsSync(join(project.path, 'ios', 'Podfile')) || existsSync(join(project.path, 'Podfile')),
    });
  }
  return {
    platform: process.platform,
    nodeVersion: process.version,
    projects,
    freeBytes: async () => {
      const stats = await statfs(homedir());
      return stats.bavail * stats.bsize;
    },
    kilnUsageBytes: () => folderBytes(kilnHome),
    run: runCommand,
    canRead,
    nodePath: nodeProgram(),
    androidSdk: androidSdk()?.replace(new RegExp(`^${homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/)`), '~'),
  };
}

export { folderBytes };
