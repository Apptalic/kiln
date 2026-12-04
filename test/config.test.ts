import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';

test('reads pipelines with their steps, triggers and artifacts', () => {
  const config = parseConfig(`
name: Soma
pipelines:
  ios-beta:
    title: iOS beta (TestFlight)
    watch: beta
    timeout: 90
    env:
      LANG: en_US.UTF-8
    secrets: [ASC_KEY_ID, ASC_ISSUER_ID]
    steps:
      - name: Checks
        run: fastlane checks
      - run: fastlane ios beta
    artifacts:
      - build/ios/ipa/*.ipa
`);
  assert.equal(config.name, 'Soma');
  const pipeline = config.pipelines[0];
  assert.equal(pipeline.id, 'ios-beta');
  assert.equal(pipeline.title, 'iOS beta (TestFlight)');
  assert.equal(pipeline.watch, 'beta');
  assert.equal(pipeline.timeoutMinutes, 90);
  assert.deepEqual(pipeline.env, { LANG: 'en_US.UTF-8' });
  assert.deepEqual(pipeline.secrets, ['ASC_KEY_ID', 'ASC_ISSUER_ID']);
  assert.deepEqual(pipeline.steps, [
    { name: 'Checks', run: 'fastlane checks' },
    { name: 'fastlane ios beta', run: 'fastlane ios beta' },
  ]);
  assert.deepEqual(pipeline.artifacts, ['build/ios/ipa/*.ipa']);
});

test('fills in sensible defaults', () => {
  const config = parseConfig(`
pipelines:
  checks:
    steps:
      - run: npm test
`);
  const pipeline = config.pipelines[0];
  assert.equal(config.name, undefined);
  assert.equal(pipeline.title, 'checks');
  assert.equal(pipeline.watch, undefined);
  assert.equal(pipeline.timeoutMinutes, 60);
  assert.deepEqual(pipeline.env, {});
  assert.deepEqual(pipeline.secrets, []);
  assert.deepEqual(pipeline.artifacts, []);
});

test('says exactly what is wrong', () => {
  assert.throws(() => parseConfig('pipelines: {}'), /no pipelines/i);
  assert.throws(
    () => parseConfig('pipelines:\n  a:\n    steps: []'),
    /pipeline "a" has no steps/i,
  );
  assert.throws(
    () => parseConfig('pipelines:\n  a:\n    steps:\n      - name: x'),
    /step 1 of "a" needs a "run" command/i,
  );
  assert.throws(
    () => parseConfig('pipelines:\n  "bad id":\n    steps:\n      - run: x'),
    /letters, numbers/,
  );
  assert.throws(
    () => parseConfig('pipelines:\n  a:\n    secrets: [lower]\n    steps:\n      - run: x'),
    /secret names/i,
  );
  assert.throws(() => parseConfig(': : :'), /kiln\.yml/);
});
