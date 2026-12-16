import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appEvent, EventTracker } from '../src/events.ts';
import type { RunRecord } from '../src/store.ts';

const base: RunRecord = {
  id: 12,
  projectId: 3,
  pipeline: 'ios-beta',
  status: 'queued',
  trigger: 'watch',
  branch: 'beta',
  commit: '0123456789abcdef0123456789abcdef01234567',
  commitMessage: 'A private commit message',
  queuedAt: '2026-12-16T10:00:00.000Z',
  artifacts: ['Soma.ipa'],
  owner: 4242,
  stores: [],
};

const names = { projectName: 'Soma', pipelineTitle: 'iOS beta (TestFlight)', baseUrl: 'http://127.0.0.1:4400' };

test('an app event says what happened in a small, versioned shape', () => {
  const run: RunRecord = {
    ...base,
    status: 'failed',
    startedAt: '2026-12-16T10:01:00.000Z',
    finishedAt: '2026-12-16T10:05:30.000Z',
    failedStep: 'Build and send to TestFlight',
    message: 'Step "Build and send to TestFlight" failed (exit code 1).\nsecond line',
  };
  const event = appEvent('kiln.run.finished', run, names, new Date('2026-12-16T10:05:31.000Z'));
  assert.deepEqual(event, {
    v: 1,
    type: 'kiln.run.finished',
    at: '2026-12-16T10:05:31.000Z',
    run: {
      id: 12,
      status: 'failed',
      trigger: 'watch',
      project: { id: 3, name: 'Soma' },
      pipeline: { id: 'ios-beta', title: 'iOS beta (TestFlight)' },
      branch: 'beta',
      commit: '0123456',
      failedStep: 'Build and send to TestFlight',
      message: 'Step "Build and send to TestFlight" failed (exit code 1).',
      queuedAt: '2026-12-16T10:00:00.000Z',
      startedAt: '2026-12-16T10:01:00.000Z',
      finishedAt: '2026-12-16T10:05:30.000Z',
      seconds: 270,
      url: 'http://127.0.0.1:4400/#/run/12',
    },
  });
});

test('an app event leaves out the commit message, files and process', () => {
  const text = JSON.stringify(appEvent('kiln.run.queued', base, names));
  assert.doesNotMatch(text, /private commit message/);
  assert.doesNotMatch(text, /Soma\.ipa/);
  assert.doesNotMatch(text, /4242/);
});

test('a long reason is cut short', () => {
  const event = appEvent('kiln.run.finished', { ...base, status: 'failed', message: 'x'.repeat(500) }, names);
  assert.equal(event.run.message?.length, 200);
  assert.ok(event.run.message?.endsWith('…'));
});

test('the tracker turns run updates into one event per change of state', () => {
  const tracker = new EventTracker();
  assert.equal(tracker.next({ ...base, status: 'queued' }), 'kiln.run.queued');
  assert.equal(tracker.next({ ...base, status: 'queued' }), undefined);
  assert.equal(tracker.next({ ...base, status: 'running' }), 'kiln.run.started');
  assert.equal(tracker.next({ ...base, status: 'running', commit: 'abc' }), undefined);
  assert.equal(tracker.next({ ...base, status: 'passed' }), 'kiln.run.finished');
  assert.equal(tracker.next({ ...base, status: 'passed' }), undefined);
});

test('the tracker reports a run it first sees already finished, once', () => {
  const tracker = new EventTracker();
  assert.equal(tracker.next({ ...base, id: 99, status: 'cancelled' }), 'kiln.run.finished');
  assert.equal(tracker.next({ ...base, id: 99, status: 'cancelled' }), undefined);
});

test('an app hears what reached the stores, without the expected numbers', () => {
  const run: RunRecord = {
    ...base,
    status: 'passed',
    stores: [{ stage: 'sent', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58, previous: 57, expected: 58 }],
  };
  assert.deepEqual(appEvent('kiln.run.finished', run, names).run.stores, [
    { platform: 'ios', store: 'testflight', label: 'TestFlight', stage: 'sent', version: '1.1.34', build: 58 },
  ]);
  assert.equal(appEvent('kiln.run.finished', base, names).run.stores, undefined);
});
