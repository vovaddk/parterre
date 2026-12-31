import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { giveUpHold } from '../../src/server/holds.ts';
import { checkSilentPayments } from '../../src/server/jobs.ts';
import { startPayment } from '../../src/server/payments/checkout.ts';
import { BadWebhook } from '../../src/server/payments/provider.ts';
import { settlePayment } from '../../src/server/payments/settle.ts';
import { SIGNATURE_HEADER, signWebhook } from '../../src/server/payments/signature.ts';
import { receiveWebhook } from '../../src/server/payments/webhook.ts';
import { cancelPerformance, sendRefunds } from '../../src/server/refunds.ts';
import { auditDatabase, CLEAN, openWorld, SECRET } from './world.ts';

const world = await openWorld(12);
const { pool, owner, bank } = world;

const state = async (orderId: string) => {
  const { rows } = await owner.query(
    `select o.status,
       (select count(*)::int from ticket where order_id = o.id and status = 'valid') as tickets,
       (select coalesce(json_agg(r.reason || ' ' || r.amount_minor order by r.created_at), '[]') from refund r
          join payment p on p.id = r.payment_id where p.order_id = o.id) as refunds
       from sale_order o where id = $1`,
    [orderId],
  );
  return rows[0];
};

const event = (paymentId: string, type = 'payment.succeeded', amount = 1200, id = `evt_${randomUUID()}`) =>
  JSON.stringify({ id, type, data: { payment_id: paymentId, amount, currency: 'GBP' } });
const send = (body: string, header = signWebhook(SECRET, body)) =>
  receiveWebhook(pool, bank, new Headers({ [SIGNATURE_HEADER]: header }), body);

/** An order for one seat at £12, and its payment. */
async function order(performance: string, seat = 246) {
  const { orderId, token } = await world.hold(performance, [seat]);
  return { orderId, token, paymentId: await world.payAtBank(orderId) };
}

