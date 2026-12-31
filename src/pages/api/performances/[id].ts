import type { APIRoute } from 'astro';
import { pool } from '../../../server/app.ts';
import { getPerformance } from '../../../server/performances.ts';

/** Which seats are free right now, one character per seat. Open seat plans ask every few seconds. */
export const GET: APIRoute = async ({ params, cache }) => {
  const p = await getPerformance(pool, params.id ?? '');
  if (!p) return Response.json({ error: 'not found' }, { status: 404 });
  cache.set({ maxAge: 2 });
  return Response.json({ house: p.house, status: p.status });
};
