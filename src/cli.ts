#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { CONFIG_FILE, hasConfig, loadConfig, readConfig, WORKFLOWS_DIR } from './config.ts';
import { describeSchedule } from './schedule.ts';
import { createWorkflow, writeNewWorkflows } from './workflows.ts';
import { detectProject } from './detect.ts';
import { liveDoctorInput, runDoctor } from './doctor.ts';
import { generateSetup, secretsFor } from './generate.ts';
import { packageName, packageVersion, shipTag, waitForNpm } from './ship.ts';
import { statusLines } from './stores.ts';
import { statusWord } from './words.ts';
import { postCommitStatus } from './github.ts';
import { Runner, isDone } from './runner.ts';
import { Borrower, factsLine } from './borrow.ts';
import { Lender } from './lend.ts';
import { createSecretStore } from './secrets.ts';
import { launchAgent, serviceCommands, serviceFile, serviceKind, systemdUnit } from './service.ts';
import { startServer } from './server.ts';
import { Store } from './store.ts';
import type { RunRecord } from './store.ts';
import { UpdateChecker, currentVersion, installMethod, upgradeSafePath } from './updates.ts';
import { Watcher } from './watcher.ts';
import { machine } from './desktop.ts';

const HOME = resolve(process.env.KILN_HOME ?? join(homedir(), '.kiln'));
const TEMPLATES = fileURLToPath(new URL('../templates/', import.meta.url));
const DEFAULT_PORT = 4400;

interface Settings {
  token: string;
  port: number;
  /** How many finished runs per project keep their log and files. */
  keepRuns?: number;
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

function serviceInstalled(): boolean {
  const kind = serviceKind();
  if (!kind) return false;
  const file = serviceFile(kind, homedir());
  return existsSync(file) && readFileSync(file, 'utf8').trim() !== '';
}

function updateChecker() {
  return new UpdateChecker({
    current: currentVersion(),
    method: installMethod(fileURLToPath(import.meta.url)),
    serviceInstalled: serviceInstalled(),
    disabled: Boolean(process.env.KILN_NO_UPDATE_CHECK),
  });
}

async function version() {
  console.log(`Kiln ${currentVersion()}`);
  if (process.env.KILN_NO_UPDATE_CHECK) return;
  const status = await updateChecker().status();
  if (status.updateAvailable) {
    console.log(`Kiln ${status.latest} is out. To update, run:\n  ${status.command}`);
  } else if (status.latest) {
    console.log('This is the latest version.');
  }
}

function services() {
  const store = new Store(join(HOME, 'kiln.db'));
  // The default data folder keeps Kiln's original Keychain names; any other
  // (KILN_HOME) gets its own, so two copies of Kiln never share secrets.
  const namespace =
    HOME === resolve(join(homedir(), '.kiln')) ? '' : createHash('sha256').update(HOME).digest('hex').slice(0, 10);
  const secrets = createSecretStore(join(HOME, 'secrets.json'), namespace);
  const keepRuns = Number(settings().keepRuns);
  const runner = new Runner({
    store,
    home: HOME,
    secrets,
    keepRuns: Number.isInteger(keepRuns) && keepRuns > 0 ? keepRuns : undefined,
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
        description: run.message ?? (run.status === 'passed' ? `${statusWord(run.status, run.pipeline)} on Kiln` : run.status),
      });
    },
  });
  return { store, secrets, runner };
}

function lender(store: Store) {
  return new Lender({
    store,
    home: HOME,
    node: upgradeSafePath(process.execPath, existsSync),
    cli: upgradeSafePath(fileURLToPath(import.meta.url), existsSync),
  });
}

function projectHere(store: Store, args: string[]) {
  const path = resolve(flag(args, 'project') ?? process.cwd());
  const project = store.projectByPath(path);
  if (project) return project;
  if (!hasConfig(path)) {
    fail(`No ${CONFIG_FILE} or ${WORKFLOWS_DIR} in ${path}. Run "kiln init" first.`);
  }
  let name: string | undefined;
  try {
    name = readConfig(path).name;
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
    await startServer({ store, runner, watcher, secrets, token, port, lender: lender(store), borrower: new Borrower({ store, home: HOME }), updates: updateChecker() });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      fail(`Port ${port} is in use. Kiln may already be running: open http://127.0.0.1:${port}/?token=${token}`);
    }
    throw error;
  }
  // Only the Kiln that holds the port may touch the queue: a second copy
  // starting up must not mark the first one's running build as stopped.
  runner.recover();
  runner.follow();
  watcher.start();
  const url = `http://127.0.0.1:${port}/?token=${token}`;
  console.log(`Kiln is running at ${url}`);
  console.log('Keep this open while you want builds to run. Ctrl+C stops it.');
  if (!has(args, 'no-open')) {
    execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => undefined);
  }
}

