import { type ActionAPIContext, ActionError, defineAction } from 'astro:actions';
import { z } from 'astro/zod';
import { line } from '../lib/line.ts';
import { formatMoney, parseMoney } from '../lib/money.ts';
import { instantsAt } from '../lib/time.ts';
import { bank, pool, siteUrl, visitorKey } from '../server/app.ts';
import { logIn } from '../server/auth.ts';
import { sellAtCounter } from '../server/counter.ts';
import { answer, requireStaff } from '../server/guard.ts';
import { bestSeats, findOrderByToken, giveUpHold, holdSeats } from '../server/holds.ts';
import type { OrderRow } from '../server/locks.ts';
import { orderTickets, paidBy } from '../server/orders.ts';
import { startPayment } from '../server/payments/checkout.ts';
import { BANK_CHOICES, type BankChoice } from '../server/payments/fake-bank.ts';
import {
  createPerformance,
  getVenue,
  movePerformance,
  setBlocked,
  setPrices,
} from '../server/performances.ts';
import { HOME } from '../server/permissions.ts';
import { cancelPerformance, handBack, refundTickets, retryRefund } from '../server/refunds.ts';
import { Refusal } from '../server/refusal.ts';
import { MAX_SEATS_PER_ORDER } from '../server/rules.ts';
import { isRunning, rememberedOrders, rememberOrder } from '../server/visitor.ts';

const seatIds = z.array(z.number().int().positive()).max(300);
const token = z.string().length(32);
// Astro passes an empty field as undefined to an optional input, and as null to one with a default.
const note = line(300).optional();

async function orderOf(value: string): Promise<OrderRow> {
  const order = await findOrderByToken(pool, value);
  if (!order) throw new Refusal('not_found', 'There is no such order.');
  return order;
}

/** Reads a local time typed by the administrator. */
async function readStart(local: string, repeated: 'ask' | 'first' | 'second'): Promise<Date> {
  const { time_zone } = await getVenue(pool);
  const found = instantsAt(local.slice(0, 16), time_zone);
  if (found.length === 0)
    throw new Refusal(
      'invalid',
      'That time does not exist at the theatre. Check the date; if it is the night the clocks go forward, one hour is skipped.',
    );
  if (found.length === 2 && repeated === 'ask')
    throw new Refusal('invalid', 'The clocks go back that night and this time happens twice. Say which one you mean.');
  return found[repeated === 'second' ? found.length - 1 : 0] as Date;
}

function readPrices(typed: Record<string, string>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(typed).map(([zone, text]) => {
      const pence = parseMoney(text);
      if (!pence || pence > 100_000)
        throw new Refusal('invalid', `The price of zone ${zone} should look like 12 or 12.50, up to £1000.`);
      return [zone, pence];
    }),
  );
}
/** Visitors see a change of the programme at once and not after the cache has run out. */
const programmeChanged = (context: ActionAPIContext) => context.cache.invalidate({ tags: ['programme'] });
const priceFields = { A: z.string(), B: z.string(), C: z.string(), D: z.string() };
const startFields = { startsAt: z.string(), repeated: z.enum(['ask', 'first', 'second']).default('ask') };

