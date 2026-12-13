import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { branchMatches, hasConfig, parseConfig, parseWorkflow, readConfig } from '../src/config.ts';

const RELEASE = `title: iOS production
on:
  push: [main, "release/*"]
  schedule: weekdays 02:00
timeout: 120
steps:
  - run: scripts/release.sh ios
artifacts:
  - build/ios/ipa/*.ipa
`;

test('a workflow file names its branches under on: push', () => {
  const workflow = parseWorkflow('ios-release', RELEASE);
  assert.equal(workflow.id, 'ios-release');
  assert.equal(workflow.title, 'iOS production');
  assert.deepEqual(workflow.branches, ['main', 'release/*']);
  assert.equal(workflow.watch, 'main');
  assert.equal(workflow.file, '.kiln/workflows/ios-release.yml');
  assert.equal(workflow.schedule?.minute, 0);
  assert.equal(workflow.timeoutMinutes, 120);
});

test('watch still works, as one branch or a list', () => {
  const config = parseConfig(`pipelines:
  one:
    watch: beta
    steps: [{ run: "true" }]
  many:
    watch: [beta, main]
    steps: [{ run: "true" }]
`);
  assert.deepEqual(config.pipelines.map((p) => p.branches), [['beta'], ['beta', 'main']]);
  assert.equal(config.pipelines[0].watch, 'beta');
});

test('a workflow with only patterns has no default branch', () => {
  const workflow = parseWorkflow('rc', 'on:\n  push: "release/*"\nsteps:\n  - run: "true"\n');
  assert.deepEqual(workflow.branches, ['release/*']);
  assert.equal(workflow.watch, undefined);
});

test('a branch that is not a name is refused', () => {
  assert.throws(() => parseWorkflow('x', 'on:\n  push: ["main branch"]\nsteps:\n  - run: "true"\n'), /not a branch name/);
});

test('patterns: * stays within one part, ** crosses parts', () => {
  assert.ok(branchMatches('main', 'main'));
  assert.ok(!branchMatches('main', 'main2'));
  assert.ok(branchMatches('release/*', 'release/1.4'));
  assert.ok(!branchMatches('release/*', 'release/1.4/hotfix'));
  assert.ok(branchMatches('release/**', 'release/1.4/hotfix'));
  assert.ok(branchMatches('feature-*', 'feature-login'));
  assert.ok(!branchMatches('v1.*', 'v1x2'));
  assert.ok(branchMatches('v1.*', 'v1.2'));
});

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-wf-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const BETA = 'title: iOS beta\non:\n  push: beta\nsteps:\n  - run: scripts/beta.sh ios\n';

test('workflow files alone are a whole config, in file name order', () => {
  const dir = folder({ '.kiln/workflows/ios-release.yml': RELEASE, '.kiln/workflows/ios-beta.yaml': BETA, '.kiln/workflows/notes.md': 'x' });
  assert.ok(hasConfig(dir));
  const config = readConfig(dir);
  assert.deepEqual(config.pipelines.map((p) => p.id), ['ios-beta', 'ios-release']);
  assert.equal(config.pipelines[0].file, '.kiln/workflows/ios-beta.yaml');
});

test('kiln.yml and workflow files add up, and kiln.yml may hold just the name', () => {
  const both = folder({
    'kiln.yml': 'name: Demo\npipelines:\n  checks:\n    steps:\n      - run: "true"\n',
    '.kiln/workflows/ios-beta.yml': BETA,
  });
  const config = readConfig(both);
  assert.equal(config.name, 'Demo');
  assert.deepEqual(config.pipelines.map((p) => p.id), ['checks', 'ios-beta']);
  assert.equal(config.pipelines[0].file, 'kiln.yml');
  const nameOnly = folder({ 'kiln.yml': 'name: Demo\n', '.kiln/workflows/ios-beta.yml': BETA });
  assert.deepEqual(readConfig(nameOnly).pipelines.map((p) => p.id), ['ios-beta']);
});

test('the same id in kiln.yml and a workflow file is an error', () => {
  const dir = folder({
    'kiln.yml': 'pipelines:\n  ios-beta:\n    steps:\n      - run: "true"\n',
    '.kiln/workflows/ios-beta.yml': BETA,
  });
  assert.throws(() => readConfig(dir), /"ios-beta" is defined twice, in kiln\.yml and \.kiln\/workflows\/ios-beta\.yml/);
});

