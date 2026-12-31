import type { APIRoute } from 'astro';
import { formatDayShort, formatTime } from '../../../lib/time.ts';
import { pool } from '../../../server/app.ts';
import { getVenue, listPerformances } from '../../../server/performances.ts';

/** What a door phone can choose from: what is on now and the next few performances. */
export const GET: APIRoute = async () => {
  const [{ time_zone }, performances] = await Promise.all([
    getVenue(pool),
    listPerformances(pool, { from: new Date(Date.now() - 4 * 3_600_000), limit: 8 }),
  ]);
  return Response.json(
    performances.map((p) => ({
      id: p.id,
      title: p.title,
      when: `${formatDayShort(p.starts_at, time_zone)}, ${formatTime(p.starts_at, time_zone)}`,
    })),
  );
};
