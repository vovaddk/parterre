import type { APIRoute } from 'astro';
import { pool } from '../../../server/app.ts';
import { rememberedOrders } from '../../../server/visitor.ts';

/**
 * Where the bank sends the buyer. The bank knows the order's number only, and a
 * number opens nothing: the browser that made the order has the link in its cookie.
 */
export const GET: APIRoute = async ({ params, cookies, redirect }) => {
  const found = (await rememberedOrders(pool, cookies)).find(({ order }) => order.reference === params.reference);
  return redirect(found ? `/orders/${found.token}?paid` : '/orders', 303);
};
