import type { APIRoute } from 'astro';
import { pool } from '../../../server/app.ts';
import { recordScans, ScanBatch } from '../../../server/door.ts';

export const POST: APIRoute = async ({ request, locals }) => {
  // The body must be JSON: a form on another site cannot send that without asking the browser first.
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return Response.json({ error: 'JSON only' }, { status: 415 });
  const batch = ScanBatch.safeParse(await request.json().catch(() => undefined));
  if (!batch.success || !locals.staff) return Response.json({ error: 'invalid scans' }, { status: 400 });
  return Response.json({ answers: await recordScans(pool, batch.data, locals.staff) });
};
