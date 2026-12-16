import type { RunStatus } from './store.ts';
import { statusWord } from './words.ts';

/**
 * What a build sent to the app stores. A lane writes one JSON line per stage
 * to the file named by $KILN_REPORT; Kiln keeps the result on the run and
 * says what to look for in App Store Connect or Play Console.
 */

export type StoreName = 'testflight' | 'app-store' | 'play';
export type StorePlatform = 'ios' | 'android' | 'macos';
export type StoreStage = 'built' | 'sent' | 'skipped';

export interface StoreResult {
  stage: StoreStage;
  platform: StorePlatform;
  store: StoreName;
  /** Play only: internal, alpha, beta or production. */
  track?: string;
  /** The version people see, like 1.1.34. */
  version?: string;
  /** The build number (iOS) or version code (Android) sent. */
  build: number;
  /** The store's highest number before this build. */
  previous?: number;
  /** The build number pubspec.yaml asked for, when there is one. */
  expected?: number;
  at?: string;
}

const STORES: StoreName[] = ['testflight', 'app-store', 'play'];
const PLATFORMS: StorePlatform[] = ['ios', 'android', 'macos'];
const STAGES: StoreStage[] = ['built', 'sent', 'skipped'];

const whole = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
};
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, 64) : undefined;

export function parseReports(body: string): StoreResult[] {
  const reports: StoreResult[] = [];
  for (const raw of body.split('\n')) {
    if (!raw.trim()) continue;
    let fields: Record<string, unknown>;
    try {
      fields = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!fields || typeof fields !== 'object') continue;
    const build = whole(fields.build);
    const stage = fields.stage as StoreStage;
    const platform = fields.platform as StorePlatform;
    const store = fields.store as StoreName;
    if (build === undefined || !STAGES.includes(stage) || !PLATFORMS.includes(platform) || !STORES.includes(store)) continue;
    const report: StoreResult = {
      stage,
      platform,
      store,
      track: text(fields.track),
      version: text(fields.version),
      build,
      previous: whole(fields.previous),
      expected: whole(fields.expected),
      at: text(fields.at),
    };
    for (const key of Object.keys(report) as (keyof StoreResult)[]) {
      if (report[key] === undefined) delete report[key];
    }
    reports.push(report);
  }
  return reports;
}

/** One result per store and track: the last stage, with what earlier lines said. */
export function summarise(reports: StoreResult[]): StoreResult[] {
  const byStore = new Map<string, StoreResult>();
  for (const report of reports) {
    const key = `${report.platform}|${report.store}|${report.track ?? ''}`;
    const before = byStore.get(key);
    byStore.set(key, before && before.build === report.build ? { ...before, ...report } : report);
  }
  return [...byStore.values()];
}

/** The success lines of the lanes Kiln writes, for a lane that wrote no report. */
export function logReports(log: string): StoreResult[] {
  const found: StoreResult[] = [];
  for (const line of log.split('\n')) {
    let m = line.match(/Build (\d+) sent to TestFlight\./);
    if (m) found.push({ stage: 'sent', platform: 'ios', store: 'testflight', build: Number(m[1]) });
    m = line.match(/Build (\d+) sent to App Store review/);
    if (m) found.push({ stage: 'sent', platform: 'ios', store: 'app-store', build: Number(m[1]) });
    m = line.match(/Version code (\d+) sent to Play internal testing\./);
    if (m) found.push({ stage: 'sent', platform: 'android', store: 'play', track: 'internal', build: Number(m[1]) });
    m = line.match(/Version code (\d+) (?:is rolling out on Play production|is a draft production release)/);
    if (m) found.push({ stage: 'sent', platform: 'android', store: 'play', track: 'production', build: Number(m[1]) });
  }
  return found;
}

export function pubspecVersion(pubspec: string): { version: string; build?: number } | undefined {
  const m = pubspec.match(/^version:\s*["']?([0-9][^+\s"']*)(?:\+(\d+))?["']?\s*$/m);
  return m ? { version: m[1], build: m[2] === undefined ? undefined : Number(m[2]) } : undefined;
}

const PLAY_TRACKS: Record<string, string> = {
  internal: 'internal testing',
  alpha: 'closed testing',
  beta: 'open testing',
  production: 'production',
};

export function storeLabel(store: StoreName, track?: string): string {
  if (store === 'testflight') return 'TestFlight';
  if (store === 'app-store') return 'App Store';
  return `Play ${PLAY_TRACKS[track ?? 'internal'] ?? `${track} track`}`;
}

const numberWord = (r: StoreResult) => (r.platform === 'android' ? 'version code' : 'build');
const console_ = (r: StoreResult) => (r.store === 'play' ? 'Play Console' : 'App Store Connect');
const withVersion = (r: StoreResult) => (r.version ? `${r.version} (${r.build})` : `(${r.build})`);

/** Short, for kiln status: "TestFlight 1.1.34 (58)". */
export function storeLine(r: StoreResult): string {
  const where = `${storeLabel(r.store, r.track)} ${withVersion(r)}`;
  return r.stage === 'sent' ? where : `${where} not sent`;
}