test('a project with neither is told to run kiln init', () => {
  const dir = folder({});
  assert.ok(!hasConfig(dir));
  assert.throws(() => readConfig(dir), /kiln init/);
});

test('a new workflow copies another one and points it at new branches', async () => {
  const { createWorkflow } = await import('../src/workflows.ts');
  const dir = folder({
    'kiln.yml': `name: Demo
pipelines:
  ios-beta:
    title: iOS beta
    watch: beta
    schedule: "02:00"
    timeout: 120
    secrets: [ASC_KEY_ID]
    steps:
      - name: Ship
        run: scripts/beta.sh ios
    artifacts:
      - build/ios/ipa/*.ipa
`,
  });
  const file = createWorkflow(dir, { id: 'ios-release', title: 'iOS production', branches: ['main', 'release/*'], from: 'ios-beta' });
  assert.equal(file, '.kiln/workflows/ios-release.yml');
  const release = readConfig(dir).pipelines.find((p) => p.id === 'ios-release')!;
  assert.equal(release.title, 'iOS production');
  assert.deepEqual(release.branches, ['main', 'release/*']);
  assert.equal(release.schedule, undefined);
  assert.equal(release.timeoutMinutes, 120);
  assert.deepEqual(release.secrets, ['ASC_KEY_ID']);
  assert.deepEqual(release.artifacts, ['build/ios/ipa/*.ipa']);
  assert.equal(release.steps[0].run, 'scripts/beta.sh ios');

  const blank = createWorkflow(dir, { id: 'android-release', branches: ['main'] });
  const android = readConfig(dir).pipelines.find((p) => p.id === 'android-release')!;
  assert.equal(blank, '.kiln/workflows/android-release.yml');
  assert.deepEqual(android.branches, ['main']);
  assert.equal(android.steps.length, 1);

  assert.throws(() => createWorkflow(dir, { id: 'ios-beta', branches: ['x'] }), /already a workflow/);
  assert.throws(() => createWorkflow(dir, { id: 'ios-release', branches: ['x'] }), /already exists/);
  assert.throws(() => createWorkflow(dir, { id: 'x', branches: ['x'], from: 'nope' }), /no workflow "nope"/);
  assert.throws(() => createWorkflow(dir, { id: 'y', branches: [] }), /at least one branch/);
});

const SOMA = `# Beta builds with Kiln, on this Mac.
name: Soma

pipelines:
  checks:
    title: Checks
    steps:
      - name: Analyze and test
        run: scripts/beta.sh checks

  # The iOS one.
  ios-beta:
    title: iOS beta (TestFlight)
    watch: beta
    timeout: 120
    env:
      LANG: en_US.UTF-8
    steps:
      - name: Ship
        run: scripts/beta.sh ios
    artifacts:
      - build/ios/ipa/*.ipa
`;

const RELEASE_SPEC = {
  title: 'iOS production (App Store)',
  branches: ['main', 'release/*'],
  schedule: '',
  timeout: 150,
  steps: [
    { name: 'Build', run: 'scripts/release.sh ios build' },
    { name: 'Upload', run: 'scripts/release.sh ios upload' },
  ],
  artifacts: ['build/ios/ipa/*.ipa'],
  secrets: ['ASC_KEY_ID'],
};

