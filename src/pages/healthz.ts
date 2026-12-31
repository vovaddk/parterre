import type { APIRoute } from 'astro';

/** For the host's health check. The first call after a start also wakes the job loop. */
export const GET: APIRoute = async () => {
  try {
    const { pool } = await import('../server/app.ts');
    await pool.query('select 1');
    return new Response('ok');
  } catch {
    return new Response('database is not available', { status: 503 });
  }
};
