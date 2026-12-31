import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { one, type Pool, rows } from '../db.ts';
import {
  BadWebhook,
  type CheckoutRequest,
  type PaymentProvider,
  type PaymentReport,
  type ProviderEvent,
  type RefundRequest,
} from './provider.ts';
import { checkWebhook, SIGNATURE_HEADER, signWebhook } from './signature.ts';

/**
 * A pretend bank for running the project locally. It moves no money and asks for
 * no card. It has its own tables and talks to the box office the way a real
 * provider does: a hosted page, signed webhooks with retries, and an API to ask.
 */

const EventBody = z.object({
  id: z.string().min(1).max(100),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    payment_id: z.uuid(),
    amount: z.int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
});

export interface Checkout {
  id: string;
  payment_id: string;
  amount_minor: number;
  currency: string;
  description: string;
  return_url: string;
  status: 'open' | 'paid' | 'declined' | 'expired';
}

/** Ways a payment can go. The page offers them as buttons. */
export const BANK_CHOICES = {
  approve: 'Approve the payment',
  decline: 'Decline the payment',
  approve_silent: 'Approve, but lose the webhook',
  approve_twice: 'Approve, and send the webhook three times',
  approve_muddled: 'Approve, and send a late "failed" after it',
} as const;
export type BankChoice = keyof typeof BANK_CHOICES;

export class FakeBank implements PaymentProvider {
  readonly name = 'fakebank';
  readonly #pool: Pool;
  readonly #secret: string;
  readonly #siteUrl: string;

  constructor(pool: Pool, secret: string, siteUrl: string) {
    this.#pool = pool;
    this.#secret = secret;
    this.#siteUrl = siteUrl;
  }

