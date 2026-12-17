import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMasker, stripColours } from '../src/mask.ts';
import { Runner } from '../src/runner.ts';
import { Store } from '../src/store.ts';
import type { RunRecord } from '../src/store.ts';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeRepo(kilnYml: string, files: Record<string, string> = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'kiln-repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'kiln.yml'), kilnYml);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(repo, name, '..'), { recursive: true });
    writeFileSync(join(repo, name), body);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  return repo;
}

function setup(secrets: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({
    store,
    home,
    secrets: { get: async (_project, name) => secrets[name] },
    keepAwake: false,
    notify: false,
  });
  return { home, store, runner };
}

async function finished(runner: Runner, id: number): Promise<RunRecord> {
  return new Promise((resolve) => {
    const check = (run: RunRecord) => {
      if (run.id === id && ['passed', 'failed', 'cancelled'].includes(run.status)) {
        runner.off('run', check);
        resolve(run);
      }
    };
    runner.on('run', check);
  });
}

test('hides secrets behind their names, including lines of multi-line ones', () => {
  const mask = createMasker({ API_TOKEN: 's3cr3t-value', SIGNING_KEY: 'line-one-of-key\nline-two-of-key', SHORT: 'ab' });
  assert.equal(mask('token=s3cr3t-value done'), 'token=[API_TOKEN] done');
  assert.equal(mask('line-two-of-key'), '[SIGNING_KEY]');
  assert.equal(mask('ab stays, too short to hide'), 'ab stays, too short to hide');
});

test('terminal colour codes are taken out of log lines', () => {
  assert.equal(stripColours('\u001b[31mfastlane finished with errors\u001b[0m'), 'fastlane finished with errors');
  assert.equal(stripColours('[11:40:06]: \u001b[35mshelf 1.4.2\u001b[0m'), '[11:40:06]: shelf 1.4.2');
  assert.equal(stripColours('plain [brackets] stay'), 'plain [brackets] stay');
});

test('runs each step in a clean clone, keeps artifacts, and hides secrets', async () => {
  const repo = makeRepo(
    `pipelines:
  build:
    secrets: [API_TOKEN]
    env:
      GREETING: hello
    steps:
      - name: Say hello
        run: echo "$GREETING from $(git rev-parse --short HEAD)"
      - name: Use the secret
        run: echo "token is $API_TOKEN"
      - name: Make the app
        run: mkdir -p out && echo app > out/app.txt
    artifacts:
      - out/*.txt
`,
  );
  writeFileSync(join(repo, 'uncommitted.txt'), 'not in the clone');
  const { store, runner } = setup({ API_TOKEN: 'super-secret-123' });
  const project = store.addProject(repo, 'Demo');

  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const run = await finished(runner, queued.id);

  assert.equal(run.status, 'passed');
  assert.equal(run.branch, 'main');
  assert.match(run.commit ?? '', /^[0-9a-f]{40}$/);
  const log = readFileSync(runner.logPath(run.id), 'utf8');
  assert.match(log, /hello from [0-9a-f]{7}/);
  assert.match(log, /token is \[API_TOKEN\]/);
  assert.doesNotMatch(log, /super-secret-123/);
  assert.deepEqual(run.artifacts, ['app.txt']);
  assert.ok(existsSync(join(runner.artifactsDir(run.id), 'app.txt')));
  assert.ok(!existsSync(join(runner.workspaceDir(project.id), 'uncommitted.txt')));
});

