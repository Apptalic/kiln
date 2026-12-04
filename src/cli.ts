#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, loadConfig, parseConfig } from './config.ts';
import { postCommitStatus } from './github.ts';
import { Runner, isDone } from './runner.ts';
import { createSecretStore } from './secrets.ts';
import { startServer } from './server.ts';
import { Store } from './store.ts';
import type { RunRecord } from './store.ts';
import { Watcher } from './watcher.ts';

const HOME = resolve(process.env.KILN_HOME ?? join(homedir(), '.kiln'));
const TEMPLATES = fileURLToPath(new URL('../templates/', import.meta.url));
const DEFAULT_PORT = 4400;
const LAUNCH_AGENT = join(homedir(), 'Library', 'LaunchAgents', 'dev.kiln-ci.plist');

interface Settings {
  token: string;
  port: number;
}

function settings(): Settings {
  const file = join(HOME, 'settings.json');
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const created = { token: randomBytes(24).toString('hex'), port: DEFAULT_PORT };
  writeFileSync(file, JSON.stringify(created, null, 2), { mode: 0o600 });
  return created;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function has(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function services() {
  const store = new Store(join(HOME, 'kiln.db'));
  const secrets = createSecretStore(join(HOME, 'secrets.json'));
  const runner = new Runner({
    store,
    home: HOME,
    secrets,
    onFinish: async (run, project) => {
      const token = await secrets.get(project.id, 'GITHUB_TOKEN');
      if (!token || !run.commit) return;
      const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: project.path, encoding: 'utf8' }).trim();
      await postCommitStatus({
        remote,
        sha: run.commit,
        token,
        pipeline: run.pipeline,
        status: run.status,
        description: run.message ?? (run.status === 'passed' ? 'Passed on Kiln' : run.status),
      });
    },
  });
  return { store, secrets, runner };
}

function projectHere(store: Store, args: string[]) {
  const path = resolve(flag(args, 'project') ?? process.cwd());
  const project = store.projectByPath(path);
  if (project) return project;
  if (!existsSync(join(path, CONFIG_FILE))) {
    fail(`No ${CONFIG_FILE} in ${path}. Run "kiln init" first.`);
  }
  let name: string | undefined;
  try {
    name = parseConfig(readFileSync(join(path, CONFIG_FILE), 'utf8')).name;
  } catch {
    name = undefined;
  }
  return store.addProject(path, name);
}

function fail(message: string): never {
  console.error(`kiln: ${message}`);
  process.exit(1);
}

async function readSecretValue(name: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
  }
  process.stdout.write(`Value for ${name} (hidden): `);
  return new Promise((resolve) => {
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (key: string) => {
      if (key === '\r' || key === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdout.write('\n');
        resolve(value);
      } else if (key === '\u0003') {
        process.exit(130);
      } else if (key === '\u007f') {
        value = value.slice(0, -1);
      } else {
        value += key;
      }
    });
  });
}

async function start(args: string[]) {
  const { token, port: savedPort } = settings();
  const port = Number(flag(args, 'port') ?? savedPort);
  const { store, secrets, runner } = services();
  const watcher = new Watcher({ store, runner });
  try {
    await startServer({ store, runner, watcher, secrets, token, port });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      fail(`Port ${port} is in use. Kiln may already be running: open http://127.0.0.1:${port}/?token=${token}`);
    }
    throw error;
  }
  // Only the Kiln that holds the port may touch the queue: a second copy
  // starting up must not mark the first one's running build as stopped.
  runner.recover();
  watcher.start();
  const url = `http://127.0.0.1:${port}/?token=${token}`;
  console.log(`Kiln is running at ${url}`);
  console.log('Keep this open while you want builds to run. Ctrl+C stops it.');
  if (!has(args, 'no-open')) {
    execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => undefined);
  }
}

function init(args: string[]) {
  const path = resolve(flag(args, 'project') ?? process.cwd());
  const target = join(path, CONFIG_FILE);
  if (existsSync(target)) fail(`${CONFIG_FILE} already exists in ${path}.`);
  const flutter = has(args, 'flutter') || existsSync(join(path, 'pubspec.yaml'));
  const kind = flutter ? 'flutter' : 'basic';
  copyFileSync(join(TEMPLATES, kind, CONFIG_FILE), target);
  console.log(`Wrote ${CONFIG_FILE} (${kind}).`);
  if (flutter) {
    const fastfile = join(path, 'fastlane', 'Fastfile');
    if (existsSync(fastfile)) {
      console.log('Kept your fastlane/Fastfile. Check the lane names in kiln.yml match it.');
    } else {
      mkdirSync(join(path, 'fastlane'), { recursive: true });
      copyFileSync(join(TEMPLATES, 'flutter', 'Fastfile'), fastfile);
      console.log('Wrote fastlane/Fastfile. Fill in the app ids at the top.');
    }
  }
  console.log('Next: kiln add, then kiln secret set for each secret listed in kiln.yml.');
}