export const server = {
  /** Holds the seats that were ticked, or with the other button the best ones together. */
  hold: defineAction({
    accept: 'form',
    input: z.object({
      performance: z.uuid(),
      seat: seatIds,
      count: z.number().int().min(1).max(MAX_SEATS_PER_ORDER).optional(),
      zone: z.enum(['any', 'A', 'B', 'C', 'D']).default('any'),
      pick: z.literal('best').optional(),
    }),
    handler: (input, context) =>
      answer(async () => {
        let seats = input.seat;
        if (input.pick) {
          if (!input.count) throw new Refusal('invalid', 'Say how many seats you need.');
          seats = await bestSeats(pool, input.performance, input.count, input.zone === 'any' ? undefined : input.zone);
          if (seats.length === 0)
            throw new Refusal(
              'seats_taken',
              `There are no ${input.count} free seats next to each other there. Try another zone, or fewer seats at a time.`,
            );
        }
        const earlier = (await rememberedOrders(pool, context.cookies)).find(
          ({ order }) => order.performance_id === input.performance && isRunning(order),
        );
        const hold = await holdSeats(pool, {
          performanceId: input.performance,
          seatIds: seats,
          addressKey: visitorKey(context),
          replacesToken: earlier?.token,
        });
        rememberOrder(context.cookies, hold.token);
        return { token: hold.token };
      }),
  }),

  pay: defineAction({
    accept: 'form',
    input: z.object({
      token,
      name: z.string({ error: 'Enter the name for the tickets.' }).pipe(line(100).min(1, 'Enter the name for the tickets.')),
      email: z.email('Enter an email address like name@example.com.').max(200),
    }),
    handler: (input, context) =>
      answer(async () => {
        const order = await orderOf(input.token);
        // The bank is told the order's number and not its link, because the link opens the tickets.
        // The way back goes through the cookie, so the browser must know this order.
        rememberOrder(context.cookies, input.token);
        const url = await startPayment(pool, bank, order.id, input, new URL(`/orders/back/${order.reference}`, siteUrl).href);
        return { url };
      }),
  }),

  giveUp: defineAction({
    accept: 'form',
    input: z.object({ token }),
    handler: (input) =>
      answer(async () => {
        const order = await orderOf(input.token);
        await giveUpHold(pool, order.id);
        return { performance: order.performance_id };
      }),
  }),

  /** For buyers of a performance that was moved. */
  refundMoved: defineAction({
    accept: 'form',
    input: z.object({ token }),
    handler: (input) =>
      answer(async () => {
        const order = await orderOf(input.token);
        const tickets = (await orderTickets(pool, order.id)).filter((t) => t.status === 'valid');
        return {
          refunded: await refundTickets(pool, { orderId: order.id, ticketIds: tickets.map((t) => t.id), by: { kind: 'buyer' } }),
        };
      }),
  }),

  /** A button on the pretend bank's page. */
  bankDecision: defineAction({
    accept: 'form',
    input: z.object({
      checkout: line(60),
      choice: z.enum(Object.keys(BANK_CHOICES) as [BankChoice, ...BankChoice[]]),
    }),
    handler: (input) =>
      answer(async () => {
        const checkout = await bank.decide(input.checkout, input.choice);
        if (!checkout) throw new Refusal('not_found', 'The bank does not know this payment.');
        // The bank does not wait for the shop: the customer goes back while the webhook is on its way.
        void bank.deliverDue();
        return { returnUrl: checkout.return_url };
      }),
  }),

  staff: {
    logIn: defineAction({
      accept: 'form',
      input: z.object({ login: line(100), password: z.string().max(300), next: z.string().max(300).optional() }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await logIn(pool, input.login, input.password, visitorKey(context));
          if (staff === 'too_many')
            throw new ActionError({ code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Wait 15 minutes and try again.' });
          if (staff === 'wrong')
            throw new ActionError({ code: 'UNAUTHORIZED', message: 'This login and password do not match.' });
          await context.session?.regenerate();
          context.session?.set('staffId', staff.id);
          const local = /^\/(staff|door)(\/[\w/-]*)?$/.test(input.next ?? '') ? (input.next as string) : HOME[staff.role];
          return { next: local };
        }),
    }),
    logOut: defineAction({
      accept: 'form',
      handler: async (_input, context) => {
        context.session?.destroy();
        return { done: true };
      },
    }),

    sell: defineAction({
      accept: 'form',
      input: z.object({
        performance: z.uuid(),
        seat: seatIds,
        method: z.enum(['cash', 'card']),
        total: z.number().int().positive(),
        name: line(100).optional(),
      }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'counter.sell');
          return sellAtCounter(pool, {
            performanceId: input.performance,
            seatIds: input.seat,
            method: input.method,
            expectedTotalMinor: input.total,
            buyerName: input.name,
            staff,
          });
        }),
    }),
    refund: defineAction({
      accept: 'form',
      input: z.object({ order: z.uuid(), ticket: z.array(z.uuid()).max(20) }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'counter.refund');
          const refunded = await refundTickets(pool, {
            orderId: input.order,
            ticketIds: input.ticket,
            by: { kind: 'staff', id: staff.id, login: staff.login },
          });
          const next = {
            cash: 'Hand the cash back now.',
            card: 'Return it on the card terminal now.',
            online: 'The bank will send it back to the buyer.',
          }[await paidBy(pool, input.order)];
          return { message: `${formatMoney(refunded)} refunded. ${next}` };
        }),
    }),
    handBack: defineAction({
      accept: 'form',
      input: z.object({ refund: z.uuid() }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'counter.refund');
          const { amountMinor } = await handBack(pool, input.refund, staff);
          return { message: `${formatMoney(amountMinor)} handed back.` };
        }),
    }),

    create: defineAction({
      accept: 'form',
      input: z.object({ production: line(80), ...startFields, ...priceFields }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'performance.manage');
          const { A, B, C, D } = input;
          const id = await createPerformance(
              pool,
              {
                productionId: input.production,
                startsAt: await readStart(input.startsAt, input.repeated),
                prices: readPrices({ A, B, C, D }),
              },
              staff,
            );
          await programmeChanged(context);
          return { id };
        }),
    }),
    move: defineAction({
      accept: 'form',
      input: z.object({ performance: z.uuid(), ...startFields, note }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'performance.manage');
          await movePerformance(pool, input.performance, await readStart(input.startsAt, input.repeated), input.note ?? '', staff);
          await programmeChanged(context);
          return { message: 'The performance has been moved.' };
        }),
    }),
    cancel: defineAction({
      accept: 'form',
      input: z.object({ performance: z.uuid(), note, sure: z.boolean() }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'performance.manage');
          if (!input.sure) throw new Refusal('invalid', 'Tick the box to confirm. Cancelling cannot be undone.');
          const done = await cancelPerformance(pool, input.performance, input.note ?? '', staff);
          await programmeChanged(context);
          const till = done.atCounterMinor
            ? ` ${formatMoney(done.atCounterMinor)} was paid at the counter and waits for its buyers at the box office.`
            : '';
          return { message: `Cancelled. ${done.tickets} tickets are void. Money paid online is on its way back.${till}` };
        }),
    }),
    prices: defineAction({
      accept: 'form',
      input: z.object({ performance: z.uuid(), ...priceFields }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'performance.manage');
          const { A, B, C, D } = input;
          await setPrices(pool, input.performance, readPrices({ A, B, C, D }), staff);
          await programmeChanged(context);
          return { message: 'New prices are in effect for seats chosen from now on.' };
        }),
    }),
    block: defineAction({
      accept: 'form',
      input: z.object({ performance: z.uuid(), seat: seatIds, do: z.enum(['block', 'unblock']), note }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'performance.manage');
          const n = await setBlocked(pool, input.performance, input.seat, input.do === 'block', input.note ?? '', staff);
          await programmeChanged(context);
          const seats = n === 1 ? '1 seat is' : `${n} seats are`;
          return { message: input.do === 'block' ? `${seats} now off sale.` : `${seats} on sale again.` };
        }),
    }),
    retryRefund: defineAction({
      accept: 'form',
      input: z.object({ refund: z.uuid() }),
      handler: (input, context) =>
        answer(async () => {
          const staff = await requireStaff(context, 'money.review');
          await retryRefund(pool, input.refund, staff.login);
          return { message: 'The refund will be sent again in a few seconds.' };
        }),
    }),
  },
};
