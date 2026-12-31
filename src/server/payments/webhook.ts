import { one, type Pool } from '../db.ts';
import type { PaymentProvider } from './provider.ts';
import { type Outcome, settlePayment } from './settle.ts';

/**
 * Stores the event, then acts on it. The two are separate transactions on
 * purpose: if acting fails, the provider sends the event again, finds it stored
 * with the outcome 'received', and it is acted on again. Acting twice is
 * harmless, so a stored event is skipped only after it has an outcome.
 */
export async function receiveWebhook(
  pool: Pool,
  provider: PaymentProvider,
  headers: Headers,
  rawBody: string,
): Promise<Outcome | 'repeated_event'> {
  const event = provider.readWebhook(headers, rawBody);
  await pool.query(
    `insert into payment_event (provider, event_id, type, payload) values ($1, $2, $3, $4)
     on conflict do nothing`,
    [provider.name, event.id, event.type, rawBody],
  );
  const stored = await one<{ outcome: string }>(
    pool,
    `select outcome from payment_event where provider = $1 and event_id = $2`,
    [provider.name, event.id],
  );
  if (stored?.outcome !== 'received') return 'repeated_event';

  const outcome = await settlePayment(
    pool,
    {
      paymentId: event.paymentId,
      status: event.type === 'payment.succeeded' ? 'succeeded' : 'failed',
      amountMinor: event.amountMinor,
      currency: event.currency,
    },
    'bank',
  );
  await pool.query(
    `update payment_event set outcome = $3 where provider = $1 and event_id = $2 and outcome = 'received'`,
    [provider.name, event.id, outcome],
  );
  return outcome;
}