async function init(args: string[]) {
  const path = resolve(flag(args, 'project') ?? process.cwd());
  const target = join(path, CONFIG_FILE);
  if (existsSync(target)) fail(`${CONFIG_FILE} already exists in ${path}.`);
  const project = await detectProject(path);
  if (!project.supported) {
    copyFileSync(join(TEMPLATES, 'basic', CONFIG_FILE), target);
    console.log(project.notSupportedReason);
    console.log(`Wrote a basic ${CONFIG_FILE} to edit by hand.`);
    return;
  }
  const setup = generateSetup(project, {
    checks: true,
    ios: Boolean(project.ios),
    android: Boolean(project.android),
    watch: flag(args, 'watch') ?? 'beta',
    flavor: flag(args, 'flavor'),
    release: !has(args, 'no-release'),
    releaseBranch: flag(args, 'release-branch') ?? 'main',
  });
  const label = { flutter: 'a Flutter app', ios: 'an iOS app', android: 'an Android app', node: 'an npm package' }[
    project.kind as 'flutter' | 'ios' | 'android' | 'node'
  ];
  console.log(`Found ${label}: ${project.name}`);
  if (project.ios?.bundleId) console.log(`  iOS bundle ID      ${project.ios.bundleId}`);
  if (project.android?.packageName) console.log(`  Android package    ${project.android.packageName}`);
  if (project.flavors.length) console.log(`  Flavours           ${project.flavors.join(', ')}`);
  writeFileSync(target, setup.kilnYml);
  console.log(`\nWrote ${CONFIG_FILE}.`);
  for (const file of writeNewWorkflows(path, setup.workflows)) {
    console.log(`Wrote ${file}. It prepares a store release when ${flag(args, 'release-branch') ?? 'main'} moves, and waits for you to press the last button in the store.`);
  }
  if (setup.fastfile) {
    mkdirSync(join(path, 'fastlane'), { recursive: true });
    writeFileSync(join(path, 'fastlane', 'Fastfile'), setup.fastfile);
    console.log('Wrote fastlane/Fastfile.');
  } else if (setup.missingLanes.length) {
    console.log(`Kept your fastlane/Fastfile. It needs these lanes: ${setup.missingLanes.join(', ')}`);
  }
  const needs = secretsFor(readConfig(path));
  if (needs.length) {
    console.log('\nNext, add the keys it needs (in Kiln under Secrets, or with kiln secret set NAME):');
    for (const need of needs) console.log(`  ${need.name.padEnd(26)} ${need.label}`);
  }
}

