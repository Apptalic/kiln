import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CHECK_PATTERN, isCheck, statusWord } from '../src/words.ts';

test('checks and tests pass; builds, releases and deploys succeed', () => {
  for (const id of ['checks', 'check', 'test', 'tests', 'unit-tests', 'lint', 'ios-test', 'verify']) assert.equal(isCheck(id), true, id);
  for (const id of ['ios-beta', 'android-beta', 'npm-release', 'ios-release', 'build', 'deploy', 'testflight', 'contest']) {
    assert.equal(isCheck(id), false, id);
  }
  assert.equal(statusWord('passed', 'checks'), 'Passed');
  assert.equal(statusWord('passed', 'ios-beta'), 'Succeeded');
  assert.equal(statusWord('failed', 'ios-beta'), 'Failed');
  assert.equal(statusWord('failed', 'checks'), 'Failed');
  assert.equal(statusWord('cancelled', 'checks'), 'Cancelled');
  assert.equal(statusWord('running', 'ios-beta'), 'Running');
  assert.equal(statusWord('queued', 'ios-beta'), 'Queued');
});

test('the web page tells checks from builds the same way', () => {
  const script = readFileSync(join(import.meta.dirname, '..', 'ui', 'app.js'), 'utf8');
  assert.ok(script.includes(`const CHECK_PATTERN = ${CHECK_PATTERN};`), 'ui/app.js has the same CHECK_PATTERN');
});