  async openCheckout(r: CheckoutRequest): Promise<{ ref: string; url: string }> {
    await this.#pool.query(
      `insert into fakebank.checkout (id, payment_id, amount_minor, currency, description, return_url)
       values ($1, $2, $3, $4, $5, $6) on conflict (payment_id) do nothing`,
      [`chk_${randomUUID()}`, r.paymentId, r.amountMinor, r.currency, r.description, r.returnUrl],
    );
    const { id } = (await one<{ id: string }>(
      this.#pool,
      `select id from fakebank.checkout where payment_id = $1`,
      [r.paymentId],
    )) as { id: string };
    return { ref: id, url: `/fake-bank/${id}` };
  }

  async getPayment(paymentId: string): Promise<PaymentReport> {
    const found = await one<Checkout>(
      this.#pool,
      `select * from fakebank.checkout where payment_id = $1`,
      [paymentId],
    );
    // Never opened at the bank: nothing was paid.
    if (!found) return { paymentId, status: 'open', amountMinor: 0, currency: 'GBP' };
    const status = { open: 'open', paid: 'succeeded', declined: 'failed', expired: 'failed' } as const;
    return {
      paymentId,
      status: status[found.status],
      amountMinor: found.amount_minor,
      currency: found.currency,
    };
  }

  async closeCheckout(paymentId: string): Promise<PaymentReport> {
    await this.#pool.query(
      `update fakebank.checkout set status = 'expired' where payment_id = $1 and status = 'open'`,
      [paymentId],
    );
    const report = await this.getPayment(paymentId);
    // Still "open" means that the page was never made, so nobody can have paid on it.
    return report.status === 'open' ? { ...report, status: 'failed' } : report;
  }

  async refund(r: RefundRequest): Promise<{ status: 'succeeded' | 'pending' }> {
    const client = await this.#pool.connect();
    try {
      await client.query('begin');
      const checkout = await one<Checkout>(
        client,
        `select * from fakebank.checkout where payment_id = $1 for update`,
        [r.paymentId],
      );
      if (checkout?.status !== 'paid') throw new Error('bank: this payment was never paid');
      const earlier = await rows<{ refund_id: string; amount_minor: number }>(
        client,
        `select refund_id, amount_minor from fakebank.refund where checkout_id = $1`,
        [checkout.id],
      );
      if (!earlier.some((e) => e.refund_id === r.refundId)) {
        const already = earlier.reduce((sum, e) => sum + e.amount_minor, 0);
        if (already + r.amountMinor > checkout.amount_minor)
          throw new Error('bank: the refund is larger than what is left of the payment');
        await client.query(
          `insert into fakebank.refund (refund_id, checkout_id, amount_minor) values ($1, $2, $3)`,
          [r.refundId, checkout.id, r.amountMinor],
        );
      }
      await client.query('commit');
      return { status: 'succeeded' };
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  readWebhook(headers: Headers, rawBody: string, now = new Date()): ProviderEvent {
    checkWebhook(this.#secret, headers.get(SIGNATURE_HEADER), rawBody, now);
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new BadWebhook('body is not JSON');
    }
    const parsed = EventBody.safeParse(json);
    if (!parsed.success) throw new BadWebhook('body has an unexpected shape');
    const { id, type, data } = parsed.data;
    return {
      id,
      type,
      paymentId: data.payment_id,
      amountMinor: data.amount,
      currency: data.currency,
    };
  }

  // ---- The bank's own side, used only by its pages and the job loop ----

  async checkout(id: string): Promise<Checkout | undefined> {
    return one<Checkout>(this.#pool, `select * from fakebank.checkout where id = $1`, [id]);
  }

  /** The customer presses a button on the bank's page. */
  async decide(id: string, choice: BankChoice): Promise<Checkout | undefined> {
    const paid = choice !== 'decline';
    const checkout = await one<Checkout>(
      this.#pool,
      `update fakebank.checkout set status = $2 where id = $1 and status = 'open' returning *`,
      [id, paid ? 'paid' : 'declined'],
    );
    if (!checkout) return this.checkout(id); // already decided; a second click changes nothing
    const event = (type: string) => {
      const eventId = `evt_${randomUUID()}`;
      const body = JSON.stringify({
        id: eventId,
        type,
        data: {
          payment_id: checkout.payment_id,
          amount: checkout.amount_minor,
          currency: checkout.currency,
        },
      });
      return { eventId, body };
    };
    const main = event(paid ? 'payment.succeeded' : 'payment.failed');
    const queue = async (e: { eventId: string; body: string }, delay = 0, lost = false) =>
      this.#pool.query(
        `insert into fakebank.delivery (event_id, body, send_at, lost)
         values ($1, $2, now() + make_interval(secs => $3), $4)`,
        [e.eventId, e.body, delay, lost],
      );
    await queue(main, 0, choice === 'approve_silent');
    if (choice === 'approve_twice') {
      await queue(main, 0);
      await queue(main, 5);
    }
    if (choice === 'approve_muddled') await queue(event('payment.failed'), 2);
    return checkout;
  }

  /** Sends webhooks that are due. A failed delivery is tried again later, up to eight times. */
  async deliverDue(): Promise<number> {
    const due = await rows<{ id: string; body: string; attempts: number }>(
      this.#pool,
      `update fakebank.delivery set attempts = attempts + 1,
              send_at = now() + make_interval(secs => 5 * power(3, least(attempts, 7))::int)
        where id in (select id from fakebank.delivery
                      where delivered_at is null and not lost and send_at <= now() and attempts < 8
                      order by id limit 20 for update skip locked)
        returning id, body, attempts`,
    );
    let delivered = 0;
    await Promise.all(
      due.map(async (d) => {
        try {
          const response = await fetch(new URL('/api/webhooks/fakebank', this.#siteUrl), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [SIGNATURE_HEADER]: signWebhook(this.#secret, d.body),
            },
            body: d.body,
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) throw new Error(`answered ${response.status}`);
          await this.#pool.query(`update fakebank.delivery set delivered_at = now() where id = $1`, [
            d.id,
          ]);
          delivered++;
        } catch (error) {
          console.warn('fake bank: webhook not delivered:', (error as Error).message);
        }
      }),
    );
    return delivered;
  }
}
