import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appleStep, parseConfig } from '../src/config.ts';
import { choicesFrom } from '../src/generate.ts';

const pipeline = (run: string) => parseConfig(`pipelines:\n  build:\n    steps:\n      - name: Build\n        run: ${JSON.stringify(run)}\n`).pipelines[0];

test('steps that need Xcode are recognised', () => {
  for (const run of ['fastlane ios beta', 'fastlane mac release', 'xcodebuild -scheme App', 'xcrun altool', 'pod install', 'flutter build ipa --release', 'flutter build ios', 'flutter build macos', 'cd ios && bundle exec fastlane beta']) {
    assert.equal(appleStep(pipeline(run))?.name, 'Build', run);
  }
});

test('Android, npm and test steps don’t need a Mac', () => {
  for (const run of ['fastlane android beta', 'flutter build appbundle', 'flutter test', 'npm test', './gradlew assembleRelease', 'swift build', 'echo ios']) {
    assert.equal(appleStep(pipeline(run)), undefined, run);
  }
});

test('setting up a project off macOS leaves out the iOS workflows', () => {
  assert.equal(choicesFrom({ ios: true, android: true }, 'darwin').ios, true);
  assert.equal(choicesFrom({ ios: true, android: true }, 'linux').ios, false);
  assert.equal(choicesFrom({ ios: true, android: true }, 'linux').android, true);
});
