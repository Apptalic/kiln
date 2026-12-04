import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import type { DetectedProject } from '../src/detect.ts';
import { generateSetup, secretsFor } from '../src/generate.ts';

const flutter: DetectedProject = {
  kind: 'flutter',
  name: 'lumen',
  ios: {
    bundleId: 'com.example.lumen',
    teamId: 'ABCDE12345',
    workspace: 'ios/Runner.xcworkspace',
    project: 'ios/Runner.xcodeproj',
    schemes: ['Runner', 'dev', 'prod'],
    configurations: ['Release', 'Release-dev', 'Release-prod'],
  },
  android: { packageName: 'com.example.lumen', flavors: ['dev', 'prod'], module: 'app', gradleFile: 'android/app/build.gradle.kts' },
  flavors: ['dev', 'prod'],
  fastlane: { exists: false, lanes: [] },
  supported: true,
};

test('a Flutter app gets checks, TestFlight and Play pipelines that parse', () => {
  const setup = generateSetup(flutter, { checks: true, ios: true, android: true, watch: 'beta', flavor: 'prod' });
  const config = parseConfig(setup.kilnYml);
  assert.equal(config.name, 'lumen');
  assert.deepEqual(config.pipelines.map((p) => p.id), ['checks', 'ios-beta', 'android-beta']);
  const ios = config.pipelines.find((p) => p.id === 'ios-beta')!;
  assert.equal(ios.watch, 'beta');
  assert.deepEqual(ios.secrets, ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8']);
  assert.equal(config.pipelines.find((p) => p.id === 'checks')!.watch, undefined);
});

test('kiln.yml is written out in full, without YAML shortcuts', () => {
  const { kilnYml } = generateSetup(flutter, { checks: true, ios: true, android: true });
  assert.doesNotMatch(kilnYml, /[&*]a\d/);
});

test('the Flutter Fastfile has the app filled in, for the chosen flavour', () => {
  const { fastfile } = generateSetup(flutter, { checks: true, ios: true, android: true, flavor: 'prod' });
  assert.ok(fastfile);
  assert.match(fastfile, /IOS_BUNDLE_ID = 'com\.example\.lumen'/);
  assert.match(fastfile, /IOS_SCHEME = 'prod'/);
  assert.match(fastfile, /IOS_CONFIGURATION = 'Release-prod'/);
  assert.match(fastfile, /IOS_TEAM_ID = 'ABCDE12345'/);
  assert.match(fastfile, /ANDROID_PACKAGE = 'com\.example\.lumen'/);
  assert.match(fastfile, /FLUTTER_ARGS = \['--flavor', 'prod'\]/);
  assert.doesNotMatch(fastfile, /\{\{/);
});

test('without flavours the Flutter defaults are used', () => {
  const { fastfile } = generateSetup({ ...flutter, flavors: [], ios: { ...flutter.ios!, schemes: ['Runner'] } }, {
    checks: false,
    ios: true,
    android: false,
  });
  assert.match(fastfile!, /IOS_SCHEME = 'Runner'/);
  assert.match(fastfile!, /IOS_CONFIGURATION = 'Release'/);
  assert.match(fastfile!, /FLUTTER_ARGS = \[\]/);
});

test('an existing Fastfile is kept, and the lanes it needs are named', () => {
  const setup = generateSetup({ ...flutter, fastlane: { exists: true, lanes: ['ios beta'] } }, {
    checks: true,
    ios: true,
    android: true,
  });
  assert.equal(setup.fastfile, undefined);
  assert.deepEqual(setup.missingLanes, ['android beta']);
});

test('only the chosen targets get pipelines and secrets', () => {
  const setup = generateSetup(flutter, { checks: false, ios: false, android: true });
  const config = parseConfig(setup.kilnYml);
  assert.deepEqual(config.pipelines.map((p) => p.id), ['android-beta']);
  assert.deepEqual(
    secretsFor(config).map((s) => s.name),
    ['PLAY_JSON_KEY', 'ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'],
  );
});

test('native iOS and native Android get their own lanes', () => {
  const ios = generateSetup(
    {
      ...flutter,
      kind: 'ios',
      android: undefined,
      flavors: [],
      ios: { ...flutter.ios!, workspace: undefined, project: 'Lumen.xcodeproj', schemes: ['Lumen'] },
    },
    { checks: true, ios: true, android: false },
  );
  assert.match(ios.fastfile!, /increment_build_number/);
  assert.match(ios.fastfile!, /IOS_PROJECT = 'Lumen\.xcodeproj'/);
  assert.match(ios.fastfile!, /lane :test/);
  assert.doesNotMatch(ios.fastfile!, /flutter/i);

  const android = generateSetup(
    { ...flutter, kind: 'android', ios: undefined, flavors: [], android: { ...flutter.android!, flavors: [], module: 'app' } },
    { checks: true, ios: false, android: true },
  );
  assert.match(android.fastfile!, /android\.injected\.version\.code/);
  assert.match(android.fastfile!, /android\.injected\.signing\.store\.file/);
  assert.match(parseConfig(android.kilnYml).pipelines[0].steps[0].run, /gradlew/);
});

test('each secret says what it is and where to get it', () => {
  const config = parseConfig(generateSetup(flutter, { checks: false, ios: true, android: true }).kilnYml);
  for (const secret of secretsFor(config)) {
    assert.ok(secret.label.length > 0, secret.name);
    assert.ok(secret.help.length > 20, secret.name);
  }
  const p8 = secretsFor(config).find((s) => s.name === 'ASC_KEY_P8')!;
  assert.equal(p8.file, 'p8');
  assert.match(p8.help, /Admin/);
});

test('every generated Fastfile is valid Ruby', { skip: spawnSync('ruby', ['-v']).status !== 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-gen-'));
  const cases = [
    generateSetup(flutter, { checks: true, ios: true, android: true }),
    generateSetup({ ...flutter, kind: 'ios', android: undefined, flavors: [] }, { checks: true, ios: true, android: false }),
    generateSetup({ ...flutter, kind: 'android', ios: undefined, flavors: [] }, { checks: true, ios: false, android: true }),
  ];
  cases.forEach((setup, i) => {
    const file = join(dir, `Fastfile${i}`);
    writeFileSync(file, setup.fastfile!);
    const check = spawnSync('ruby', ['-c', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  });
});
