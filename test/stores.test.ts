import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  logReports,
  parseReports,
  pubspecVersion,
  statusLines,
  storeChecks,
  storeLabel,
  storeLine,
  storeView,
  storeWarnings,
  summarise,
} from '../src/stores.ts';
import type { StoreResult } from '../src/stores.ts';

const line = (fields: Record<string, unknown>) => JSON.stringify(fields);

test('reports a lane wrote are read, and lines Kiln can’t use are skipped', () => {
  const text = [
    line({ stage: 'built', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58, previous: 57 }),
    'not json',
    line({ stage: 'sent', platform: 'ios', store: 'testflight', build: '58' }),
    line({ stage: 'sent', platform: 'ios', store: 'nowhere', build: 3 }),
    line({ stage: 'sent', platform: 'android', store: 'play', build: 'abc' }),
    '',
  ].join('\n');
  const reports = parseReports(text);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].build, 58);
});

test('the last stage of each store wins, keeping what earlier lines said', () => {
  const results = summarise(
    parseReports(
      [
        line({ stage: 'built', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58, previous: 57, at: '2026-12-16T21:00:00Z' }),
        line({ stage: 'sent', platform: 'ios', store: 'testflight', build: 58, at: '2026-12-16T21:05:00Z' }),
        line({ stage: 'built', platform: 'android', store: 'play', track: 'internal', version: '1.1.34', build: 58, previous: 57 }),
      ].join('\n'),
    ),
  );
  assert.deepEqual(
    results.map((r) => [r.platform, r.stage, r.build, r.previous, r.version, r.at]),
    [
      ['ios', 'sent', 58, 57, '1.1.34', '2026-12-16T21:05:00Z'],
      ['android', 'built', 58, 57, '1.1.34', undefined],
    ],
  );
});

test('Kiln’s own lanes’ success lines count when a lane wrote no report', () => {
  const log = [
    '[21:40:01]: Build 36 sent to TestFlight.',
    '[21:52:10]: Version code 39 sent to Play internal testing.',
    '[22:01:00]: Version code 40 is rolling out on Play production to 20%.',
    '[22:03:00]: Build 41 sent to App Store review.',
  ].join('\n');
  assert.deepEqual(
    logReports(log).map((r) => [r.platform, r.store, r.track, r.build, r.stage]),
    [
      ['ios', 'testflight', undefined, 36, 'sent'],
      ['android', 'play', 'internal', 39, 'sent'],
      ['android', 'play', 'production', 40, 'sent'],
      ['ios', 'app-store', undefined, 41, 'sent'],
    ],
  );
});

test('the version and build number come from pubspec.yaml', () => {
  assert.deepEqual(pubspecVersion('name: soma\nversion: 1.1.34+58\n'), { version: '1.1.34', build: 58 });
  assert.deepEqual(pubspecVersion('version: "2.0.0"\n'), { version: '2.0.0', build: undefined });
  assert.equal(pubspecVersion('name: x\n'), undefined);
});

test('stores are named the way their own sites name them', () => {
  assert.equal(storeLabel('testflight'), 'TestFlight');
  assert.equal(storeLabel('app-store'), 'App Store');
  assert.equal(storeLabel('play', 'internal'), 'Play internal testing');
  assert.equal(storeLabel('play', 'alpha'), 'Play closed testing');
  assert.equal(storeLabel('play', 'beta'), 'Play open testing');
  assert.equal(storeLabel('play', 'production'), 'Play production');
});

const ios: StoreResult = { stage: 'sent', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58, previous: 57, expected: 58 };
const android: StoreResult = { stage: 'sent', platform: 'android', store: 'play', track: 'internal', version: '1.1.34', build: 58, previous: 57, expected: 58 };

test('one line says what reached which store', () => {
  assert.equal(storeLine(ios), 'TestFlight 1.1.34 (58)');
  assert.equal(storeLine(android), 'Play internal testing 1.1.34 (58)');
  assert.equal(storeLine({ ...ios, stage: 'built' }), 'TestFlight 1.1.34 (58) not sent');
});

test('nothing to warn about when the numbers agree', () => {
  assert.deepEqual(storeWarnings('passed', [ios], [android]), []);
});

test('a build that never reached the store is said plainly', () => {
  assert.deepEqual(storeWarnings('failed', [{ ...ios, stage: 'built', build: 36, version: '1.1.32' }], []), [
    'Build 36 (1.1.32) was built but never reached TestFlight. Nothing new is in TestFlight from this run.',
  ]);
});

test('a skipped upload is a warning, even when the run passed', () => {
  assert.match(storeWarnings('passed', [{ ...ios, stage: 'skipped' }], [])[0], /upload was skipped.*not in TestFlight/);
});

test('a number that differs from pubspec.yaml is a warning', () => {
  assert.deepEqual(storeWarnings('passed', [{ ...ios, build: 36, expected: 57 }], []), [
    'TestFlight got build 36, but pubspec.yaml says 57. Look for 36 in App Store Connect, not 57.',
  ]);
});

test('iOS and Android on different numbers for the same commit is a warning', () => {
  assert.deepEqual(storeWarnings('passed', [{ ...ios, build: 36, expected: undefined }], [{ ...android, build: 39, expected: undefined }]), [
    'iOS got build 36 and Android got version code 39 from the same commit.',
  ]);
});