async function runHere(args: string[]) {
  const pipeline = args[0];
  if (!pipeline || pipeline.startsWith('--')) fail('Which pipeline? For example: kiln run ios-beta');
  const { store, runner } = services();
  const project = projectHere(store, args);
  let record: RunRecord;
  try {
    record = runner.enqueue({
      projectId: project.id,
      pipeline,
      branch: flag(args, 'branch'),
      here: has(args, 'here'),
      trigger: 'cli',
    });
  } catch (error) {
    fail((error as Error).message);
  }
  runner.on('log', (event) => {
    if (event.runId === record.id) process.stdout.write(event.text);
  });
  const done = await new Promise<RunRecord>((resolve) => {
    runner.on('run', (run: RunRecord) => {
      if (run.id === record.id && isDone(run.status)) resolve(run);
    });
  });
  process.exitCode = done.status === 'passed' ? 0 : 1;
}

async function secret(args: string[]) {
  const [action, name] = args;
  const { store, secrets } = services();
  const project = projectHere(store, args);
  if (action === 'list') {
    const config = await loadConfig(project.path).catch(() => undefined);
    const required = new Set(config?.pipelines.flatMap((p) => p.secrets) ?? []);
    const saved = new Set(store.secretNames(project.id).map((s) => s.name));
    for (const entry of [...new Set([...required, ...saved])].sort()) {
      console.log(`${saved.has(entry) ? '✓' : '✗'} ${entry}${required.has(entry) ? '' : ' (not used)'}`);
    }
    console.log(`Stored in: ${secrets.kind}`);
    return;
  }
  if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) fail('Use an UPPER_CASE name, like ASC_KEY_ID.');
  if (action === 'set') {
    const value = await readSecretValue(name);
    if (!value) fail('The value was empty, so nothing was saved.');
    await secrets.set(project.id, name, value);
    store.rememberSecret(project.id, name);
    console.log(`Saved ${name} for ${project.name} (${secrets.kind}).`);
    return;
  }
  if (action === 'rm') {
    await secrets.remove(project.id, name);
    store.forgetSecret(project.id, name);
    console.log(`Removed ${name}.`);
    return;
  }
  fail('Use: kiln secret set NAME | kiln secret rm NAME | kiln secret list');
}

function status() {
  const { store } = services();
  for (const project of store.projects()) {
    const last = store.runs({ projectId: project.id, limit: 1 })[0];
    console.log(
      `${project.name.padEnd(20)} ${last ? `#${last.id} ${last.pipeline} ${last.status}` : 'no runs yet'}`,
    );
  }
}

function service(args: string[]) {
  if (process.platform !== 'darwin') fail('Running at login is set up for macOS only so far.');
  if (args[0] === 'uninstall') {
    execFile('launchctl', ['unload', LAUNCH_AGENT], () => undefined);
    if (existsSync(LAUNCH_AGENT)) writeFileSync(LAUNCH_AGENT, '');
    console.log('Kiln will no longer start at login.');
    return;
  }
  const cli = fileURLToPath(import.meta.url);
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  mkdirSync(join(HOME, 'logs'), { recursive: true });
  writeFileSync(
    LAUNCH_AGENT,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.kiln-ci</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${cli}</string>
    <string>start</string>
    <string>--no-open</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${process.env.PATH}</string>
    <key>KILN_HOME</key><string>${HOME}</string>
    <key>LANG</key><string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(HOME, 'logs', 'kiln.out.log')}</string>
  <key>StandardErrorPath</key><string>${join(HOME, 'logs', 'kiln.err.log')}</string>
</dict>
</plist>
`,
  );
  execFile('launchctl', ['load', '-w', LAUNCH_AGENT], () => undefined);
  const { token, port } = settings();
  console.log('Kiln now starts when you log in and keeps running in the background.');
  console.log(`Open it at http://127.0.0.1:${port}/?token=${token}`);
}

const HELP = `Kiln: build, test and ship apps from your own Mac.

  kiln                         Start Kiln and open it in your browser
  kiln init [--flutter]        Add a kiln.yml (and a Fastfile for Flutter) to this project
  kiln add [path]              Add a project to Kiln
  kiln run PIPELINE            Run a pipeline now and print the log
        [--branch NAME]          a branch other than the current one
        [--here]                 build this folder as it is, uncommitted changes and all
  kiln secret set NAME         Save a secret (typed hidden, or piped: < file)
  kiln secret list | rm NAME   See or remove this project's secrets
  kiln status                  Each project's latest run
  kiln service install         Start Kiln at login, in the background
  kiln service uninstall       Stop starting it at login
`;

const [command = 'start', ...rest] = process.argv.slice(2);
switch (command) {
  case 'start':
    await start(rest);
    break;
  case 'init':
    init(rest);
    break;
  case 'add': {
    const { store } = services();
    const path = resolve(rest[0] ?? process.cwd());
    if (!existsSync(join(path, '.git'))) fail(`${path} is not a git repository.`);
    const fromConfig = await loadConfig(path).then((c) => c.name).catch(() => undefined);
    const project = store.addProject(path, flag(rest, 'name') ?? fromConfig);
    console.log(`Added ${project.name} (${project.path}).`);
    break;
  }
  case 'run':
    await runHere(rest);
    break;
  case 'secret':
    await secret(rest);
    break;
  case 'status':
    status();
    break;
  case 'service':
    service(rest);
    break;
  case 'help':
  case '--help':
  case '-h':
    console.log(HELP);
    break;
  default:
    console.log(HELP);
    process.exitCode = 64;
}