/** Things that don't add up, in plain words. `others` are results of other runs of the same commit. */
export function storeWarnings(status: string, results: StoreResult[], others: StoreResult[] = []): string[] {
  const warnings: string[] = [];
  for (const r of results) {
    const where = storeLabel(r.store, r.track);
    const what = `${numberWord(r) === 'build' ? 'Build' : 'Version code'} ${r.build}${r.version ? ` (${r.version})` : ''}`;
    if (r.stage === 'skipped') {
      warnings.push(`${what} was built, but the upload was skipped, so it’s not in ${where}.`);
    } else if (r.stage === 'built' && status !== 'passed') {
      warnings.push(`${what} was built but never reached ${where}. Nothing new is in ${where} from this run.`);
    } else if (r.stage === 'built') {
      warnings.push(`${what} was built, but the lane didn’t say it reached ${where}. Look in ${console_(r)} before you rely on it.`);
    }
    if (r.stage === 'sent' && r.expected !== undefined && r.expected !== r.build) {
      warnings.push(
        `${where} got ${numberWord(r)} ${r.build}, but pubspec.yaml says ${r.expected}. Look for ${r.build} in ${console_(r)}, not ${r.expected}.`,
      );
    }
  }
  const all = [...results, ...others].filter((r) => r.stage === 'sent');
  const ios = all.find((r) => r.platform === 'ios');
  const android = all.find((r) => r.platform === 'android');
  const mine = results.some((r) => r.platform === 'ios' || r.platform === 'android');
  if (mine && ios && android && ios.build !== android.build) {
    warnings.push(`iOS got build ${ios.build} and Android got version code ${android.build} from the same commit.`);
  }
  return warnings;
}

export interface StoreChecks {
  title: string;
  steps: string[];
}

/** What to look for on the store's own site, with this build's numbers filled in. */
export function storeChecks(r: StoreResult): StoreChecks | undefined {
  if (r.stage !== 'sent') return undefined;
  const v = r.version ?? 'this version';
  const pick = r.version ? `${r.version} (${r.build})` : `build ${r.build}`;
  if (r.store === 'testflight') {
    return {
      title: 'Check TestFlight',
      steps: [
        'Open App Store Connect → your app → TestFlight → iOS builds.',
        `Version ${v}, build ${r.build} should be there. It shows “Processing” first, usually for 5 to 30 minutes, then “Ready to Submit” or “Testing”.`,
        `App Store Connect shows it as ${pick}: the number in brackets is the build number.`,
        `To send it for review: Distribution → the iOS version page → Build → pick ${pick}. It's only in that list if the version page says ${v}.`,
      ],
    };
  }
  if (r.store === 'app-store') {
    return {
      title: 'Check the App Store version',
      steps: [
        `Open App Store Connect → your app → Distribution → iOS version ${v}.`,
        `Its Build section should show ${pick}. It may say “Processing” for 5 to 30 minutes first.`,
        'The status is “Prepare for Submission” until you press Submit for Review, then “Waiting for Review”.',
      ],
    };
  }
  if (r.store === 'play') {
    const track = r.track ?? 'internal';
    const page =
      track === 'production'
        ? 'Test and release → Production'
        : `Test and release → Testing → ${capitalise(PLAY_TRACKS[track] ?? track)}`;
    const steps = [
      `Open Play Console → your app → ${page} → Releases.`,
      `The newest release should have version code ${r.build}${r.version ? `, version name ${r.version}` : ''}.`,
      `Test and release → App bundle explorer should list version code ${r.build} too.`,
    ];
    if (track === 'production') {
      steps.push('If it’s a draft, roll it out from that page when you’re ready.');
    } else {
      steps.push(`For production: promote version code ${r.build} from this release, so people get exactly the build you tested.`);
    }
    return { title: `Check ${storeLabel(r.store, r.track)}`, steps };
  }
  return undefined;
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

interface StatusRun {
  id: number;
  pipeline: string;
  status: string;
  stores: StoreResult[];
}

interface StatusLatest {
  store: StoreName;
  track?: string;
  version?: string;
  build: number;
  at: string;
}

const shortDate = (iso: string) => {
  const d = new Date(iso);
  const month = d.toLocaleString('en-GB', { month: 'short' });
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${d.getDate()} ${month} ${time}`;
};

/** A project's lines in kiln status: its latest run, then what each store has. */
export function statusLines(name: string, last: StatusRun | undefined, latest: StatusLatest[]): string[] {
  const indent = ' '.repeat(21);
  const run = last ? `#${last.id} ${last.pipeline} ${statusWord(last.status as RunStatus, last.pipeline).toLowerCase()}` : 'no runs yet';
  const sent = last?.stores.length ? ` · ${last.stores.map(storeLine).join(' · ')}` : '';
  const lines = [`${name.padEnd(20)} ${run}${sent}`];
  for (const warning of last ? storeWarnings(last.status, last.stores) : []) lines.push(`${indent}! ${warning}`);
  if (latest.length) {
    const known = latest.map((l) => `${storeLabel(l.store, l.track)} ${l.version ? `${l.version} (${l.build})` : `(${l.build})`}, ${shortDate(l.at)}`);
    lines.push(`${indent}In the stores: ${known.join(' · ')}`);
  }
  return lines;
}

export interface StoreView {
  results: (StoreResult & { label: string; line: string; checks?: StoreChecks })[];
  warnings: string[];
}

/** What the run page shows about the stores. `others` are results of other runs of the same commit. */
export function storeView(status: string, results: StoreResult[], others: StoreResult[]): StoreView {
  return {
    results: results.map((r) => ({ ...r, label: storeLabel(r.store, r.track), line: storeLine(r), checks: storeChecks(r) })),
    warnings: storeWarnings(status, results, others),
  };
}
