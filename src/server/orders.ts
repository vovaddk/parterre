import { normaliseCode } from '../lib/number.ts';
import { one, type Queryable, rows } from './db.ts';

export interface OrderSeat {
  seat_id: number;
  section: string;
  row_label: string;
  number: number;
  step_free: boolean;
  price_minor: number;
}

/** The seats an order asked for, whatever has become of them since. */
export const orderSeats = (q: Queryable, orderId: string): Promise<OrderSeat[]> =>
  rows<OrderSeat>(
    q,
    `select distinct on (s.id) s.id as seat_id, s.section, s.row_label, s.number, s.step_free, k.price_minor
       from claim k join seat s on s.id = k.seat_id where k.order_id = $1 order by s.id, lower(k.during) desc`,
    [orderId],
  );

export interface OrderTicket {
  id: string;
  number: string;
  seat_id: number;
  section: string;
  row_label: string;
  seat_number: number;
  price_minor: number;
  status: 'valid' | 'void';
  void_reason: string | null;
  used: boolean;
}

export const orderTickets = (q: Queryable, orderId: string): Promise<OrderTicket[]> =>
  rows<OrderTicket>(
    q,
    `select t.id, t.number, t.seat_id, s.section, s.row_label, s.number as seat_number, t.price_minor, t.status,
            t.void_reason, exists (select 1 from door_scan d where d.ticket_id = t.id and d.let_in and d.evening = p.starts_at) as used
       from ticket t join seat s on s.id = t.seat_id join performance p on p.id = t.performance_id where t.order_id = $1 order by s.id`,
    [orderId],
  );

export interface OrderRefund {
  id: string;
  amount_minor: number;
  reason: string;
  status: 'requested' | 'sent' | 'succeeded' | 'failed';
  created_at: Date;
  /** Paid at the counter, so the money goes back there and not through the bank. */
  at_counter: boolean;
}

export const orderRefunds = (q: Queryable, orderId: string): Promise<OrderRefund[]> =>
  rows<OrderRefund>(
    q,
    `select r.id, r.amount_minor, r.reason, r.status, r.created_at, p.provider = 'counter' as at_counter
       from refund r join payment p on p.id = r.payment_id where p.order_id = $1 order by r.created_at`,
    [orderId],
  );

export const paidBy = async (q: Queryable, orderId: string): Promise<'online' | 'cash' | 'card'> =>
  (await one<{ method: 'online' | 'cash' | 'card' }>(
    q,
    `select method from payment where order_id = $1 and status = 'succeeded' order by created_at limit 1`,
    [orderId],
  ))?.method ?? 'online';

export const lastPayment = (q: Queryable, orderId: string) =>
  one<{ id: string; status: 'pending' | 'succeeded' | 'failed'; created_at: Date }>(
    q,
    `select id, status, created_at from payment where order_id = $1 order by created_at desc limit 1`,
    [orderId],
  );

export interface FoundOrder {
  id: string;
  reference: string;
  status: string;
  channel: string;
  buyer_name: string | null;
  buyer_email: string | null;
  total_minor: number;
  title: string;
  starts_at: Date;
  created_at: Date;
}

/** Search for the counter: order reference, ticket number, name or email. */
export function findOrders(q: Queryable, typed: string): Promise<FoundOrder[]> {
  const text = typed.trim().slice(0, 100);
  if (text.length < 2) return Promise.resolve([]);
  const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  return rows<FoundOrder>(
    q,
    `select o.id, o.reference, o.status, o.channel, o.buyer_name, o.buyer_email, o.total_minor,
            d.title, p.starts_at, o.created_at
       from sale_order o join performance p on p.id = o.performance_id
       join production d on d.id = p.production_id
      where o.reference = $1 or o.buyer_name ilike $2 or o.buyer_email ilike $2
         or exists (select 1 from ticket t where t.order_id = o.id and t.number = $1)
      order by o.created_at desc limit 25`,
    [normaliseCode(text), like],
  );
}
