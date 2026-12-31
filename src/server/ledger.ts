/** What the administrator reads: money that needs attention, takings, and the history. */
import { type Queryable, rows } from './db.ts';

export interface RefundInWork {
  id: string;
  order_id: string;
  reference: string;
  amount_minor: number;
  reason: string;
  status: 'requested' | 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  created_at: Date;
  at_counter: boolean;
}

export const refundsInWork = (q: Queryable): Promise<RefundInWork[]> =>
  rows<RefundInWork>(
    q,
    `select r.id, o.id as order_id, o.reference, r.amount_minor, r.reason, r.status, r.attempts, r.last_error, r.created_at,
            p.provider = 'counter' as at_counter
       from refund r join payment p on p.id = r.payment_id join sale_order o on o.id = p.order_id
      where r.status <> 'succeeded' order by (r.status = 'failed') desc, r.created_at limit 200`,
  );

export interface OwedAtCounter {
  order_id: string;
  reference: string;
  buyer_name: string | null;
  title: string;
  starts_at: Date;
  method: 'cash' | 'card';
  amount_minor: number;
}

/** Counter sales of cancelled performances whose money is still in the till. */
export const owedAtCounter = (q: Queryable): Promise<OwedAtCounter[]> =>
  rows<OwedAtCounter>(
    q,
    `select o.id as order_id, o.reference, o.buyer_name, d.title, f.starts_at, p.method, r.amount_minor
       from refund r join payment p on p.id = r.payment_id join sale_order o on o.id = p.order_id
       join performance f on f.id = o.performance_id join production d on d.id = f.production_id
      where p.provider = 'counter' and r.status = 'requested' order by f.starts_at, o.reference limit 300`,
  );

export interface StuckPayment {
  id: string;
  reference: string;
  amount_minor: number;
  checks: number;
  created_at: Date;
}

/** Payments that the bank has not decided on. Most of them are buyers who closed the bank's page. */
export const undecidedPayments = (q: Queryable): Promise<StuckPayment[]> =>
  rows<StuckPayment>(
    q,
    `select p.id, o.reference, p.amount_minor, p.checks, p.created_at
       from payment p join sale_order o on o.id = p.order_id
      where p.status = 'pending' and p.created_at < now() - interval '15 minutes' order by p.created_at desc limit 50`,
  );

export interface OddEvent {
  event_id: string;
  type: string;
  received_at: Date;
  outcome: string;
  amount: string | null;
}

/** Signed messages from the bank that the box office could not match with anything of its own. */
export const unmatchedEvents = (q: Queryable): Promise<OddEvent[]> =>
  rows<OddEvent>(
    q,
    `select event_id, type, received_at, outcome, payload #>> '{data,amount}' as amount from payment_event
      where outcome = 'unknown_payment' or (outcome = 'received' and received_at < now() - interval '1 minute')
      order by received_at desc limit 50`,
  );

export interface Takings {
  performance_id: string;
  title: string;
  starts_at: Date;
  tickets: number;
  online: number;
  card: number;
  cash: number;
  refunded: number;
}

/** Received and paid back, for performances that have not been over for more than a week. */
export const takings = (q: Queryable): Promise<Takings[]> =>
  rows<Takings>(
    q,
    `select p.id as performance_id, d.title, p.starts_at,
            (select count(*)::int from ticket t where t.performance_id = p.id and t.status = 'valid') as tickets,
            coalesce(m.online, 0) as online, coalesce(m.card, 0) as card, coalesce(m.cash, 0) as cash,
            coalesce(m.refunded, 0) as refunded
       from performance p join production d on d.id = p.production_id
       left join lateral (
         select sum(received_minor) filter (where method = 'online')::int as online,
                sum(received_minor) filter (where method = 'card')::int as card,
                sum(received_minor) filter (where method = 'cash')::int as cash,
                sum((select sum(amount_minor) from refund r where r.payment_id = y.id))::int as refunded
           from payment y join sale_order o on o.id = y.order_id
          where o.performance_id = p.id and y.status = 'succeeded') m on true
      where p.starts_at > now() - interval '7 days' order by p.starts_at limit 100`,
  );

export interface HistoryRow {
  id: string;
  at: Date;
  actor: string;
  table_name: string;
  row_key: string;
  op: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export const HISTORY_PAGE = 100;

export const readHistory = (
  q: Queryable,
  filter: { table?: string | undefined; key?: string | undefined; actor?: string | undefined; before?: number | undefined },
): Promise<HistoryRow[]> =>
  rows<HistoryRow>(
    q,
    `select id, at, actor, table_name, row_key, op, before, after from history
      where ($1::text is null or table_name = $1)
        and ($2::text is null or row_key = $2 or row_key like $2 || '/%'
             or coalesce(after, before) ->> 'performance_id' = $2)
        and ($3::text is null or actor = $3) and ($4::bigint is null or id < $4)
      order by id desc limit ${HISTORY_PAGE}`,
    [filter.table ?? null, filter.key ?? null, filter.actor ?? null, filter.before ?? null],
  );

/** The fields that differ. For a new row, every field that has a value. */
export function changes(row: Pick<HistoryRow, 'before' | 'after'>): { field: string; from?: string; to?: string }[] {
  const text = (v: unknown) => (v === null || v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v));
  const fields = Object.keys({ ...row.before, ...row.after }).filter((f) => f !== 'id');
  return fields.flatMap((field) => {
    const from = text(row.before?.[field]);
    const to = text(row.after?.[field]);
    if (from === to) return [];
    return [{ field, ...(from !== undefined && { from }), ...(to !== undefined && { to }) }];
  });
}
