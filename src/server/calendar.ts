import { localDate } from '../lib/time.ts';
import type { PerformanceSummary } from './performances.ts';

export interface Day {
  /** YYYY-MM-DD in the theatre's zone. */
  date: string;
  past: boolean;
  performances: PerformanceSummary[];
}

const DAY = 86_400_000;
const at = (date: string) => Date.parse(`${date}T00:00:00Z`);

/**
 * Whole weeks from Monday to Sunday; weeks without any performance are left out. Days are counted as dates and not as 24
 * hours, because two days of the year are longer or shorter than that.
 */
export function weeks(performances: PerformanceSummary[], now: Date, zone: string): Day[][] {
  const today = localDate(now, zone);
  const byDate = Map.groupBy(performances, (p) => localDate(p.starts_at, zone));
  const last = [...byDate.keys()].sort().at(-1) ?? today;
  const monday = at(today) - ((new Date(at(today)).getUTCDay() + 6) % 7) * DAY;
  const result: Day[][] = [];
  for (let week = monday; week <= Math.max(at(last), at(today)); week += 7 * DAY)
    result.push(
      Array.from({ length: 7 }, (_, i) => {
        const date = new Date(week + i * DAY).toISOString().slice(0, 10);
        return { date, past: date < today, performances: byDate.get(date) ?? [] };
      }),
    );
  return result.filter((week) => week.some((d) => d.performances.length > 0));
}