async function workflow(args: string[]) {
  const [action, ...rest] = args;
  const path = resolve(flag(rest, 'project') ?? process.cwd());
  if (action === 'list') {
    if (!hasConfig(path)) fail(`No ${CONFIG_FILE} or ${WORKFLOWS_DIR} in ${path}. Run "kiln init" first.`);
    let pipelines;
    try {
      pipelines = readConfig(path).pipelines;
    } catch (error) {
      fail((error as Error).message);
    }
    const width = Math.max(...pipelines.map((p) => p.id.length));
    for (const p of pipelines) {
      const when = [
        p.branches.length ? `when ${p.branches.join(', ')} moves` : '',
        p.schedule ? describeSchedule(p.schedule) : '',
      ].filter(Boolean);
      console.log(`${p.id.padEnd(width)}  ${when.length ? when.join('; ') : 'by hand'}  (${p.file})`);
    }
    return;
  }
  if (action !== 'new') fail('Use kiln workflow new or kiln workflow list.');
  const ask = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const prompt = async (question: string) => (ask ? (await ask.question(question)).trim() : '');
  try {
    let id = rest[0] && !rest[0].startsWith('--') ? rest[0] : await prompt('Name (like ios-release): ');
    let on = flag(rest, 'on') ?? (await prompt('Branches that start it (like main, or release/*): '));
    let from = flag(rest, 'from');
    if (from === undefined && ask && hasConfig(path)) {
      const ids = readConfig(path).pipelines.map((p) => p.id);
      from = (await prompt(`Copy the steps of (${ids.join(', ')}), or Return for blank: `)) || undefined;
    }
    id = id.trim();
    on = on.trim();
    if (!id) fail('Which name? For example: kiln workflow new ios-release --on main');
    const branches = on.split(/[\s,]+/).filter(Boolean);
    const file = createWorkflow(path, { id, branches, from, title: flag(rest, 'title') });
    console.log(`Wrote ${file}. It builds when ${branches.join(' or ')} moves.`);
    if (!from) console.log('Open it and replace the placeholder step with your build command.');
    else console.log('It has the same steps as ' + from + '. Change the run command if this one should do something else.');
  } catch (error) {
    fail((error as Error).message);
  } finally {
    ask?.close();
  }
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
  // Ctrl+C stops the build and records it as cancelled; a second one quits.
  process.once('SIGINT', () => {
    runner.cancel(record.id);
    process.once('SIGINT', () => process.exit(130));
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

async function doctor() {
  const { store } = services();
  console.log(`Checking this ${machine()}…\n`);
  const checks = await runDoctor(await liveDoctorInput(store, HOME));
  const mark = { ok: '✓', warn: '!', fail: '✗', skip: '–' };
  for (const check of checks) {
    console.log(`${mark[check.status]} ${check.title.padEnd(34)} ${check.detail}`);
    if (check.fix && check.status !== 'ok') {
      console.log(`    ${check.fix.text}`);
      if (check.fix.command) console.log(`    $ ${check.fix.command}`);
      if (check.fix.link) console.log(`    ${check.fix.link}`);
    }
  }
  const problems = checks.filter((c) => c.status === 'fail').length;
  console.log(problems ? `\n${problems} to fix before builds can run.` : `\nThis ${machine()} is ready to build.`);
  process.exitCode = problems ? 1 : 0;
}

function status() {
  const { store } = services();
  for (const project of store.projects()) {
    const last = store.runs({ projectId: project.id, limit: 1 })[0];
    for (const line of statusLines(project.name, last, store.latestInStores(project.id))) console.log(line);
  }
}

const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function lend(args: string[]) {
  const [action, name] = args;
  const { store } = services();
  const mac = lender(store);
  if (action === 'serve') {
    await mac.serve(name ?? '', args[2] === 'invite', process.stdin, process.stdout);
    process.exit(0);
  }
  try {
    if (action === 'invite') {
      const who = flag(args, 'name');
      if (!who) fail('Who is it for? For example: kiln lend invite --name Daniel');
      const { code, lend: person } = await mac.invite(who, { address: flag(args, 'address') });
      console.log(`Send this code to ${person.name}. It works once, until ${when(person.expiresAt)}:\n\n${code}\n`);
      console.log('Send it privately: anyone who has it can pair with this Mac.');
      console.log(`Only invite someone you trust. To take it back: kiln lend remove "${person.name}"`);
      return;
    }
    if (action === 'list') {
      const people = mac.list();
      if (!people.length) console.log('Nobody can use this Mac. To invite someone: kiln lend invite --name Daniel');
      for (const p of people) {
        const state = p.pairedAt ? `paired ${when(p.pairedAt)}` : `code not used yet, works until ${when(p.expiresAt)}`;
        console.log(`${p.name.padEnd(20)} ${state}`);
      }
      return;
    }
    if (action === 'remove') {
      const person = mac.list().find((p) => p.name.toLowerCase() === (name ?? '').toLowerCase());
      if (!person) fail('Nobody with that name. See: kiln lend list');
      mac.remove(person.id);
      console.log(`${person.name} can no longer use this Mac.`);
      return;
    }
  } catch (error) {
    fail((error as Error).message);
  }
  fail('Use: kiln lend invite --name NAME | kiln lend list | kiln lend remove NAME');
}

async function ask(question: string): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(question);
  prompt.close();
  return answer.trim();
}

async function borrow(args: string[]) {
  const [action, value] = args;
  const { store } = services();
  const borrower = new Borrower({ store, home: HOME });
  const find = () => {
    const mac = borrower.list().find((m) => m.name.toLowerCase() === (value ?? '').toLowerCase() || m.id === value);
    if (!mac) fail('No borrowed Mac with that name. See: kiln borrow list');
    return mac;
  };
  try {
    if (action === 'add') {
      const code = value && !value.startsWith('--') ? value : await ask('Paste the invite code: ');
      if (!code) fail('Paste the code you were sent: kiln borrow add CODE');
      const { facts } = await borrower.look(code);
      console.log(`This is ${facts.name}: ${factsLine(facts)}.`);
      console.log('Whoever controls a Mac could change the app it builds. Only borrow from someone you trust.');
      if (!has(args, 'yes')) {
        const answer = await ask('Is it theirs? [y/N] ');
        if (answer === undefined) fail('To connect without being asked, add --yes.');
        if (!/^y(es)?$/i.test(answer)) {
          console.log('Not connected. The code still works until it runs out.');
          return;
        }
      }
      const mac = await borrower.add(code);
      console.log(`Connected to ${mac.name}.`);
      console.log('Kiln can’t send builds to it yet. That comes in a later version.');
      return;
    }
    if (action === 'list') {
      const macs = borrower.list();
      if (!macs.length) console.log('No borrowed Macs. Ask someone you trust for a code, then: kiln borrow add CODE');
      for (const mac of macs) console.log(`${mac.name.padEnd(28)} ${mac.facts ? factsLine(mac.facts) : 'not checked yet'}`);
      return;
    }
    if (action === 'check') {
      const macs = value ? [find()] : borrower.list();
      if (!macs.length) fail('No borrowed Macs. Ask someone you trust for a code, then: kiln borrow add CODE');
      for (const mac of macs) {
        try {
          const now = await borrower.check(mac.id);
          console.log(`✓ ${now.name}: ${factsLine(now.facts!)}`);
        } catch (error) {
          console.log(`✗ ${(error as Error).message}`);
          process.exitCode = 1;
        }
      }
      return;
    }
    if (action === 'remove') {
      const mac = find();
      const { told } = await borrower.remove(mac.id);
      console.log(`You’re no longer using ${mac.name}.`);
      if (!told) console.log('It didn’t answer, so ask its owner to remove you there too.');
      return;
    }
  } catch (error) {
    fail((error as Error).message);
  }
  fail('Use: kiln borrow add CODE | kiln borrow list | kiln borrow check | kiln borrow remove NAME');
}

function systemdReady(): boolean {
  try {
    execFileSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Without lingering, systemd stops Kiln, and its build, when you log out. */
function keepRunningAfterLogout() {
  const user = process.env.USER ?? '';
  try {
    const linger = execFileSync('loginctl', ['show-user', user, '--property=Linger', '--value'], { encoding: 'utf8' }).trim();
    if (linger === 'yes') return;
    execFileSync('loginctl', ['enable-linger', user], { stdio: 'ignore' });
  } catch {
    console.log('To keep Kiln building while you’re logged out, run:');
    console.log(`  sudo loginctl enable-linger ${user}`);
  }
}

function service(args: string[]) {
  const kind = serviceKind();
  if (!kind) fail('Running in the background is set up for macOS and Linux only so far. Run: kiln start');
  if (kind === 'systemd' && !systemdReady()) {
    fail(
      'This computer doesn’t run systemd for your user, so Kiln can’t start at login. Run: kiln start\n' +
        'On Windows (WSL), turn systemd on: https://learn.microsoft.com/windows/wsl/systemd',
    );
  }
  const file = serviceFile(kind, homedir());
  const run = (commands: string[][]) => {
    for (const [command, ...rest] of commands) execFileSync(command, rest, { stdio: 'ignore' });
  };
  if (args[0] === 'uninstall') {
    if (serviceInstalled()) {
      try {
        run(serviceCommands(kind, 'uninstall', file, true));
      } catch {
        // Not running: nothing to stop.
      }
    }
    if (existsSync(file)) {
      if (kind === 'launchd') writeFileSync(file, '');
      else rmSync(file);
    }
    if (kind === 'systemd') run([['systemctl', '--user', 'daemon-reload']]);
    console.log('Kiln will no longer start at login.');
    return;
  }
  const restart = args[0] === 'restart';
  if (restart && !serviceInstalled()) fail('Kiln is not set to run in the background. Run: kiln service install');
  const paths = {
    node: upgradeSafePath(process.execPath, existsSync),
    cli: upgradeSafePath(fileURLToPath(import.meta.url), existsSync),
    home: HOME,
    path: process.env.PATH ?? '/usr/bin:/bin',
  };
  const existed = serviceInstalled();
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(HOME, 'logs'), { recursive: true });
  writeFileSync(file, kind === 'launchd' ? launchAgent(paths) : systemdUnit(paths));
  const commands = serviceCommands(kind, restart ? 'restart' : 'install', file, existed);
  if (kind === 'launchd' && commands[0][1] === 'unload') {
    try {
      run([commands.shift()!]);
    } catch {
      // Not loaded yet: nothing to stop.
    }
  }
  run(commands);
  const { token, port } = settings();
  if (restart) {
    console.log(`Kiln ${currentVersion()} is running in the background again.`);
    return;
  }
  if (kind === 'systemd') keepRunningAfterLogout();
  console.log('Kiln now starts when you log in and keeps running in the background.');
  console.log(`Open it at http://127.0.0.1:${port}/?token=${token}`);
}

async function ship(args: string[]) {
  const [what] = args;
  const cwd = process.cwd();
  const log = (line: string) => console.log(line);
  try {
    if (what === 'tag') {
      await shipTag({ cwd, version: flag(args, 'version'), log });
      return;
    }
    if (what === 'wait-npm') {
      const minutes = Number(flag(args, 'timeout') ?? 20);
      if (!Number.isFinite(minutes) || minutes <= 0) fail('--timeout is a number of minutes.');
      await waitForNpm({ name: packageName(cwd), version: flag(args, 'version') ?? packageVersion(cwd), timeoutMs: minutes * 60_000, log });
      return;
    }
  } catch (error) {
    fail((error as Error).message);
  }
  fail('Use kiln ship tag or kiln ship wait-npm.');
}

const HELP = `Kiln: build, test and ship apps from your own Mac.

  kiln                         Start Kiln and open it in your browser
  kiln init                    Look at this project and write its kiln.yml and Fastfile
        [--release-branch main]  the branch that prepares App Store and Play releases
        [--no-release]           beta workflows only
        [--watch BRANCH]         the branch whose changes build betas (default beta)
        [--flavor NAME]          which flavour to ship, for apps with flavours
  kiln add [path]              Add a project to Kiln
  kiln workflow new [NAME]     Add a workflow in .kiln/workflows that builds when its branches move
        [--on main,release/*]    the branches, or patterns, that start it
        [--from ios-beta]        copy the steps of an existing workflow
  kiln workflow list           Each workflow and what starts it
  kiln run PIPELINE            Run a pipeline now and print the log
        [--branch NAME]          a branch other than the current one
        [--here]                 build this folder as it is, uncommitted changes and all
  kiln secret set NAME         Save a secret (typed hidden, or piped: < file)
  kiln secret list | rm NAME   See or remove this project's secrets
  kiln ship tag                Tag this commit with its version and push the tag, if it's new
        [--version 1.2.0]        instead of the version in package.json
  kiln ship wait-npm           Wait until npm serves this package's version
        [--timeout 20]           minutes to wait
  kiln lend invite --name NAME Let someone you trust pair with this Mac, and print their code
        [--address HOST]         how they reach this Mac, if Kiln's guess is wrong
  kiln lend list | remove NAME See or remove the people who can use this Mac
  kiln borrow add CODE         Pair with the Mac a code came from
  kiln borrow list | check     See your borrowed Macs, or check they answer
  kiln borrow remove NAME      Stop using a borrowed Mac
  kiln status                  Each project's latest run
  kiln doctor                  Check this computer has what builds need
  kiln service install         Start Kiln at login, in the background
  kiln service restart         Restart the background Kiln, after an update
  kiln service uninstall       Stop starting it at login
  kiln version                 Which version you have, and whether a newer one is out
`;

const [command = 'start', ...rest] = process.argv.slice(2);
switch (command) {
  case 'start':
    await start(rest);
    break;
  case 'init':
    await init(rest);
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
  case 'workflow':
  case 'workflows':
    await workflow(rest);
    break;
  case 'run':
    await runHere(rest);
    break;
  case 'secret':
    await secret(rest);
    break;
  case 'ship':
    await ship(rest);
    break;
  case 'lend':
    await lend(rest);
    break;
  case 'borrow':
    await borrow(rest);
    break;
  case 'status':
    status();
    break;
  case 'doctor':
    await doctor();
    break;
  case 'service':
    service(rest);
    break;
  case 'version':
  case '--version':
  case '-v':
    await version();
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