test('what to check in App Store Connect names the exact version and build', () => {
  const checks = storeChecks(ios);
  assert.equal(checks.title, 'Check TestFlight');
  const text = checks.steps.join('\n');
  assert.match(text, /App Store Connect → your app → TestFlight → iOS builds/);
  assert.match(text, /Version 1\.1\.34, build 58/);
  assert.match(text, /Processing.*5 to 30 minutes/);
  assert.match(text, /pick 1\.1\.34 \(58\)/);
  assert.match(text, /version page says 1\.1\.34/);
  assert.match(text, /number in brackets is the build/);
});

test('what to check in Play Console names the exact track and version code', () => {
  const text = storeChecks(android).steps.join('\n');
  assert.match(text, /Play Console → your app → Test and release → Testing → Internal testing → Releases/);
  assert.match(text, /version code 58.*version name 1\.1\.34|1\.1\.34.*version code 58/);
  assert.match(text, /App bundle explorer/);
  assert.match(text, /promote version code 58/);
});

test('a production Play release says where to roll it out', () => {
  const text = storeChecks({ ...android, track: 'production' }).steps.join('\n');
  assert.match(text, /Test and release → Production/);
  assert.match(text, /version code 58/);
});

test('nothing to check for a build that didn’t reach a store', () => {
  assert.equal(storeChecks({ ...ios, stage: 'built' }), undefined);
});

test('kiln status shows what the latest run sent, and what each store has', () => {
  const at = new Date(2026, 11, 16, 21, 40).toISOString();
  const lines = statusLines(
    'Soma',
    { id: 42, pipeline: 'ios-beta', status: 'failed', stores: [{ ...ios, stage: 'built', build: 36, version: '1.1.32', expected: undefined }] },
    [
      { store: 'testflight', version: '1.1.32', build: 35, at },
      { store: 'play', track: 'internal', version: '1.1.33', build: 39, at },
    ],
  );
  assert.deepEqual(lines, [
    'Soma                 #42 ios-beta failed · TestFlight 1.1.32 (36) not sent',
    '                     ! Build 36 (1.1.32) was built but never reached TestFlight. Nothing new is in TestFlight from this run.',
    '                     In the stores: TestFlight 1.1.32 (35), 16 Dec 21:40 · Play internal testing 1.1.33 (39), 16 Dec 21:40',
  ]);
  assert.deepEqual(statusLines('Kiln', undefined, []), ['Kiln                 no runs yet']);
});

test('the run page gets each result named, with its checks and the warnings', () => {
  const view = storeView('passed', [ios], [{ ...android, build: 59 }]);
  assert.equal(view.results[0].label, 'TestFlight');
  assert.equal(view.results[0].line, 'TestFlight 1.1.34 (58)');
  assert.equal(view.results[0].checks?.title, 'Check TestFlight');
  assert.deepEqual(view.warnings, ['iOS got build 58 and Android got version code 59 from the same commit.']);
});

test('only builds that reached a store are compared across iOS and Android', () => {
  assert.deepEqual(
    storeWarnings('passed', [{ ...android, build: 59, expected: undefined }], [{ ...ios, stage: 'built', build: 59 }, { ...ios, build: 58 }]),
    ['iOS got build 58 and Android got version code 59 from the same commit.'],
  );
});

test('the stores’ newest numbers are read from fastlane’s answers', async () => {
  const { playLatest, testflightLatest } = await import('../src/connect.ts');
  assert.deepEqual(
    testflightLatest('[21:00:01]: Latest upload for version 1.1.32 on ios platform is build: 35\n[21:00:01]: Result: 35\n'),
    { latest: 35, version: '1.1.32' },
  );
  assert.deepEqual(testflightLatest('Result: 0\n'), {});
  assert.equal(playLatest("Found '38' version codes in track 'internal'\nResult: [37, 38]\n"), 38);
  assert.equal(playLatest('Result: []\n'), undefined);
});

test('Kiln keeps the newest build each store has, and a store check doesn’t forget the version', async () => {
  const { Store } = await import('../src/store.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'kiln-latest-')), 'kiln.db'));
  const project = store.addProject(mkdtempSync(join(tmpdir(), 'kiln-app-')), 'Demo');
  store.rememberInStore(project.id, { platform: 'android', store: 'play', track: 'internal', version: '1.1.34', build: 58, at: '2026-12-16T21:00:00Z', runId: 7 });
  store.rememberInStore(project.id, { platform: 'android', store: 'play', track: 'internal', build: 58, at: '2026-12-17T09:00:00Z' });
  store.rememberInStore(project.id, { platform: 'android', store: 'play', track: 'internal', build: 57, at: '2026-12-17T09:01:00Z' });
  assert.deepEqual(store.latestInStores(project.id), [
    { platform: 'android', store: 'play', track: 'internal', version: '1.1.34', build: 58, at: '2026-12-17T09:00:00Z', runId: 7 },
  ]);
  store.rememberInStore(project.id, { platform: 'android', store: 'play', track: 'internal', build: 60, at: '2026-12-18T09:00:00Z' });
  assert.deepEqual(store.latestInStores(project.id).map((l) => [l.build, l.version, l.runId]), [[60, undefined, undefined]]);
});
