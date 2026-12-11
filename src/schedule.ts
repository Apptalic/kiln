/** When a pipeline runs by itself: on some days of the week, at a time on the Mac's clock. */
export interface Schedule {
  /** 0 is Sunday, as in Date.getDay(). */
  days: number[];
  hour: number;
  minute: number;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const GROUPS: Record<string, number[]> = {
  daily: EVERY_DAY,
  weekdays: [1, 2, 3, 4, 5],
  weekends: [0, 6],
};

export class ScheduleError extends Error {}

/** Reads "02:00", "weekdays 02:00", "weekends 9:00" or "mon,thu 18:30". */
export function parseSchedule(text: string): Schedule {
  const bad = () =>
    new ScheduleError(`The schedule "${text}" should be a time like "02:00", or days and a time like "weekdays 02:00".`);
  const match = /^\s*(?:(.*?)\s+)?(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!match) throw bad();
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (hour > 23 || minute > 59) throw bad();
  let days = EVERY_DAY;
  if (match[1]) {
    const words = match[1].toLowerCase().split(/[\s,]+/).filter(Boolean);
    const picked = new Set<number>();
    for (const word of words) {
      const group = GROUPS[word];
      const day = DAY_NAMES.indexOf(word.slice(0, 3));
      if (group) group.forEach((d) => picked.add(d));
      else if (day >= 0 && DAY_NAMES[day] === word.slice(0, 3) && /^[a-z]{3,9}$/.test(word)) picked.add(day);
      else throw bad();
    }
    days = [...picked].sort();
  }
  return { days, hour, minute };
}

export function describeSchedule(schedule: Schedule): string {
  const time = `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;
  const days = schedule.days.join();
  const when =
    days === EVERY_DAY.join()
      ? 'every day'
      : days === GROUPS.weekdays.join()
        ? 'weekdays'
        : days === GROUPS.weekends.join()
          ? 'weekends'
          : schedule.days.map((d) => DAY_NAMES[d][0].toUpperCase() + DAY_NAMES[d].slice(1)).join(', ');
  return `${when} at ${time}`;
}

/** The most recent scheduled time at or before now. */
export function latestSlot(schedule: Schedule, now: Date): Date {
  for (let back = 0; back <= 7; back++) {
    const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, schedule.hour, schedule.minute);
    if (slot <= now && schedule.days.includes(slot.getDay())) return slot;
  }
  throw new ScheduleError('A schedule needs at least one day.');
}