test('editing a workflow in kiln.yml keeps its comments, env and the others', async () => {
  const { saveWorkflow } = await import('../src/workflows.ts');
  const dir = folder({ 'kiln.yml': SOMA });
  const file = saveWorkflow(dir, 'ios-beta', { ...RELEASE_SPEC, title: 'iOS beta', branches: ['beta', 'beta/*'], schedule: 'weekdays 02:00' });
  assert.equal(file, 'kiln.yml');
  const text = readFileSync(join(dir, 'kiln.yml'), 'utf8');
  assert.match(text, /# Beta builds with Kiln, on this Mac\./);
  assert.match(text, /# The iOS one\./);
  const config = readConfig(dir);
  const ios = config.pipelines.find((p) => p.id === 'ios-beta')!;
  assert.equal(ios.title, 'iOS beta');
  assert.deepEqual(ios.branches, ['beta', 'beta/*']);
  assert.equal(ios.scheduleText, 'weekdays 02:00');
  assert.equal(ios.timeoutMinutes, 150);
  assert.deepEqual(ios.steps.map((s) => s.run), ['scripts/release.sh ios build', 'scripts/release.sh ios upload']);
  assert.deepEqual(ios.secrets, ['ASC_KEY_ID']);
  assert.deepEqual(ios.env, { LANG: 'en_US.UTF-8' });
  assert.equal(config.pipelines.find((p) => p.id === 'checks')!.steps[0].run, 'scripts/beta.sh checks');
});

test('a workflow can be set to run by hand only', async () => {
  const { saveWorkflow } = await import('../src/workflows.ts');
  const dir = folder({ 'kiln.yml': SOMA });
  saveWorkflow(dir, 'ios-beta', { ...RELEASE_SPEC, branches: [], artifacts: [], secrets: [] });
  const ios = readConfig(dir).pipelines.find((p) => p.id === 'ios-beta')!;
  assert.deepEqual(ios.branches, []);
  assert.deepEqual(ios.artifacts, []);
  assert.doesNotMatch(readFileSync(join(dir, 'kiln.yml'), 'utf8'), /watch:/);
});

test('a duplicate gets its own file and keeps the original’s env', async () => {
  const { addWorkflow, saveWorkflow } = await import('../src/workflows.ts');
  const dir = folder({ 'kiln.yml': SOMA });
  const file = addWorkflow(dir, 'ios-release', RELEASE_SPEC, 'ios-beta');
  assert.equal(file, '.kiln/workflows/ios-release.yml');
  const text = readFileSync(join(dir, file), 'utf8');
  assert.match(text, /push: \[ main, release\/\* \]|push:\n\s+- main/);
  const release = readConfig(dir).pipelines.find((p) => p.id === 'ios-release')!;
  assert.deepEqual(release.branches, ['main', 'release/*']);
  assert.deepEqual(release.env, { LANG: 'en_US.UTF-8' });
  assert.equal(release.scheduleText, undefined);
  saveWorkflow(dir, 'ios-release', { ...RELEASE_SPEC, schedule: '03:00', branches: ['main'] });
  const again = readConfig(dir).pipelines.find((p) => p.id === 'ios-release')!;
  assert.deepEqual(again.branches, ['main']);
  assert.equal(again.scheduleText, '03:00');
  assert.match(readFileSync(join(dir, file), 'utf8'), /^# A Kiln workflow/);
});

test('saving refuses what would break the config, and writes nothing', async () => {
  const { addWorkflow, saveWorkflow } = await import('../src/workflows.ts');
  const dir = folder({ 'kiln.yml': SOMA });
  assert.throws(() => saveWorkflow(dir, 'ios-beta', { ...RELEASE_SPEC, steps: [] }), /no steps/);
  assert.throws(() => saveWorkflow(dir, 'ios-beta', { ...RELEASE_SPEC, schedule: '2am' }), /schedule/);
  assert.throws(() => saveWorkflow(dir, 'ios-beta', { ...RELEASE_SPEC, branches: ['main branch'] }), /not a branch name/);
  assert.throws(() => saveWorkflow(dir, 'nope', RELEASE_SPEC), /no workflow "nope"/);
  assert.throws(() => addWorkflow(dir, 'checks', RELEASE_SPEC), /already a workflow/);
  assert.throws(() => addWorkflow(dir, 'Bad id!', RELEASE_SPEC), /letters, numbers/);
  assert.equal(readFileSync(join(dir, 'kiln.yml'), 'utf8'), SOMA);
});

test('deleting removes the workflow from wherever it lives, but not the last one', async () => {
  const { addWorkflow, deleteWorkflow } = await import('../src/workflows.ts');
  const dir = folder({ 'kiln.yml': SOMA });
  addWorkflow(dir, 'ios-release', RELEASE_SPEC);
  deleteWorkflow(dir, 'ios-release');
  assert.ok(!existsSync(join(dir, '.kiln/workflows/ios-release.yml')));
  deleteWorkflow(dir, 'checks');
  assert.deepEqual(readConfig(dir).pipelines.map((p) => p.id), ['ios-beta']);
  assert.match(readFileSync(join(dir, 'kiln.yml'), 'utf8'), /# The iOS one\./);
  assert.throws(() => deleteWorkflow(dir, 'ios-beta'), /at least one workflow/);
});
