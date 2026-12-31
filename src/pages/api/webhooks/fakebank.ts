import type { APIRoute } from 'astro';
import { bank, pool } from '../../../server/app.ts';
import { BadWebhook } from '../../../server/payments/provider.ts';
import { receiveWebhook } from '../../../server/payments/webhook.ts';

/** 200: understood, do not send again. 400: refused. 500: please send again later. */
export const POST: APIRoute = async ({ request }) => {
  try {
    const outcome = await receiveWebhook(pool, bank, request.headers, await request.text());
    return Response.json({ outcome });
  } catch (error) {
    if (error instanceof BadWebhook) return Response.json({ error: 'bad signature or body' }, { status: 400 });
    console.error('webhook:', error);
    return Response.json({ error: 'try again' }, { status: 500 });
  }
};
