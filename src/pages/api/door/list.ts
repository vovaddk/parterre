import type { APIRoute } from 'astro';
import { isUuid } from '../../../lib/uuid.ts';
import { pool, publicKeys } from '../../../server/app.ts';
import { doorList } from '../../../server/door.ts';

export const GET: APIRoute = async ({ url }) => {
  const id = url.searchParams.get('performance') ?? '';
  const list = isUuid(id) ? await doorList(pool, id) : undefined;
  if (!list) return Response.json({ error: 'not found' }, { status: 404 });
  return Response.json({ ...list, keys: publicKeys });
};
