import { describe, expect, it } from 'vitest';
import { weeks } from '../../src/server/calendar.ts';
import type { PerformanceSummary } from '../../src/server/performances.ts';

const LONDON = 'Europe/London';
const at = (iso: string) => ({ id: iso, starts_at: new Date(iso) }) as PerformanceSummary;

describe('calendar of the programme', () => {
  it('has whole weeks from Monday, and knows which days are over', () => {
    const [week, ...more] = weeks([at('2027-01-08T19:30:00Z')], new Date('2027-01-06T10:00:00Z'), LONDON);
    expect(more).toEqual([]);
    expect(week?.map((d) => d.date)).toEqual(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10']);
    expect(week?.map((d) => d.past)).toEqual([true, true, false, false, false, false, false]);
    expect(week?.map((d) => d.performances.length)).toEqual([0, 0, 0, 0, 1, 0, 0]);
  });

  it('stays on dates across both nights when the clocks change', () => {
    for (const [sunday, monday] of [['2027-03-28', '2027-03-29'], ['2027-10-31', '2027-11-01']] as const) {
      const days = weeks([at(`${sunday}T18:30:00Z`), at(`${monday}T19:30:00Z`)], new Date(`${sunday}T09:00:00Z`), LONDON).flat();
      expect(new Set(days.map((d) => d.date)).size).toBe(14);
      expect(days.filter((d) => d.performances.length).map((d) => d.date)).toEqual([sunday, monday]);
    }
  });

  it('puts a performance on the date at the theatre and not on the date in UTC', () => {
    const days = weeks([at('2027-07-01T23:30:00Z')], new Date('2027-07-01T12:00:00Z'), LONDON).flat();
    expect(days.find((d) => d.performances.length)?.date).toBe('2027-07-02');
  });

  it('leaves out weeks without a performance and is empty without any', () => {
    expect(weeks([at('2027-01-08T19:30:00Z'), at('2028-01-07T19:30:00Z')], new Date('2027-01-06T10:00:00Z'), LONDON)).toHaveLength(2);
    expect(weeks([], new Date('2027-01-06T10:00:00Z'), LONDON)).toEqual([]);
  });
});