describe('webhooks', () => {
  test('in time: tickets', async () => {
    const o = await order(await world.performance());
    expect(await send(event(o.paymentId))).toBe('tickets_issued');
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('the same event twenty times at once: one ticket', async () => {
    const o = await order(await world.performance());
    const body = event(o.paymentId);
    const answers = await Promise.all(Array.from({ length: 20 }, () => send(body)));
    expect(answers.filter((a) => a === 'tickets_issued')).toHaveLength(1);
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('different events, the return page and the job, all at once: one ticket', async () => {
    const o = await order(await world.performance());
    await owner.query(`update payment set next_check_at = now() where id = $1`, [o.paymentId]);
    await Promise.all([
      ...Array.from({ length: 8 }, () => send(event(o.paymentId))),
      settlePayment(pool, { paymentId: o.paymentId, status: 'succeeded', amountMinor: 1200, currency: 'GBP' }, 'bank'),
      checkSilentPayments(pool, bank),
    ]);
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('reordered: "failed" after "succeeded" changes nothing', async () => {
    const o = await order(await world.performance());
    await send(event(o.paymentId));
    expect(await send(event(o.paymentId, 'payment.failed'))).toBe('already_recorded');
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('reordered: "succeeded" after "failed" still gives the ticket', async () => {
    const o = await order(await world.performance());
    expect(await send(event(o.paymentId, 'payment.failed'))).toBe('failure_recorded');
    expect(await send(event(o.paymentId))).toBe('tickets_issued');
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('lost: the job asks the bank', async () => {
    const o = await order(await world.performance());
    await owner.query(`update payment set next_check_at = now() where id = $1`, [o.paymentId]);
    expect(await checkSilentPayments(pool, bank)).toBe(1);
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('lost after a "failed" that came too early: the job asks the bank once more', async () => {
    const o = await order(await world.performance());
    await send(event(o.paymentId, 'payment.failed'));
    await owner.query(`update payment set next_check_at = now() where id = $1`, [o.paymentId]);
    expect(await checkSilentPayments(pool, bank)).toBe(1);
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('once the bank itself has said "failed", it is not asked again', async () => {
    const { orderId } = await world.hold(await world.performance(), [246]);
    const paymentId = await world.payAtBank(orderId, 'decline');
    for (let i = 0; i < 2; i++) {
      await owner.query(`update payment set next_check_at = least(next_check_at, now()) where id = $1 and next_check_at <> 'infinity'`, [paymentId]);
      await checkSilentPayments(pool, bank);
    }
    const { rows } = await owner.query(`select status, checks from payment where id = $1`, [paymentId]);
    expect(rows).toEqual([{ status: 'failed', checks: 1 }]);
  });

  test('undecided for three days: the bank closes the page, so no money can come unnoticed', async () => {
    const { orderId } = await world.hold(await world.performance(), [246]);
    const url = await startPayment(pool, bank, orderId, { name: 'Wren', email: 'wren@example.com' }, 'http://localhost');
    const checkout = url.split('/').pop() as string;
    const askAt = async (checks: number) => {
      await owner.query(`update payment set next_check_at = now(), checks = $2 where order_id = $1`, [orderId, checks]);
      await checkSilentPayments(pool, bank);
      return (await owner.query(`select status from payment where order_id = $1`, [orderId])).rows[0].status;
    };
    expect(await askAt(3)).toBe('pending');
    expect(await askAt(15)).toBe('failed');
    expect(await bank.decide(checkout, 'approve_silent')).toMatchObject({ status: 'expired' });
  });

  test('approved after every earlier question, and the webhook lost: the last question finds it', async () => {
    const o = await order(await world.performance());
    await owner.query(`update payment set next_check_at = now(), checks = 40 where id = $1`, [o.paymentId]);
    expect(await checkSilentPayments(pool, bank)).toBe(1);
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('a payment we do not know is recorded and does not fail', async () => {
    const body = event(randomUUID());
    expect(await send(body)).toBe('unknown_payment');
    const { rows } = await owner.query(`select outcome from payment_event where event_id = $1`, [JSON.parse(body).id]);
    expect(rows).toEqual([{ outcome: 'unknown_payment' }]);
  });

  test('an event stored before a crash is acted on when it comes again', async () => {
    const o = await order(await world.performance());
    const body = event(o.paymentId);
    await owner.query(`insert into payment_event (provider, event_id, type, payload) values ('fakebank', $1, 'payment.succeeded', $2)`, [JSON.parse(body).id, body]);
    expect(await send(body)).toBe('tickets_issued');
    expect(await send(body)).toBe('repeated_event');
  });

  test('forged, changed, old and malformed messages are refused and leave no trace', async () => {
    const o = await order(await world.performance());
    const body = event(o.paymentId);
    const old = new Date(Date.now() - 6 * 60_000);
    const bad: [string, string][] = [
      [body, signWebhook('another-secret', body)],
      [body.replace('1200', '1'), signWebhook(SECRET, body)],
      [body, signWebhook(SECRET, body, old)],
      [body, 't=1,v1=00'],
      [body, ''],
      ['{', signWebhook(SECRET, '{')],
      ['{"id":"x"}', signWebhook(SECRET, '{"id":"x"}')],
    ];
    for (const [b, header] of bad) await expect(send(b, header)).rejects.toBeInstanceOf(BadWebhook);
    expect((await state(o.orderId)).status).toBe('held');
    const { rows } = await owner.query(`select 1 from payment_event where event_id = $1`, [JSON.parse(body).id]);
    expect(rows).toHaveLength(0);
  });
});

describe('money that arrives late or wrong', () => {
  test('hold ran out, seat still free: the buyer gets the ticket', async () => {
    const o = await order(await world.performance());
    await world.age(o.orderId, 30);
    expect(await send(event(o.paymentId))).toBe('tickets_issued');
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('hold ran out, seat sold to someone else: a full refund, and the other buyer keeps the seat', async () => {
    const performance = await world.performance();
    const late = await order(performance);
    await world.age(late.orderId, 30);
    const quick = await order(performance);
    expect(await send(event(quick.paymentId))).toBe('tickets_issued');
    expect(await send(event(late.paymentId))).toBe('refund:seats_gone');
    expect(await state(late.orderId)).toMatchObject({ tickets: 0, refunds: ['seats_gone 1200'] });
    expect(await state(quick.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: [] });
  });

  test('hold ran out, one of two seats gone: no half orders', async () => {
    const performance = await world.performance();
    const late = await world.hold(performance, [245, 246]);
    const paymentId = await world.payAtBank(late.orderId);
    await world.age(late.orderId, 30);
    await world.hold(performance, [246]);
    expect(await send(event(paymentId, 'payment.succeeded', 2400))).toBe('refund:seats_gone');
    await world.hold(performance, [245]); // the other seat is free again
  });

  test('late payment races with new buyers for the same seat', async () => {
    for (let round = 0; round < 5; round++) {
      const performance = await world.performance();
      const late = await order(performance);
      await world.age(late.orderId, 30);
      const [settled, ...buyers] = await Promise.allSettled([
        send(event(late.paymentId)),
        ...Array.from({ length: 8 }, () => world.hold(performance, [246])),
      ]);
      const seatsWon = buyers.filter((b) => b.status === 'fulfilled').length;
      expect(settled?.status).toBe('fulfilled');
      const got = (settled as PromiseFulfilledResult<string>).value;
      expect([got, seatsWon]).toEqual(got === 'tickets_issued' ? ['tickets_issued', 0] : ['refund:seats_gone', 1]);
    }
  });

  test('paid twice: one set of tickets, the second payment goes back', async () => {
    const o = await order(await world.performance());
    await send(event(o.paymentId, 'payment.failed')); // the first attempt looked lost, so the buyer tries again
    const second = await world.payAtBank(o.orderId);
    expect(second).not.toBe(o.paymentId);
    expect(await send(event(second))).toBe('tickets_issued');
    expect(await send(event(o.paymentId))).toBe('refund:duplicate_payment');
    expect(await state(o.orderId)).toEqual({ status: 'paid', tickets: 1, refunds: ['duplicate_payment 1200'] });
  });

  test('a different amount is returned, not turned into tickets', async () => {
    const o = await order(await world.performance());
    expect(await send(event(o.paymentId, 'payment.succeeded', 1))).toBe('refund:amount_mismatch');
    expect(await state(o.orderId)).toEqual({ status: 'held', tickets: 0, refunds: ['amount_mismatch 1'] });
  });

  test('paid after giving the order up', async () => {
    const o = await order(await world.performance());
    await giveUpHold(pool, o.orderId);
    expect(await send(event(o.paymentId))).toBe('refund:order_given_up');
  });

  test('paid after the performance was cancelled', async () => {
    const performance = await world.performance();
    const o = await order(performance);
    await cancelPerformance(pool, performance, 'Flood', world.admin);
    expect(await send(event(o.paymentId))).toBe('refund:performance_cancelled');
    expect(await state(o.orderId)).toMatchObject({ status: 'released', tickets: 0 });
  });

  test('paid after the performance began', async () => {
    const performance = await world.performance();
    const o = await order(performance);
    await world.age(o.orderId, 30);
    await owner.query(`update performance set starts_at = now() - interval '1 minute' where id = $1`, [performance]);
    expect(await send(event(o.paymentId))).toBe('refund:performance_started');
  });

  test('two clicks on "pay" open one payment', async () => {
    const { orderId } = await world.hold(await world.performance(), [1]);
    const buyer = { name: 'Wren', email: 'wren@example.com' };
    const urls = await Promise.all(
      Array.from({ length: 6 }, () => startPayment(pool, bank, orderId, buyer, 'http://localhost')),
    );
    expect(new Set(urls).size).toBe(1);
  });

  test('payment cannot start after the hold has ended', async () => {
    const { orderId } = await world.hold(await world.performance(), [1]);
    await world.age(orderId, 11);
    await expect(
      startPayment(pool, bank, orderId, { name: 'W', email: 'w@example.com' }, 'http://localhost'),
    ).rejects.toMatchObject({ code: 'hold_ended' });
  });
});

describe('sending refunds', () => {
  test('the bank pays each refund once, however often it is asked', async () => {
    await sendRefunds(pool, bank);
    await sendRefunds(pool, bank);
    const o = await order(await world.performance());
    await giveUpHold(pool, o.orderId);
    await send(event(o.paymentId));
    // The process dies after the bank has paid and before we wrote it down.
    const { rows } = await owner.query(`select id from refund where payment_id = $1`, [o.paymentId]);
    const refundId = rows[0].id;
    await bank.refund({ refundId, paymentId: o.paymentId, amountMinor: 1200, currency: 'GBP' });
    await sendRefunds(pool, bank);
    const books = await owner.query(`select count(*)::int as n, sum(amount_minor)::int as total from fakebank.refund where refund_id = $1`, [refundId]);
    expect(books.rows[0]).toEqual({ n: 1, total: 1200 });
    const ours = await owner.query(`select status from refund where id = $1`, [refundId]);
    expect(ours.rows[0].status).toBe('succeeded');
  });

  test('a refund the bank turns down is kept, tried again and finally shown as failed', async () => {
    const o = await order(await world.performance());
    await giveUpHold(pool, o.orderId);
    await send(event(o.paymentId));
    const broken = Object.assign(Object.create(bank), {
      name: bank.name,
      refund: () => Promise.reject(new Error('bank is closed')),
    });
    for (let i = 0; i < 8; i++) {
      await owner.query(`update refund set next_attempt_at = now() where payment_id = $1`, [o.paymentId]);
      await sendRefunds(pool, broken);
    }
    const { rows } = await owner.query(`select status, attempts, last_error from refund where payment_id = $1`, [o.paymentId]);
    expect(rows).toEqual([{ status: 'failed', attempts: 8, last_error: 'bank is closed' }]);
  });
});

test('after everything above the books balance', async () => {
  expect(await auditDatabase(owner)).toEqual(CLEAN);
});
