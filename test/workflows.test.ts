import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
