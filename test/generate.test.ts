import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('written files don’t say secrets are in a Keychain, which Linux doesn’t have', () => {
  const { kilnYml, fastfile } = generateSetup(flutter, { checks: true, ios: true, android: true });
  assert.doesNotMatch(kilnYml, /Keychain/);
  assert.doesNotMatch(fastfile ?? '', /Keychain/);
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

const hasRuby = spawnSync('ruby', ['-v']).status === 0;

/** Runs some of a generated Fastfile's helpers in plain Ruby, without fastlane. */
function rubyHelpers(fastfile: string, names: string[], body: string, root: string, report: string) {
  const defs = names.map((name) => {
    const found = fastfile.match(new RegExp(`^def ${name}\\b[\\s\\S]*?^end$`, 'm'));
    assert.ok(found, `the Fastfile has ${name}`);
    return found[0];
  });
  const script = [
    "require 'json'",
    "require 'time'",
    'module UI',
    '  def self.user_error!(m); raise(m); end',
    '  def self.important(m); warn(m); end',
    'end',
    `ROOT = ${JSON.stringify(root)}`,
    ...defs,
    body,
  ].join('\n');
  return spawnSync('ruby', ['-e', script], { encoding: 'utf8', env: { ...process.env, KILN_REPORT: report } });
}

test('the Flutter Fastfile sends pubspec.yaml’s build number, and refuses one the store already has', { skip: !hasRuby }, () => {
  const { fastfile } = generateSetup(flutter, { checks: true, ios: true, android: true });
  const root = mkdtempSync(join(tmpdir(), 'kiln-pubspec-'));
  writeFileSync(join(root, 'pubspec.yaml'), 'name: lumen\nversion: 1.1.34+58\n');
  const report = join(root, 'report.jsonl');
  const names = ['pubspec_version', 'next_build_number'];
  const ok = rubyHelpers(fastfile!, names, "puts next_build_number(57, 'Google Play')", root, report);
  assert.equal(ok.stdout.trim(), '58', ok.stderr);
  const behind = rubyHelpers(fastfile!, names, "next_build_number(58, 'App Store Connect')", root, report);
  assert.notEqual(behind.status, 0);
  assert.match(behind.stderr, /pubspec\.yaml asks for build 58, but App Store Connect already has 58\. Raise the number after \+ in pubspec\.yaml's version to 59 or more\./);
  writeFileSync(join(root, 'pubspec.yaml'), 'name: lumen\nversion: 1.1.34\n');
  assert.equal(rubyHelpers(fastfile!, names, "puts next_build_number(57, 'TestFlight')", root, report).stdout.trim(), '58');
});

test('every generated Fastfile tells Kiln what it built and sent', { skip: !hasRuby }, () => {
  const cases = [
    generateSetup(flutter, { checks: true, ios: true, android: true }).fastfile!,
    generateSetup({ ...flutter, kind: 'ios', android: undefined, flavors: [] }, { checks: true, ios: true, android: false }).fastfile!,
    generateSetup({ ...flutter, kind: 'android', ios: undefined, flavors: [] }, { checks: true, ios: false, android: true }).fastfile!,
  ];
  for (const fastfile of cases) {
    assert.match(fastfile, /kiln_report\(report\.merge\(stage: 'built'\)\)/);
    assert.ok((fastfile.match(/kiln_report\(report\.merge\(stage: 'sent'\)\)/g) ?? []).length >= 2);
  }
  const root = mkdtempSync(join(tmpdir(), 'kiln-report-'));
  const report = join(root, 'report.jsonl');
  const run = rubyHelpers(
    cases[0],
    ['kiln_report'],
    "kiln_report(platform: 'ios', store: 'testflight', version: nil, build: 58, previous: 57, stage: 'sent')",
    root,
    report,
  );
  assert.equal(run.status, 0, run.stderr);
  const line = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(line.build, 58);
  assert.equal(line.stage, 'sent');
  assert.equal('version' in line, false);
  assert.match(line.at, /^\d{4}-\d\d-\d\dT/);
});

test('production workflows get their own files, on the release branch (#17)', async () => {
  const { parseWorkflow } = await import('../src/config.ts');
  const setup = generateSetup(flutter, { checks: true, ios: true, android: true, watch: 'beta', release: true, releaseBranch: 'main' });
  assert.deepEqual(Object.keys(setup.workflows).sort(), ['.kiln/workflows/android-release.yml', '.kiln/workflows/ios-release.yml']);
  const ios = parseWorkflow('ios-release', setup.workflows['.kiln/workflows/ios-release.yml']);
  assert.equal(ios.title, 'iOS production (App Store)');
  assert.deepEqual(ios.branches, ['main']);
  assert.equal(ios.steps.at(-1)!.run, 'fastlane ios release');
  assert.deepEqual(ios.secrets, ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8']);
  assert.deepEqual(ios.artifacts, ['build/ios/ipa/*.ipa']);
  const android = parseWorkflow('android-release', setup.workflows['.kiln/workflows/android-release.yml']);
  assert.equal(android.title, 'Android production (Google Play)');
  assert.equal(android.steps.at(-1)!.run, 'fastlane android release');
  assert.deepEqual(parseConfig(setup.kilnYml).pipelines.map((p) => p.id), ['checks', 'ios-beta', 'android-beta']);
});

test('no production workflows unless asked for, and only for chosen platforms (#17)', () => {
  assert.deepEqual(generateSetup(flutter, { checks: true, ios: true, android: true }).workflows, {});
  const iosOnly = generateSetup(flutter, { checks: false, ios: true, android: false, release: true });
  assert.deepEqual(Object.keys(iosOnly.workflows), ['.kiln/workflows/ios-release.yml']);
  assert.match(iosOnly.workflows['.kiln/workflows/ios-release.yml'], /push: main/);
});

test('every Fastfile has release lanes that stop short of going live by default (#17)', () => {
  const flutterFile = generateSetup(flutter, { checks: true, ios: true, android: true, release: true }).fastfile!;
  assert.match(flutterFile, /platform :ios do[\s\S]*lane :release do/);
  assert.match(flutterFile, /platform :android do[\s\S]*lane :release do/);
  assert.match(flutterFile, /submit_for_review: submit/);
  assert.match(flutterFile, /track: 'production'/);
  assert.match(flutterFile, /'draft'/);
  assert.match(flutterFile, /release-notes\.txt/);
  const ios = generateSetup({ ...flutter, kind: 'ios', android: undefined, flavors: [] }, { checks: false, ios: true, android: false, release: true });
  assert.match(ios.fastfile!, /lane :release do/);
  assert.match(ios.fastfile!, /upload_to_app_store/);
  const android = generateSetup({ ...flutter, kind: 'android', ios: undefined, flavors: [] }, { checks: false, ios: false, android: true, release: true });
  assert.match(android.fastfile!, /lane :release do/);
  assert.match(android.fastfile!, /track: 'production'/);
});

test('an existing Fastfile is told which release lanes it lacks (#17)', () => {
  const setup = generateSetup({ ...flutter, fastlane: { exists: true, lanes: ['ios beta', 'android beta', 'ios release'] } }, {
    checks: true,
    ios: true,
    android: true,
    release: true,
  });
  assert.deepEqual(setup.missingLanes, ['android release']);
});

const npmPackage: DetectedProject = {
  kind: 'node',
  name: 'kiln-ci',
  node: { packageName: 'kiln-ci', version: '0.13.0', packageManager: 'npm', checks: ['typecheck', 'build', 'test'], publishesOnTag: true },
  flavors: [],
  fastlane: { exists: false, lanes: [] },
  supported: true,
};

test('an npm package gets checks on every branch, from its own scripts', () => {
  const setup = generateSetup(npmPackage, { checks: true, ios: false, android: false });
  const [checks] = parseConfig(setup.kilnYml).pipelines;
  assert.equal(checks.id, 'checks');
  assert.deepEqual(checks.branches, ['**']);
  assert.deepEqual(
    checks.steps.map((s) => s.run),
    ['npm ci', 'npm run typecheck', 'npm run build', 'npm test'],
  );
  assert.equal(setup.fastfile, undefined);
  assert.deepEqual(setup.workflows, {});
});

test('an npm package released by a tag gets a release workflow that tags and waits for npm', async () => {
  const { parseWorkflow } = await import('../src/config.ts');
  const setup = generateSetup(npmPackage, { checks: true, ios: false, android: false, release: true, releaseBranch: 'main' });
  assert.deepEqual(Object.keys(setup.workflows), ['.kiln/workflows/npm-release.yml']);
  const release = parseWorkflow('npm-release', setup.workflows['.kiln/workflows/npm-release.yml']);
  assert.equal(release.title, 'Release to npm');
  assert.deepEqual(release.branches, ['main']);
  assert.deepEqual(release.secrets, []);
  assert.deepEqual(
    release.steps.map((s) => s.run),
    ['npm ci', 'npm run typecheck', 'npm run build', 'npm test', 'kiln ship tag', 'kiln ship wait-npm'],
  );
});

test('no npm release workflow when nothing publishes the tag, and pnpm uses its own commands', () => {
  const pnpm: DetectedProject = {
    ...npmPackage,
    node: { packageName: 'tiny', version: '1.0.0', packageManager: 'pnpm', checks: ['lint', 'test'], publishesOnTag: false },
  };
  const setup = generateSetup(pnpm, { checks: true, ios: false, android: false, release: true });
  assert.deepEqual(setup.workflows, {});
  assert.deepEqual(
    parseConfig(setup.kilnYml).pipelines[0].steps.map((s) => s.run),
    ['pnpm install --frozen-lockfile', 'pnpm run lint', 'pnpm test'],
  );
});
