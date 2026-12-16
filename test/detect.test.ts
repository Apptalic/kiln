import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { detectProject } from '../src/detect.ts';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kiln-detect-'));
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}

const PBXPROJ = `
/* Begin XCBuildConfiguration section */
		A1 /* Release-prod */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				DEVELOPMENT_TEAM = ZZTEAM1234;
				PRODUCT_BUNDLE_IDENTIFIER = com.example.lumen;
			};
			name = "Release-prod";
		};
		A2 /* Release-dev */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				DEVELOPMENT_TEAM = ZZTEAM1234;
				PRODUCT_BUNDLE_IDENTIFIER = com.example.lumen.dev;
			};
			name = "Release-dev";
		};
		A3 /* Release-prod */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = com.example.lumen.RunnerTests;
			};
			name = "Release-prod";
		};
		A4 /* Release-prod */ = {
			isa = XCBuildConfiguration;
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = com.example.lumen.widgets;
			};
			name = "Release-prod";
		};
/* End XCBuildConfiguration section */
`;

const GRADLE_KTS = `
android {
    namespace = "com.example.lumen"
    defaultConfig {
        applicationId = "com.example.lumen"
    }
    productFlavors {
        create("dev") {
            dimension = "environment"
            applicationIdSuffix = ".dev"
        }
        create("prod") {
            dimension = "environment"
        }
    }
}
`;

test('a Flutter app with flavours, IDs and an existing Fastfile', async () => {
  const root = project({
    'pubspec.yaml': 'name: lumen\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'ios/Runner.xcworkspace/contents.xcworkspacedata': '<Workspace/>',
    'ios/Runner.xcodeproj/project.pbxproj': PBXPROJ,
    'ios/Runner.xcodeproj/xcshareddata/xcschemes/prod.xcscheme': '<Scheme/>',
    'ios/Runner.xcodeproj/xcshareddata/xcschemes/dev.xcscheme': '<Scheme/>',
    'android/app/build.gradle.kts': GRADLE_KTS,
    'fastlane/Fastfile': 'platform :ios do\n  lane :beta do\n  end\nend\nlane :checks do\nend\n',
  });
  const found = await detectProject(root);
  assert.equal(found.kind, 'flutter');
  assert.equal(found.name, 'lumen');
  assert.equal(found.ios?.bundleId, 'com.example.lumen');
  assert.equal(found.ios?.teamId, 'ZZTEAM1234');
  assert.equal(found.ios?.workspace, 'ios/Runner.xcworkspace');
  assert.deepEqual(found.ios?.schemes, ['dev', 'prod']);
  assert.ok(found.ios?.configurations.includes('Release-prod'));
  assert.equal(found.android?.packageName, 'com.example.lumen');
  assert.deepEqual(found.android?.flavors, ['dev', 'prod']);
  assert.deepEqual(found.flavors, ['dev', 'prod']);
  assert.equal(found.fastlane.exists, true);
  assert.deepEqual(found.fastlane.lanes, ['checks', 'ios beta']);
  assert.equal(found.supported, true);
});

test('a Flutter app with no flavours', async () => {
  const root = project({
    'pubspec.yaml': 'name: notes\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'android/app/build.gradle': 'android {\n  defaultConfig {\n    applicationId "com.example.notes"\n  }\n}\n',
  });
  const found = await detectProject(root);
  assert.equal(found.kind, 'flutter');
  assert.equal(found.android?.packageName, 'com.example.notes');
  assert.deepEqual(found.flavors, []);
  assert.equal(found.ios, undefined);
});

test('a native iOS app', async () => {
  const root = project({
    'Lumen.xcodeproj/project.pbxproj': PBXPROJ.replaceAll('Release-prod', 'Release').replaceAll('Release-dev', 'Debug'),
    'Lumen.xcodeproj/xcshareddata/xcschemes/Lumen.xcscheme': '<Scheme/>',
  });
  const found = await detectProject(root);
  assert.equal(found.kind, 'ios');
  assert.equal(found.ios?.project, 'Lumen.xcodeproj');
  assert.equal(found.ios?.workspace, undefined);
  assert.deepEqual(found.ios?.schemes, ['Lumen']);
  assert.equal(found.supported, true);
});

test('a native Android app', async () => {
  const root = project({
    'settings.gradle.kts': 'include(":app")',
    'app/build.gradle.kts': GRADLE_KTS,
  });
  const found = await detectProject(root);
  assert.equal(found.kind, 'android');
  assert.equal(found.android?.packageName, 'com.example.lumen');
  assert.equal(found.android?.module, 'app');
  assert.equal(found.supported, true);
});

test('Expo, React Native and web apps are recognised but not set up yet', async () => {
  const expo = await detectProject(
    project({ 'package.json': JSON.stringify({ name: 'lumen', dependencies: { expo: '^52.0.0', 'react-native': '0.76.0' } }) }),
  );
  assert.equal(expo.kind, 'expo');
  assert.equal(expo.supported, false);
  assert.match(expo.notSupportedReason ?? '', /issues\/10/);

  const native = await detectProject(
    project({ 'package.json': JSON.stringify({ name: 'lumen', dependencies: { 'react-native': '0.76.0' } }) }),
  );
  assert.equal(native.kind, 'react-native');

  const web = await detectProject(
    project({ 'package.json': JSON.stringify({ name: 'site', dependencies: { next: '15.0.0' } }) }),
  );
  assert.equal(web.kind, 'web');
  assert.match(web.notSupportedReason ?? '', /issues\/14/);
});

test('a folder with nothing recognisable', async () => {
  const found = await detectProject(project({ 'README.md': '# hi' }));
  assert.equal(found.kind, 'unknown');
  assert.equal(found.supported, false);
});

const RELEASE_ON_TAG = "name: Release\non:\n  push:\n    tags: ['v*']\njobs:\n  release:\n    steps:\n      - run: npm publish --access public\n";

test('an npm package is recognised, with the checks its scripts offer', async () => {
  const found = await detectProject(
    project({
      'package.json': JSON.stringify({
        name: 'kiln-ci',
        version: '0.13.0',
        bin: { kiln: 'dist/cli.js' },
        scripts: { start: 'node src/cli.ts', test: 'node --test', build: 'tsc', typecheck: 'tsc --noEmit' },
      }),
      'package-lock.json': '{}',
      '.github/workflows/release.yml': RELEASE_ON_TAG,
    }),
  );
  assert.equal(found.kind, 'node');
  assert.equal(found.supported, true);
  assert.equal(found.name, 'kiln-ci');
  assert.deepEqual(found.node, {
    packageName: 'kiln-ci',
    version: '0.13.0',
    packageManager: 'npm',
    checks: ['typecheck', 'build', 'test'],
    publishesOnTag: true,
  });
});

test('an npm package that GitHub Actions doesn’t publish, with pnpm and no real tests', async () => {
  const found = await detectProject(
    project({
      'package.json': JSON.stringify({ name: 'tiny', version: '1.0.0', scripts: { test: 'echo "Error: no test specified" && exit 1', lint: 'eslint .' } }),
      'pnpm-lock.yaml': '',
    }),
  );
  assert.equal(found.kind, 'node');
  assert.deepEqual(found.node, { packageName: 'tiny', version: '1.0.0', packageManager: 'pnpm', checks: ['lint'], publishesOnTag: false });
});

test('a private package is a web app, which isn’t set up yet', async () => {
  const found = await detectProject(project({ 'package.json': JSON.stringify({ name: 'site', private: true, scripts: { build: 'vite build' } }) }));
  assert.equal(found.kind, 'web');
  assert.equal(found.supported, false);
});
