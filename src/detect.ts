import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

export type AppKind = 'flutter' | 'ios' | 'android' | 'react-native' | 'expo' | 'node' | 'web' | 'unknown';

export interface IosInfo {
  bundleId?: string;
  teamId?: string;
  /** Relative to the project folder. */
  workspace?: string;
  project?: string;
  schemes: string[];
  configurations: string[];
}

export interface AndroidInfo {
  packageName?: string;
  flavors: string[];
  /** The Gradle module that builds the app, such as "app". */
  module: string;
  /** Relative to the project folder. */
  gradleFile: string;
}

export type PackageManager = 'npm' | 'pnpm' | 'yarn';

export interface NodeInfo {
  packageName: string;
  version?: string;
  packageManager: PackageManager;
  /** The package's own scripts worth running as checks, in the order to run them. */
  checks: string[];
  /** A GitHub Actions workflow publishes to npm when a version tag is pushed. */
  publishesOnTag: boolean;
}

export interface DetectedProject {
  kind: AppKind;
  name?: string;
  ios?: IosInfo;
  android?: AndroidInfo;
  node?: NodeInfo;
  /** Build flavours the app is set up with, such as dev and prod. */
  flavors: string[];
  fastlane: { exists: boolean; lanes: string[] };
  supported: boolean;
  notSupportedReason?: string;
}

const ISSUES = 'https://github.com/Apptalic/kiln/issues';
const NOT_YET: Partial<Record<AppKind, string>> = {
  expo: `Expo apps aren't set up automatically yet. Follow ${ISSUES}/10, or write kiln.yml by hand.`,
  'react-native': `React Native apps aren't set up automatically yet. Follow ${ISSUES}/10, or write kiln.yml by hand.`,
  web: `Web apps aren't set up automatically yet. Follow ${ISSUES}/14, or write kiln.yml by hand.`,
  unknown: "Kiln couldn't tell what kind of app this is. You can still write kiln.yml by hand.",
};

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