test('a failing step stops the run and is named', async () => {
  const repo = makeRepo(`pipelines:
  build:
    steps:
      - name: Fine
        run: "true"
      - name: Broken
        run: exit 3
      - name: Never
        run: echo should-not-run
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.failedStep, 'Broken');
  assert.doesNotMatch(readFileSync(runner.logPath(run.id), 'utf8'), /should-not-run/);
});

test('files a run made are kept when a later step fails, but older ones are not (#5)', async () => {
  const repo = makeRepo(`pipelines:
  build:
    steps:
      - name: Make the app
        run: mkdir -p out && echo app > out/app.ipa
      - name: Upload
        run: exit 1
    artifacts:
      - out/*.ipa
      - old/*.ipa
`);
  mkdirSync(join(repo, 'old'));
  writeFileSync(join(repo, 'old', 'stale.ipa'), 'from an earlier build');
  utimesSync(join(repo, 'old', 'stale.ipa'), new Date('2020-01-01'), new Date('2020-01-01'));
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual', here: true });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.failedStep, 'Upload');
  assert.deepEqual(run.artifacts, ['app.ipa']);
  assert.ok(existsSync(join(runner.artifactsDir(run.id), 'app.ipa')));
  assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /Kept app\.ipa/);
});

test('a missing secret fails before anything runs, with the fix', async () => {
  const repo = makeRepo(`pipelines:
  build:
    secrets: [ASC_KEY_ID]
    steps:
      - run: echo ran
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'failed');
  assert.match(run.message ?? '', /ASC_KEY_ID/);
  assert.doesNotMatch(readFileSync(runner.logPath(run.id), 'utf8'), /^ran$/m);
});

test('runs queue one at a time, and a running build can be cancelled', async () => {
  const repo = makeRepo(`pipelines:
  slow:
    steps:
      - run: sleep 30
  quick:
    steps:
      - run: echo quick
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const slow = runner.enqueue({ projectId: project.id, pipeline: 'slow', trigger: 'manual' });
  const quick = runner.enqueue({ projectId: project.id, pipeline: 'quick', trigger: 'manual' });
  assert.equal(store.run(quick.id)?.status, 'queued');

  const slowDone = finished(runner, slow.id);
  const quickDone = finished(runner, quick.id);
  await new Promise((resolve) => setTimeout(resolve, 800));
  runner.cancel(slow.id);
  assert.equal((await slowDone).status, 'cancelled');
  assert.equal((await quickDone).status, 'passed');
});

test('an unknown pipeline is refused straight away', () => {
  const repo = makeRepo(`pipelines:
  build:
    steps:
      - run: "true"
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  assert.throws(
    () => runner.enqueue({ projectId: project.id, pipeline: 'nope', trigger: 'manual' }),
    /no pipeline "nope"/i,
  );
});

test('a kiln.yml not pushed yet is taken from the project folder, and the log says so', async () => {
  const repo = makeRepo('pipelines:\n  other:\n    steps:\n      - run: "true"\n');
  execFileSync('git', ['rm', '-q', 'kiln.yml'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'no config yet'], { cwd: repo });
  writeFileSync(join(repo, 'kiln.yml'), 'pipelines:\n  build:\n    steps:\n      - run: test -f fastlane/Fastfile && echo has-fastfile\n');
  mkdirSync(join(repo, 'fastlane'));
  writeFileSync(join(repo, 'fastlane', 'Fastfile'), '# lanes');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'passed');
  const log = readFileSync(runner.logPath(run.id), 'utf8');
  assert.match(log, /pushed yet/);
  assert.match(log, /has-fastfile/);
});

test('a run is only reported finished once its whole log is written', async () => {
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: echo last-words\n');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const logAtFinish = new Promise<string>((resolve) => {
    runner.on('run', (run: RunRecord) => {
      if (run.status === 'passed') resolve(readFileSync(runner.logPath(run.id), 'utf8'));
    });
  });
  runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const log = await logAtFinish;
  assert.match(log, /last-words/);
  assert.match(log, /✓ Succeeded/);
});

test('a check that works ends its log with Passed, not Succeeded', async () => {
  const repo = makeRepo('pipelines:\n  checks:\n    steps:\n      - run: "true"\n');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const run = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'checks', trigger: 'manual' }).id);
  assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /✓ Passed\n/);
});

test('a workflow file not merged yet is taken from the project folder, and builds the branch it names', async () => {
  const repo = makeRepo('name: Demo\n', {
    '.kiln/workflows/ios-beta.yml': 'on:\n  push: main\nsteps:\n  - run: echo beta-on-$KILN_BRANCH\n',
  });
  mkdirSync(join(repo, '.kiln', 'workflows'), { recursive: true });
  writeFileSync(join(repo, '.kiln', 'workflows', 'ios-release.yml'), 'on:\n  push: main\nsteps:\n  - run: echo release-on-$KILN_BRANCH\n');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'ios-release', trigger: 'watch', branch: 'main' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'passed');
  const log = readFileSync(runner.logPath(run.id), 'utf8');
  assert.match(log, /\.kiln\/workflows\/ios-release\.yml isn’t pushed yet/);
  assert.match(log, /release-on-main/);
});

test('a run waiting on one branch does not hold back the same workflow on another', () => {
  const repo = makeRepo('pipelines:\n  ship:\n    watch: [beta, main]\n    steps:\n      - run: sleep 5\n');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const first = runner.enqueue({ projectId: project.id, pipeline: 'ship', trigger: 'watch', branch: 'beta' });
  const second = runner.enqueue({ projectId: project.id, pipeline: 'ship', trigger: 'watch', branch: 'main' });
  assert.ok(runner.hasQueued(project.id, 'ship', 'main'));
  assert.ok(!runner.hasQueued(project.id, 'ship', 'release/1.0'));
  assert.ok(runner.hasQueued(project.id, 'ship'));
  runner.cancel(second.id);
  runner.cancel(first.id);
});

function livePid(): { pid: number; stop: () => void } {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  return { pid: child.pid!, stop: () => child.kill() };
}

async function deadPid(): Promise<number> {
  const child = spawn('true', { stdio: 'ignore' });
  await new Promise((resolve) => child.on('exit', resolve));
  return child.pid!;
}

test('a build another Kiln process runs (kiln run) is reported live, start to finish', async () => {
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: sleep 1\n');
  const { home, store, runner: server } = setup();
  const cliProcess = livePid();
  const cli = new Runner({
    store,
    home,
    secrets: { get: async () => undefined },
    keepAwake: false,
    notify: false,
    pid: cliProcess.pid,
  });
  const project = store.addProject(repo, 'Demo');
  const seen: RunRecord[] = [];
  server.on('run', (run: RunRecord) => seen.push(run));
  const stop = server.follow(50);
  try {
    const queued = cli.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'cli', here: true });
    const done = finished(cli, queued.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(server.busyRunId, queued.id);
    assert.ok(seen.some((r) => r.id === queued.id && r.status === 'running'));
    assert.equal((await done).status, 'passed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(seen.some((r) => r.id === queued.id && r.status === 'passed'));
    assert.equal(server.busyRunId, undefined);
  } finally {
    stop();
    cliProcess.stop();
  }
});

test('a build waits for one another Kiln process is running, instead of sharing its folder', async () => {
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: sleep 1\n');
  const { home, store, runner: server } = setup();
  const cliProcess = livePid();
  const cli = new Runner({
    store,
    home,
    secrets: { get: async () => undefined },
    keepAwake: false,
    notify: false,
    pid: cliProcess.pid,
  });
  const project = store.addProject(repo, 'Demo');
  try {
    const first = server.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'watch' });
    const firstDone = finished(server, first.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(store.run(first.id)?.status, 'running');
    const second = cli.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'cli' });
    const secondDone = finished(cli, second.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(store.run(second.id)?.status, 'queued');
    assert.match(readFileSync(cli.logPath(second.id), 'utf8'), new RegExp(`Waiting for #${first.id} \\(build\\) to finish`));
    const a = await firstDone;
    const b = await secondDone;
    assert.equal(a.status, 'passed');
    assert.equal(b.status, 'passed');
    assert.ok(b.startedAt! >= a.finishedAt!, 'the second build started only after the first finished');
  } finally {
    cliProcess.stop();
  }
});

test('a build waiting for another Kiln process can be cancelled', async () => {
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const other = livePid();
  try {
    const elsewhere = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'cli', owner: other.pid });
    store.updateRun(elsewhere.id, { status: 'running', startedAt: new Date().toISOString() });
    const mine = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
    const done = finished(runner, mine.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(runner.busyRunId, elsewhere.id);
    assert.equal(runner.cancel(mine.id), true);
    const run = await done;
    assert.equal(run.status, 'cancelled');
    assert.equal(run.startedAt, undefined);
  } finally {
    other.stop();
  }
});

test('starting the server leaves a build another live process is running alone', async () => {
  const { store, runner } = setup();
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const project = store.addProject(repo, 'Demo');
  const cliProcess = livePid();
  try {
    const live = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'cli', owner: cliProcess.pid });
    store.updateRun(live.id, { status: 'running', startedAt: new Date().toISOString() });
    const gone = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'cli', owner: await deadPid() });
    store.updateRun(gone.id, { status: 'running', startedAt: new Date().toISOString() });
    runner.recover();
    assert.equal(store.run(live.id)?.status, 'running');
    assert.equal(store.run(gone.id)?.status, 'failed');
  } finally {
    cliProcess.stop();
  }
});

test('a build whose kiln run process died is marked failed, not left running', async () => {
  const { store, runner } = setup();
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const project = store.addProject(repo, 'Demo');
  const orphan = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'cli', owner: await deadPid() });
  store.updateRun(orphan.id, { status: 'running', startedAt: new Date().toISOString() });
  const seen: RunRecord[] = [];
  runner.on('run', (run: RunRecord) => seen.push(run));
  runner.syncFromStore();
  assert.equal(store.run(orphan.id)?.status, 'failed');
  assert.match(store.run(orphan.id)?.message ?? '', /stopped before it finished/);
  assert.ok(seen.some((r) => r.id === orphan.id && r.status === 'failed'));
  assert.equal(runner.busyRunId, undefined);
});

function fakeFiles(runner: Runner, id: number) {
  mkdirSync(join(runner.logPath(id), '..'), { recursive: true });
  writeFileSync(runner.logPath(id), `log ${id}`);
  mkdirSync(runner.artifactsDir(id), { recursive: true });
  writeFileSync(join(runner.artifactsDir(id), 'app.ipa'), 'app');
}

test('old runs lose their logs and files, newest and unfinished runs keep them (#8)', () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({ store, home, secrets: { get: async () => undefined }, keepAwake: false, notify: false, keepRuns: 2 });
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const project = store.addProject(repo, 'Demo');
  const ids: number[] = [];
  for (const status of ['passed', 'running', 'failed', 'passed', 'passed'] as const) {
    const run = store.createRun({ projectId: project.id, pipeline: 'build', trigger: 'manual', owner: process.pid });
    store.updateRun(run.id, { status, artifacts: ['app.ipa'] });
    fakeFiles(runner, run.id);
    ids.push(run.id);
  }
  runner.prune();
  const [oldest, running, older, newer, newest] = ids;
  for (const id of [oldest, older]) {
    assert.ok(!existsSync(runner.logPath(id)), `log of #${id} removed`);
    assert.ok(!existsSync(runner.artifactsDir(id)), `files of #${id} removed`);
    assert.deepEqual(store.run(id)?.artifacts, []);
  }
  for (const id of [running, newer, newest]) {
    assert.ok(existsSync(runner.logPath(id)), `log of #${id} kept`);
    assert.deepEqual(store.run(id)?.artifacts, ['app.ipa']);
  }
  assert.equal(store.runs({ projectId: project.id }).length, 5);
});

test('files of runs and projects that no longer exist are removed (#8)', () => {
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({ store, home, secrets: { get: async () => undefined }, keepAwake: false, notify: false });
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: "true"\n');
  const kept = store.addProject(repo, 'Demo');
  mkdirSync(runner.workspaceDir(kept.id), { recursive: true });
  mkdirSync(runner.workspaceDir(999), { recursive: true });
  fakeFiles(runner, 4242);
  writeFileSync(join(home, 'logs', 'kiln.out.log'), 'the background service log');
  runner.prune();
  assert.ok(existsSync(join(home, 'logs', 'kiln.out.log')));
  assert.ok(!existsSync(runner.logPath(4242)));
  assert.ok(!existsSync(runner.artifactsDir(4242)));
  assert.ok(!existsSync(runner.workspaceDir(999)));
  assert.ok(existsSync(runner.workspaceDir(kept.id)));
});

test('a finished run cleans up older ones (#8)', async () => {
  const repo = makeRepo('pipelines:\n  build:\n    steps:\n      - run: echo hi\n');
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({ store, home, secrets: { get: async () => undefined }, keepAwake: false, notify: false, keepRuns: 1 });
  const project = store.addProject(repo, 'Demo');
  const first = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual', here: true }).id);
  assert.ok(existsSync(runner.logPath(first.id)));
  const second = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual', here: true });
  await finished(runner, second.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(!existsSync(runner.logPath(first.id)));
  assert.ok(existsSync(runner.logPath(second.id)));
});

test('builds can call this Kiln as kiln, whatever is on the PATH', async () => {
  const repo = makeRepo(`pipelines:
  build:
    env:
      PATH: /usr/bin:/bin
    steps:
      - name: Kiln is there
        run: kiln help > help.txt && grep -q "kiln ship tag" help.txt && echo found-kiln
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'passed', readFileSync(runner.logPath(run.id), 'utf8'));
  assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /found-kiln/);
});

test('a build doesn’t look like the background Kiln, so Kiln can test itself', async () => {
  const repo = makeRepo(`pipelines:
  build:
    steps:
      - name: Service name
        run: echo "service=[\${XPC_SERVICE_NAME:-none}] background=[\${KILN_SERVICE:-none}]"
`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const before = { xpc: process.env.XPC_SERVICE_NAME, kiln: process.env.KILN_SERVICE };
  process.env.XPC_SERVICE_NAME = 'dev.kiln-ci';
  process.env.KILN_SERVICE = '1';
  try {
    const queued = runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' });
    const run = await finished(runner, queued.id);
    assert.equal(run.status, 'passed');
    assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /service=\[none\] background=\[none\]/);
  } finally {
    if (before.xpc === undefined) delete process.env.XPC_SERVICE_NAME;
    else process.env.XPC_SERVICE_NAME = before.xpc;
    if (before.kiln === undefined) delete process.env.KILN_SERVICE;
    else process.env.KILN_SERVICE = before.kiln;
  }
});

test('what a lane reports sending to a store is kept on the run, with the store’s latest', async () => {
  const report = (fields: string) => `echo '${fields}' >> "$KILN_REPORT"`;
  const repo = makeRepo(
    `pipelines:
  beta:
    steps:
      - run: ${JSON.stringify(report('{"stage":"built","platform":"ios","store":"testflight","build":58,"previous":57}'))}
      - run: ${JSON.stringify(report('{"stage":"sent","platform":"ios","store":"testflight","build":58}'))}
`,
    { 'pubspec.yaml': 'name: demo\nversion: 1.1.34+58\n' },
  );
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'beta', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'passed');
  assert.deepEqual(
    run.stores.map((r) => [r.stage, r.store, r.version, r.build, r.previous, r.expected]),
    [['sent', 'testflight', '1.1.34', 58, 57, 58]],
  );
  assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /TestFlight 1\.1\.34 \(58\)\. TestFlight had 57\./);
  const latest = store.latestInStores(project.id);
  assert.deepEqual(latest.map((l) => [l.store, l.build, l.version, l.runId]), [['testflight', 58, '1.1.34', run.id]]);
});

test('a build that failed after it was built says it never reached the store', async () => {
  const repo = makeRepo(
    `pipelines:
  beta:
    steps:
      - name: Build and send to TestFlight
        run: |
          echo '{"stage":"built","platform":"ios","store":"testflight","version":"1.1.32","build":36,"previous":35}' >> "$KILN_REPORT"
          echo "exportArchive The request timed out"
          exit 1
`,
  );
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const queued = runner.enqueue({ projectId: project.id, pipeline: 'beta', trigger: 'manual' });
  const run = await finished(runner, queued.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.stores[0].stage, 'built');
  assert.match(run.message ?? '', /Build 36 \(1\.1\.32\) was built but never reached TestFlight/);
  assert.deepEqual(store.latestInStores(project.id), []);
});

test('a lane that only prints Kiln’s success line still counts as sent', async () => {
  const repo = makeRepo(`pipelines:\n  beta:\n    steps:\n      - run: ${JSON.stringify('echo "[21:52:10]: Version code 39 sent to Play internal testing."')}\n`);
  const { store, runner } = setup();
  const project = store.addProject(repo, 'Demo');
  const run = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'beta', trigger: 'manual' }).id);
  assert.deepEqual(run.stores.map((r) => [r.platform, r.store, r.track, r.build]), [['android', 'play', 'internal', 39]]);
});

test('off macOS, a workflow that needs Xcode stops before it starts, saying why', async () => {
  const repo = makeRepo(`pipelines:
  ios-beta:
    steps:
      - name: Get packages
        run: echo got-packages
      - name: Build and send to TestFlight
        run: fastlane ios beta
`);
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({ store, home, secrets: { get: async () => undefined }, keepAwake: false, notify: false, platform: 'linux' });
  const project = store.addProject(repo, 'Demo');
  const run = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'ios-beta', trigger: 'manual' }).id);
  assert.equal(run.status, 'failed');
  assert.match(run.message ?? '', /needs a Mac/);
  assert.match(run.message ?? '', /Build and send to TestFlight/);
  assert.doesNotMatch(readFileSync(runner.logPath(run.id), 'utf8'), /got-packages/, 'no step runs');
});

test('builds get the Android SDK Kiln found, since the background service only passes PATH', async () => {
  const repo = makeRepo(`pipelines:
  build:
    steps:
      - name: SDK
        run: echo "home=[\${ANDROID_HOME:-none}] root=[\${ANDROID_SDK_ROOT:-none}]"
  legacy:
    steps:
      - name: SDK
        run: echo "legacy home=[\${ANDROID_HOME:-none}]"
  own:
    env:
      ANDROID_HOME: /mine
    steps:
      - name: SDK
        run: echo "home=[\${ANDROID_HOME:-none}]"
`);
  const home = mkdtempSync(join(tmpdir(), 'kiln-home-'));
  const store = new Store(join(home, 'kiln.db'));
  const runner = new Runner({ store, home, secrets: { get: async () => undefined }, keepAwake: false, notify: false, androidSdk: '/found/sdk' });
  const project = store.addProject(repo, 'Demo');
  const before = { home: process.env.ANDROID_HOME, root: process.env.ANDROID_SDK_ROOT };
  delete process.env.ANDROID_HOME;
  delete process.env.ANDROID_SDK_ROOT;
  try {
    const run = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'build', trigger: 'manual' }).id);
    assert.match(readFileSync(runner.logPath(run.id), 'utf8'), /home=\[\/found\/sdk\] root=\[none\]/);
    process.env.ANDROID_SDK_ROOT = '/set/by/you';
    const legacy = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'legacy', trigger: 'manual' }).id);
    assert.match(readFileSync(runner.logPath(legacy.id), 'utf8'), /legacy home=\[none\]/, 'an SDK you set is left alone');
    delete process.env.ANDROID_SDK_ROOT;
    const own = await finished(runner, runner.enqueue({ projectId: project.id, pipeline: 'own', trigger: 'manual' }).id);
    assert.match(readFileSync(runner.logPath(own.id), 'utf8'), /home=\[\/mine\]/, 'a workflow’s own setting wins');
  } finally {
    if (before.home !== undefined) process.env.ANDROID_HOME = before.home;
    if (before.root !== undefined) process.env.ANDROID_SDK_ROOT = before.root;
  }
});
