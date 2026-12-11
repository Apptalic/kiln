import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { githubRepo, githubState } from '../src/github.ts';
import { FileSecrets } from '../src/secrets.ts';
import { Store } from '../src/store.ts';
import { Watcher } from '../src/watcher.ts';

function project(yml: string) {
  const home = mkdtempSync(join(tmpdir(), 'kiln-w-'));
  const repo = mkdtempSync(join(tmpdir(), 'kiln-wr-'));
  writeFileSync(join(repo, 'kiln.yml'), yml);
  const store = new Store(join(home, 'kiln.db'));
  return { store, project: store.addProject(repo, 'Demo') };
}

const YML = `pipelines:
  ios-beta:
    watch: beta
    steps:
      - run: echo ios
  android-beta:
    watch: beta
    steps:
      - run: echo android
  checks:
    steps:
      - run: echo checks
`;

test('a branch seen for the first time is only remembered', async () => {
  const { store, project: p } = project(YML);
  const queued: string[] = [];
  const watcher = new Watcher({
    store,
    runner: { enqueue: (input) => (queued.push(input.pipeline), {} as never), hasQueued: () => false },
    lsRemote: async () => 'aaa',
    originOf: async () => 'https://example.com/repo.git',
  });
  await watcher.tick();
  assert.deepEqual(queued, []);
  assert.equal(store.head(p.id, 'beta'), 'aaa');
});

test('when the branch moves, every pipeline watching it builds once', async () => {
  const { store, project: p } = project(YML);
  store.setHead(p.id, 'beta', 'aaa');
  const queued: { pipeline: string; trigger: string; branch?: string }[] = [];
  let sha = 'bbb';
  const watcher = new Watcher({
    store,
    runner: {
      enqueue: (input) => (queued.push(input), {} as never),
      hasQueued: () => false,
    },
    lsRemote: async () => sha,
    originOf: async () => 'https://example.com/repo.git',
  });
  await watcher.tick();
  assert.deepEqual(
    queued.map((q) => q.pipeline).sort(),
    ['android-beta', 'ios-beta'],
  );
  assert.ok(queued.every((q) => q.trigger === 'watch' && q.branch === 'beta'));
  await watcher.tick();
  assert.equal(queued.length, 2, 'no new build when nothing moved');
  sha = 'ccc';
  await watcher.tick();
  assert.equal(queued.length, 4);
});

test('a pipeline already waiting is not queued twice', async () => {
  const { store, project: p } = project(YML);
  store.setHead(p.id, 'beta', 'aaa');
  const queued: string[] = [];
  const watcher = new Watcher({
    store,
    runner: {
      enqueue: (input) => (queued.push(input.pipeline), {} as never),
      hasQueued: (_id, pipeline) => pipeline === 'ios-beta',
    },
    lsRemote: async () => 'bbb',
    originOf: async () => 'https://example.com/repo.git',
  });
  await watcher.tick();
  assert.deepEqual(queued, ['android-beta']);
});

test('a failing check is reported, not thrown', async () => {
  const { store, project: p } = project(YML);
  const watcher = new Watcher({
    store,
    runner: { enqueue: () => ({}) as never, hasQueued: () => false },
    lsRemote: async () => {
      throw new Error('offline');
    },
    originOf: async () => 'https://example.com/repo.git',
  });
  await watcher.tick();
  assert.match(watcher.status(p.id).error ?? '', /offline/);
});

test('reads owner and repo from GitHub remotes only', () => {
  assert.deepEqual(githubRepo('https://github.com/Apptalic/Soma.git'), { owner: 'Apptalic', repo: 'Soma' });
  assert.deepEqual(githubRepo('git@github.com:Apptalic/Soma.git'), { owner: 'Apptalic', repo: 'Soma' });
  assert.equal(githubRepo('https://gitlab.com/a/b.git'), undefined);
  assert.equal(githubState('passed'), 'success');
  assert.equal(githubState('failed'), 'failure');
  assert.equal(githubState('running'), 'pending');
});

test('file secrets round-trip and stay private to the user', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kiln-s-'));
  const secrets = new FileSecrets(join(dir, 'secrets.json'));
  await secrets.set(1, 'ASC_KEY_ID', 'line one\nline "two"');
  assert.equal(await secrets.get(1, 'ASC_KEY_ID'), 'line one\nline "two"');
  assert.equal(await secrets.get(2, 'ASC_KEY_ID'), undefined);
  assert.equal(statSync(join(dir, 'secrets.json')).mode & 0o777, 0o600);
  await secrets.remove(1, 'ASC_KEY_ID');
  assert.equal(await secrets.get(1, 'ASC_KEY_ID'), undefined);
});

const NIGHTLY = `pipelines:
  nightly:
    watch: main
    schedule: "02:00"
    steps:
      - run: echo nightly
`;

function scheduled(now: () => Date, setup?: (store: Store, id: number) => void) {
  const { store, project: p } = project(NIGHTLY);
  setup?.(store, p.id);
  const queued: { pipeline: string; trigger: string; branch?: string }[] = [];
  const watcher = new Watcher({
    store,
    runner: { enqueue: (input) => (queued.push(input), {} as never), hasQueued: () => false },
    lsRemote: async () => 'aaa',
    originOf: async () => 'https://example.com/repo.git',
    now,
  });
  return { store, watcher, queued, projectId: p.id };
}

test('a new schedule is only remembered, then runs once at each time (#16)', async () => {
  let now = new Date(2026, 11, 10, 9, 0);
  const { watcher, queued } = scheduled(() => now);
  await watcher.tick();
  assert.deepEqual(queued, []);
  now = new Date(2026, 11, 11, 1, 59);
  await watcher.tick();
  assert.deepEqual(queued, []);
  now = new Date(2026, 11, 11, 2, 0);
  await watcher.tick();
  now = new Date(2026, 11, 11, 2, 1);
  await watcher.tick();
  assert.deepEqual(queued, [{ projectId: queued[0]?.projectId, pipeline: 'nightly', trigger: 'schedule', branch: 'main' }]);
});

test('a run missed while the Mac slept runs on waking, unless it is over 12 hours late (#16)', async () => {
  let now = new Date(2026, 11, 10, 9, 0);
  const { watcher, queued } = scheduled(() => now);
  await watcher.tick();
  now = new Date(2026, 11, 11, 7, 30);
  await watcher.tick();
  assert.equal(queued.length, 1);
  now = new Date(2026, 11, 12, 15, 0);
  await watcher.tick();
  assert.equal(queued.length, 1);
});

test('restarting Kiln does not run the same night twice (#16)', async () => {
  const now = () => new Date(2026, 11, 11, 3, 0);
  const first = scheduled(now, (store, id) => store.setLastScheduled(id, 'nightly', new Date(2026, 11, 10, 2, 0).toISOString()));
  await first.watcher.tick();
  assert.equal(first.queued.length, 1);
  const again = new Watcher({
    store: first.store,
    runner: { enqueue: (input) => (first.queued.push(input), {} as never), hasQueued: () => false },
    lsRemote: async () => 'aaa',
    originOf: async () => 'https://example.com/repo.git',
    now,
  });
  await again.tick();
  assert.equal(first.queued.length, 1);
});
