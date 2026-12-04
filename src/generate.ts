import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import type { KilnConfig } from './config.ts';
import type { DetectedProject } from './detect.ts';

export interface SetupChoices {
  checks: boolean;
  ios: boolean;
  android: boolean;
  /** Branch whose every change builds the beta pipelines. */
  watch?: string;
  flavor?: string;
}

export interface SecretNeed {
  name: string;
  label: string;
  help: string;
  link?: string;
  /** A file that can be dropped in to fill this secret. */
  file?: 'p8' | 'json' | 'keystore';
  /** Hide what's typed. */
  hidden?: boolean;
}

export interface GeneratedSetup {
  kilnYml: string;
  /** Undefined when the project already has a Fastfile, which is kept. */
  fastfile?: string;
  /** Lanes an existing Fastfile needs for the pipelines chosen. */
  missingLanes: string[];
}

const TEMPLATES = fileURLToPath(new URL('../templates/fastlane/', import.meta.url));
const ASC_PAGE = 'https://appstoreconnect.apple.com/access/integrations/api';
const PLAY_USERS = 'https://play.google.com/console/developers/users-and-permissions';

const CATALOGUE: Record<string, Omit<SecretNeed, 'name'>> = {
  ASC_KEY_P8: {
    label: 'App Store Connect API key (.p8)',
    help:
      'In App Store Connect → Users and Access → Integrations → App Store Connect API, create a key with Admin access and download it. ' +
      'Admin is needed so Xcode can make the distribution certificate and profiles for you. Drop the .p8 here; its Key ID is read from the file name.',
    link: ASC_PAGE,
    file: 'p8',
  },
  ASC_KEY_ID: {
    label: 'App Store Connect key ID',
    help: 'The 10 characters in the key file name, AuthKey_XXXXXXXXXX.p8. Filled in for you when you drop the .p8.',
    link: ASC_PAGE,
  },
  ASC_ISSUER_ID: {
    label: 'App Store Connect issuer ID',
    help: 'Shown at the top of App Store Connect → Users and Access → Integrations → App Store Connect API. It looks like 69a6de8f-1234-…',
    link: ASC_PAGE,
  },
  PLAY_JSON_KEY: {
    label: 'Google Play service account key (.json)',
    help:
      'A JSON key for a Google Cloud service account. In Play Console → Users and permissions, invite the account’s email and give it ' +
      '“Release apps to testing tracks” for this app.',
    link: PLAY_USERS,
    file: 'json',
  },
  ANDROID_KEYSTORE_B64: {
    label: 'Android upload key (.jks or .keystore)',
    help:
      'The key you sign uploads with: the one Play has on record under Test and release → App integrity → Upload key certificate. ' +
      'Kiln shows its fingerprint so you can compare.',
    file: 'keystore',
  },
  ANDROID_KEYSTORE_PASSWORD: {
    label: 'Upload key store password',
    help: 'The password you chose when you made the upload key store.',
    hidden: true,
  },
  ANDROID_KEY_ALIAS: {
    label: 'Upload key alias',
    help: 'The name of the key inside the key store. Kiln lists the aliases once you add the key store and its password.',
  },
  ANDROID_KEY_PASSWORD: {
    label: 'Upload key password',
    help: 'Often the same as the key store password.',
    hidden: true,
  },
  GITHUB_TOKEN: {
    label: 'GitHub token (optional)',
    help: 'A token with “commit statuses” access puts a ✓ or ✗ on your GitHub commits for each build.',
    link: 'https://github.com/settings/personal-access-tokens/new',
    hidden: true,
  },
};

const IOS_SECRETS = ['ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8'];
const ANDROID_SECRETS = [
  'PLAY_JSON_KEY',
  'ANDROID_KEYSTORE_B64',
  'ANDROID_KEYSTORE_PASSWORD',
  'ANDROID_KEY_ALIAS',
  'ANDROID_KEY_PASSWORD',
];
const UTF8 = { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };

export function describeSecret(name: string): SecretNeed {
  return { name, ...(CATALOGUE[name] ?? { label: name, help: 'A secret this project’s kiln.yml asks for.' }) };
}

/** Everything the project's pipelines need, in the order they need it. */
export function secretsFor(config: KilnConfig): SecretNeed[] {
  const names = [...new Set(config.pipelines.flatMap((p) => p.secrets))];
  return names.map(describeSecret);
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '');
}

function chosenFlavor(project: DetectedProject, choices: SetupChoices): string | undefined {
  if (choices.flavor && project.flavors.includes(choices.flavor)) return choices.flavor;
  if (project.flavors.includes('prod')) return 'prod';
  return project.flavors[0];
}

