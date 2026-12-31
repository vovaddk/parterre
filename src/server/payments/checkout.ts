import { type Actor, lockedNow, one, type Pool, rows, tx } from '../db.ts';
import { lockOrder, lockPerformance } from '../locks.ts';
import { Refusal } from '../refusal.ts';
import type { PaymentProvider } from './provider.ts';
import { type Outcome, settlePayment } from './settle.ts';

export interface Buyer {
  name: string;
  email: string;
}

/** Records the buyer, opens one payment for the order and returns the bank's page. */
export async function startPayment(
  pool: Pool,
  provider: PaymentProvider,
  orderId: string,
  buyer: Buyer,
  returnUrl: string,
): Promise<string> {
  const found = await one<{ performance_id: string }>(
    pool,
    `select performance_id from sale_order where id = $1`,
    [orderId],
  );
  if (!found) throw new Refusal('not_found', 'There is no such order.');

  // The payment row is committed before the bank is asked. If the process dies in
  // between, the row is still there and the next click asks the bank again.
  const payment = await tx(pool, 'buyer', async (c) => {
    const performance = await lockPerformance(c, found.performance_id, 'share');
    const order = await lockOrder(c, orderId);
    const now = await lockedNow(c);
    if (order.status !== 'held' || !order.hold_until || order.hold_until <= now)
      throw new Refusal('hold_ended', 'The ten minutes have run out and the seats were let go.');
    if (performance.status !== 'on_sale')
      throw new Refusal('sales_closed', 'This performance has been cancelled.');
    await c.query(`update sale_order set buyer_name = $2, buyer_email = $3 where id = $1`, [
      orderId,
      buyer.name,
      buyer.email,
    ]);
    const open = await one<{ id: string }>(
      c,
      `select id from payment where order_id = $1 and status = 'pending'`,
      [orderId],
    );
    const id =
      open?.id ??
      (await one<{ id: string }>(
        c,
        `insert into payment (order_id, provider, method, amount_minor, currency)
         values ($1, $2, 'online', $3, $4) returning id`,
        [orderId, provider.name, order.total_minor, order.currency],
      ))!.id;
    return { id, amount: order.total_minor, currency: order.currency, reference: order.reference };
  });

  const checkout = await provider.openCheckout({
    paymentId: payment.id,
    amountMinor: payment.amount,
    currency: payment.currency,
    description: `Tansy Street Theatre, order ${payment.reference}`,
    returnUrl,
  });
  await tx(pool, 'buyer', (c) =>
    c.query(`update payment set provider_ref = $2 where id = $1 and provider_ref is null`, [payment.id, checkout.ref]),
  );
  return checkout.url;
}

/** Asks the provider about one payment and records the answer. With `close`, the payment ends here either way. */
export async function checkPayment(
  pool: Pool,
  provider: PaymentProvider,
  paymentId: string,
  actor: Actor,
  close = false,
): Promise<Outcome | 'still_open'> {
  const report = close ? await provider.closeCheckout(paymentId) : await provider.getPayment(paymentId);
  if (report.status === 'open') return 'still_open';
  const outcome = await settlePayment(pool, { ...report, status: report.status }, actor);
  // A webhook that says "failed" may be older than one that was lost. The provider's own answer is final.
  if (report.status === 'failed')
    await tx(pool, actor, (c) =>
      c.query(`update payment set next_check_at = 'infinity' where id = $1 and status = 'failed'`, [paymentId]),
    );
  return outcome;
}

/** For the buyer who has just come back from the bank: do not make them wait for a webhook. */
export async function checkOrderPayment(
  pool: Pool,
  provider: PaymentProvider,
  orderId: string,
): Promise<void> {
  const pending = await rows<{ id: string }>(
    pool,
    `select id from payment where order_id = $1 and status = 'pending' and provider = $2`,
    [orderId, provider.name],
  );
  for (const { id } of pending) await checkPayment(pool, provider, id, 'bank');
}
