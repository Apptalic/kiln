import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { describeSchedule, latestSlot, parseSchedule } from '../src/schedule.ts';

test('schedules read as plain days and a time (#16)', () => {
  assert.deepEqual(parseSchedule('02:00'), { days: [0, 1, 2, 3, 4, 5, 6], hour: 2, minute: 0 });
  assert.deepEqual(parseSchedule('weekdays 2:30'), { days: [1, 2, 3, 4, 5], hour: 2, minute: 30 });
  assert.deepEqual(parseSchedule('weekends 09:00'), { days: [0, 6], hour: 9, minute: 0 });
  assert.deepEqual(parseSchedule('Mon, thu 18:30'), { days: [1, 4], hour: 18, minute: 30 });
  assert.deepEqual(parseSchedule('daily 23:59'), { days: [0, 1, 2, 3, 4, 5, 6], hour: 23, minute: 59 });
  for (const bad of ['', '25:00', '2am', 'someday 02:00', '02:60']) {
    assert.throws(() => parseSchedule(bad), /schedule/i, bad);
  }
});

test('a schedule is described in words', () => {
  assert.equal(describeSchedule(parseSchedule('02:00')), 'every day at 02:00');
  assert.equal(describeSchedule(parseSchedule('weekdays 2:30')), 'weekdays at 02:30');
  assert.equal(describeSchedule(parseSchedule('mon,thu 18:30')), 'Mon, Thu at 18:30');
});

test('the latest scheduled time is found in local time', () => {
  const nightly = parseSchedule('02:00');
  assert.equal(latestSlot(nightly, new Date(2026, 11, 10, 1, 59)).getTime(), new Date(2026, 11, 9, 2, 0).getTime());
  assert.equal(latestSlot(nightly, new Date(2026, 11, 10, 2, 0)).getTime(), new Date(2026, 11, 10, 2, 0).getTime());
  const weekdays = parseSchedule('weekdays 02:00');
  // Sunday 13 December 2026: the last weekday run was Friday the 11th.
  assert.equal(latestSlot(weekdays, new Date(2026, 11, 13, 12, 0)).getTime(), new Date(2026, 11, 11, 2, 0).getTime());
});

test('kiln.yml takes a schedule and rejects a bad one', () => {
  const config = parseConfig('pipelines:\n  nightly:\n    schedule: "weekdays 02:00"\n    steps:\n      - run: "true"\n');
  assert.deepEqual(config.pipelines[0].schedule, { days: [1, 2, 3, 4, 5], hour: 2, minute: 0 });
  assert.throws(
    () => parseConfig('pipelines:\n  nightly:\n    schedule: "2am"\n    steps:\n      - run: "true"\n'),
    /"schedule" in "nightly"/,
  );
});
