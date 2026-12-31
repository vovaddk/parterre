import { readableCode } from '../lib/codes.ts';
import { lockedNow, one, type Pool, pgCode, tx } from './db.ts';
import { checkSeatChoice } from './holds.ts';
import { lockPerformance, lockSeats, takenSeats } from './locks.ts';
import { claimForSale, issueTickets } from './payments/settle.ts';
import { Refusal } from './refusal.ts';
import { COUNTER_SALES_END_MINUTES_AFTER_START } from './rules.ts';

export interface CounterSale {
  performanceId: string;
  seatIds: number[];
  method: 'cash' | 'card';
  buyerName?: string | undefined;
  /** The total the cashier saw. If prices changed meanwhile, the sale stops. */
  expectedTotalMinor: number;
  staff: { id: string; login: string };
}

/** At the counter the money is taken first, so seats go from free to sold in one step. */
export async function sellAtCounter(pool: Pool, sale: CounterSale): Promise<{ orderId: string }> {
  const seatIds = checkSeatChoice(sale.seatIds);
  try {
    return await tx(pool, `staff:${sale.staff.login}`, async (c) => {
      const performance = await lockPerformance(c, sale.performanceId, 'share');
      const seats = await lockSeats(c, sale.performanceId, seatIds);
      if (seats.length !== seatIds.length)
        throw new Refusal('not_found', 'One of these seats does not exist.');
      const now = await lockedNow(c);
      if (performance.status !== 'on_sale')
        throw new Refusal('sales_closed', 'This performance has been cancelled.');
      if (now.getTime() > performance.starts_at.getTime() + COUNTER_SALES_END_MINUTES_AFTER_START * 60_000)
        throw new Refusal('sales_closed', 'Counter sales for this performance have ended.');
      const taken = await takenSeats(c, sale.performanceId, seatIds, now);
      if (taken.length > 0)
        throw new Refusal('seats_taken', 'One of these seats has just been taken.', taken);
      const total = seats.reduce((sum, s) => sum + s.price_minor, 0);
      if (total !== sale.expectedTotalMinor)
        throw new Refusal('invalid', 'The price has changed. Check the new total before taking money.');

      const { id: orderId } = (await one<{ id: string }>(
        c,
        `insert into sale_order (reference, performance_id, channel, status, buyer_name, total_minor,
                                 currency, closed_at, sold_by)
         values ($1, $2, 'counter', 'paid', $3, $4, (select currency from venue), $5, $6) returning id`,
        [readableCode(), sale.performanceId, sale.buyerName || null, total, now, sale.staff.id],
      )) as { id: string };
      const { id: paymentId } = (await one<{ id: string }>(
        c,
        `insert into payment (order_id, provider, method, status, amount_minor, received_minor, currency, finished_at)
         values ($1, 'counter', $2, 'succeeded', $3, $3, (select currency from venue), $4) returning id`,
        [orderId, sale.method, total, now],
      )) as { id: string };
      const sold = await claimForSale(c, sale.performanceId, orderId, seats, now);
      await issueTickets(c, orderId, paymentId, sale.performanceId, sold);
      return { orderId };
    });
  } catch (error) {
    if (pgCode(error) === '23P01')
      throw new Refusal('seats_taken', 'One of these seats has just been taken.');
    throw error;
  }
}