function readIos(root: string, dir: string): IosInfo | undefined {
  const entries = list(dir);
  const xcodeproj = entries.find((e) => e.endsWith('.xcodeproj'));
  if (!xcodeproj) return undefined;
  const workspace = entries.find((e) => e.endsWith('.xcworkspace'));
  const pbxproj = read(join(dir, xcodeproj, 'project.pbxproj')) ?? '';

  const bundleIds = [...pbxproj.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([\w.-]+)"?;/g)]
    .map((m) => m[1])
    .filter((id) => !/tests?$/i.test(id) && !id.includes('$('));
  // The app itself has the shortest ID; extensions and flavours add to it.
  const bundleId = [...new Set(bundleIds)].sort((a, b) => a.length - b.length)[0];
  const teamId = mostCommon([...pbxproj.matchAll(/DEVELOPMENT_TEAM = "?(\w+)"?;/g)].map((m) => m[1]));
  const configurations = [
    ...new Set([...pbxproj.matchAll(/isa = XCBuildConfiguration;[\s\S]*?name = "?([^";]+)"?;/g)].map((m) => m[1])),
  ].sort();
  const schemes = list(join(dir, xcodeproj, 'xcshareddata', 'xcschemes'))
    .filter((f) => f.endsWith('.xcscheme'))
    .map((f) => basename(f, '.xcscheme'))
    .sort();

  return {
    bundleId,
    teamId,
    workspace: workspace ? relative(root, join(dir, workspace)) : undefined,
    project: relative(root, join(dir, xcodeproj)),
    schemes,
    configurations,
  };
}

function block(text: string, keyword: string): string | undefined {
  const start = text.search(new RegExp(`\\b${keyword}\\s*\\{`));
  if (start < 0) return undefined;
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

function readAndroid(root: string, moduleDir: string): AndroidInfo | undefined {
  const file = ['build.gradle.kts', 'build.gradle'].map((f) => join(moduleDir, f)).find(existsSync);
  if (!file) return undefined;
  const gradle = read(file) ?? '';
  if (!/com\.android\.application|applicationId|android\s*\{/.test(gradle)) return undefined;
  const packageName =
    gradle.match(/applicationId\s*=?\s*["']([\w.]+)["']/)?.[1] ?? gradle.match(/namespace\s*=?\s*["']([\w.]+)["']/)?.[1];
  const flavorsBlock = block(gradle, 'productFlavors') ?? '';
  const inner = flavorsBlock.slice(flavorsBlock.indexOf('{') + 1, -1);
  const flavors = [
    ...[...inner.matchAll(/create\(\s*"(\w+)"\s*\)/g)].map((m) => m[1]),
    ...[...inner.matchAll(/^\s*(\w+)\s*\{/gm)].map((m) => m[1]).filter((n) => n !== 'create'),
  ];
  return {
    packageName,
    flavors: [...new Set(flavors)].sort(),
    module: basename(moduleDir),
    gradleFile: relative(root, file),
  };
}

function readFastlane(root: string): { exists: boolean; lanes: string[] } {
  const fastfile = read(join(root, 'fastlane', 'Fastfile'));
  if (fastfile === undefined) return { exists: false, lanes: [] };
  const lanes: string[] = [];
  let platform: string | undefined;
  let depth = 0;
  let platformDepth = -1;
  for (const line of fastfile.split('\n')) {
    const platformMatch = line.match(/^\s*platform\s+:(\w+)\s+do/);
    const laneMatch = line.match(/^\s*lane\s+:(\w+)/);
    if (platformMatch) {
      platform = platformMatch[1];
      platformDepth = depth;
    }
    if (laneMatch) lanes.push(platform ? `${platform} ${laneMatch[1]}` : laneMatch[1]);
    depth += (line.match(/\b(do|def|if|unless|begin|case)\b/g) ?? []).length;
    depth -= (line.match(/^\s*end\b/g) ?? []).length;
    if (platform && depth <= platformDepth) {
      platform = undefined;
      platformDepth = -1;
    }
  }
  return { exists: true, lanes: [...new Set(lanes)].sort() };
}

const WEB_FRAMEWORKS = ['next', 'vite', 'react-scripts', 'nuxt', '@sveltejs/kit', 'astro', '@angular/core', 'gatsby', '@remix-run/react'];
const CHECK_SCRIPTS = ['typecheck', 'lint', 'build', 'test'];
const NPM_PLACEHOLDER_TEST = /no test specified/;

function publishesOnTag(root: string): boolean {
  const dir = join(root, '.github', 'workflows');
  if (!isDir(dir)) return false;
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .some((name) => {
      const text = read(join(dir, name)) ?? '';
      return /^\s*tags:/m.test(text) && /\b(npm|pnpm|yarn)\s+publish\b/.test(text);
    });
}

function readNode(
  root: string,
  pkg: { name?: string; version?: string; scripts?: Record<string, string> },
): NodeInfo {
  const scripts = pkg.scripts ?? {};
  return {
    packageName: pkg.name ?? basename(root),
    version: pkg.version,
    packageManager: existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : 'npm',
    checks: CHECK_SCRIPTS.filter((name) => scripts[name] && !(name === 'test' && NPM_PLACEHOLDER_TEST.test(scripts[name]))),
    publishesOnTag: publishesOnTag(root),
  };
}

/** Looks at a project folder and works out what kind of app it is. */
export async function detectProject(root: string): Promise<DetectedProject> {
  const pubspec = read(join(root, 'pubspec.yaml'));
  const pkg = (() => {
    try {
      return JSON.parse(read(join(root, 'package.json')) ?? '');
    } catch {
      return undefined;
    }
  })() as
    | {
        name?: string;
        version?: string;
        private?: boolean;
        bin?: unknown;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }
    | undefined;
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const fastlane = readFastlane(root);

  let kind: AppKind = 'unknown';
  let name: string | undefined;
  let ios: IosInfo | undefined;
  let android: AndroidInfo | undefined;
  let node: NodeInfo | undefined;

  if (pubspec && /^\s*flutter:\s*$/m.test(pubspec)) {
    kind = 'flutter';
    name = pubspec.match(/^name:\s*([\w-]+)/m)?.[1];
    ios = isDir(join(root, 'ios')) ? readIos(root, join(root, 'ios')) : undefined;
    android = readAndroid(root, join(root, 'android', 'app'));
  } else if (deps.expo) {
    kind = 'expo';
    name = pkg?.name;
  } else if (deps['react-native']) {
    kind = 'react-native';
    name = pkg?.name;
  } else {
    ios = readIos(root, root) ?? (isDir(join(root, 'ios')) ? readIos(root, join(root, 'ios')) : undefined);
    android = readAndroid(root, join(root, 'app'));
    if (ios) {
      kind = 'ios';
      name = basename(ios.project ?? '', '.xcodeproj') || undefined;
    } else if (android) {
      kind = 'android';
    } else if (pkg && (pkg.bin || (pkg.private !== true && !WEB_FRAMEWORKS.some((name) => deps[name])))) {
      kind = 'node';
      name = pkg.name;
      node = readNode(root, pkg);
    } else if (pkg) {
      kind = 'web';
      name = pkg.name;
    }
  }

  const flavors =
    android?.flavors.length ? android.flavors : ios?.schemes.filter((s) => s !== 'Runner') ?? [];
  const reason = NOT_YET[kind];
  return {
    kind,
    name: name ?? basename(root),
    ios,
    android,
    ...(node ? { node } : {}),
    flavors: kind === 'flutter' ? flavors : android?.flavors ?? [],
    fastlane,
    supported: !reason,
    notSupportedReason: reason,
  };
}
