import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { occursOn } from '../src/care/specialDays.js';

const d = (iso: string) => DateTime.fromISO(iso);

describe('special days', () => {
  it('matches the same day and month in any year', () => {
    expect(occursOn({ month: 3, day: 14 }, d('2027-03-14'))).toBe(true);
    expect(occursOn({ month: 3, day: 14 }, d('2027-03-15'))).toBe(false);
    expect(occursOn({ month: 3, day: 14 }, d('2027-04-14'))).toBe(false);
  });

  it('keeps a 29 February birthday on the 28th in other years', () => {
    expect(occursOn({ month: 2, day: 29 }, d('2027-02-28'))).toBe(true);
    expect(occursOn({ month: 2, day: 29 }, d('2028-02-28'))).toBe(false);
    expect(occursOn({ month: 2, day: 29 }, d('2028-02-29'))).toBe(true);
  });
});