export function generateSetup(project: DetectedProject, choices: SetupChoices): GeneratedSetup {
  const flavor = chosenFlavor(project, choices);
  const ios = choices.ios && !!project.ios;
  const android = choices.android && !!project.android;
  const pipelines: Record<string, unknown> = {};
  const beta = (title: string, secrets: string[], steps: { name: string; run: string }[], artifacts: string[], timeout: number) => ({
    title,
    ...(choices.watch ? { watch: choices.watch } : {}),
    timeout,
    env: UTF8,
    secrets,
    steps,
    artifacts,
  });

  if (project.kind === 'flutter') {
    const flutterSteps = [
      { name: 'Get packages', run: 'flutter pub get' },
      { name: 'Analyze', run: 'flutter analyze' },
      { name: 'Test', run: 'flutter test' },
    ];
    if (choices.checks) pipelines.checks = { title: 'Checks', timeout: 30, steps: flutterSteps };
    if (ios) {
      pipelines['ios-beta'] = beta(
        'iOS beta (TestFlight)',
        IOS_SECRETS,
        [...flutterSteps, { name: 'Build and send to TestFlight', run: 'fastlane ios beta' }],
        ['build/ios/ipa/*.ipa'],
        90,
      );
    }
    if (android) {
      pipelines['android-beta'] = beta(
        'Android beta (Play internal testing)',
        ANDROID_SECRETS,
        [...flutterSteps, { name: 'Build and send to Play', run: 'fastlane android beta' }],
        ['build/app/outputs/bundle/**/*.aab'],
        60,
      );
    }
  } else if (project.kind === 'ios') {
    if (choices.checks) pipelines.checks = { title: 'Tests', timeout: 45, env: UTF8, steps: [{ name: 'Test', run: 'fastlane ios test' }] };
    if (ios) {
      pipelines['ios-beta'] = beta(
        'iOS beta (TestFlight)',
        IOS_SECRETS,
        [{ name: 'Build and send to TestFlight', run: 'fastlane ios beta' }],
        ['build/ios/ipa/*.ipa'],
        90,
      );
    }
  } else if (project.kind === 'android') {
    const module = project.android?.module ?? 'app';
    if (choices.checks) {
      pipelines.checks = { title: 'Tests', timeout: 45, steps: [{ name: 'Test', run: `./gradlew ${module}:test` }] };
    }
    if (android) {
      pipelines['android-beta'] = beta(
        'Android beta (Play internal testing)',
        ANDROID_SECRETS,
        [{ name: 'Build and send to Play', run: 'fastlane android beta' }],
        [`${module}/build/outputs/bundle/**/*.aab`],
        60,
      );
    }
  }

  if (Object.keys(pipelines).length === 0) {
    throw new Error('Choose at least one thing to build.');
  }

  const header =
    `# Kiln pipelines for ${project.name}, written by Kiln. Edit freely.\n` +
    '# Secrets live in your Keychain; add them under Secrets in Kiln.\n' +
    '# Docs: https://github.com/Apptalic/kiln\n';
  const kilnYml = `${header}${stringify({ name: project.name, pipelines }, { lineWidth: 0, aliasDuplicateObjects: false })}`;

  const neededLanes = [
    ...(ios ? ['ios beta'] : []),
    ...(android ? ['android beta'] : []),
    ...(project.kind === 'ios' && choices.checks ? ['ios test'] : []),
  ];
  if (project.fastlane.exists) {
    return { kilnYml, missingLanes: neededLanes.filter((lane) => !project.fastlane.lanes.includes(lane)) };
  }
  if (!ios && !android && !(project.kind === 'ios' && choices.checks)) {
    return { kilnYml, missingLanes: [] };
  }

  const iosValues = {
    IOS_BUNDLE_ID: project.ios?.bundleId ?? '',
    IOS_SCHEME:
      project.kind === 'flutter'
        ? flavor && project.ios?.schemes.includes(flavor)
          ? flavor
          : 'Runner'
        : project.ios?.schemes[0] ?? '',
    IOS_CONFIGURATION:
      flavor && project.ios?.configurations.includes(`Release-${flavor}`) ? `Release-${flavor}` : 'Release',
    IOS_TEAM_ID: project.ios?.teamId ?? '',
    IOS_PROJECT: project.ios?.project ?? '',
    IOS_WORKSPACE: project.ios?.workspace ?? '',
  };
  let fastfile: string;
  if (project.kind === 'flutter') {
    fastfile = fill(readFileSync(`${TEMPLATES}flutter.rb`, 'utf8'), {
      ...iosValues,
      ANDROID_PACKAGE: project.android?.packageName ?? '',
      FLUTTER_ARGS: flavor ? `['--flavor', '${flavor}']` : '[]',
    });
  } else if (project.kind === 'ios') {
    fastfile = fill(readFileSync(`${TEMPLATES}ios.rb`, 'utf8'), iosValues);
  } else {
    fastfile = fill(readFileSync(`${TEMPLATES}android.rb`, 'utf8'), {
      ANDROID_PACKAGE: project.android?.packageName ?? '',
      ANDROID_MODULE: project.android?.module ?? 'app',
      ANDROID_FLAVOR: flavor ?? '',
    });
  }
  return { kilnYml, fastfile, missingLanes: [] };
}
