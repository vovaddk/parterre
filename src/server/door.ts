import { z } from 'zod';
import { line } from '../lib/line.ts';
import { one, type Pool, type Queryable, rows, tx } from './db.ts';

export interface DoorList {
  performanceId: string;
  title: string;
  startsAt: string;
  /** The theatre's zone: the phone may be set to another one. */
  timeZone: string;
  cancelled: boolean;
  madeAt: string;
  /** Ticket id, printed number, seat, 1 when valid, first admission anywhere. No names. */
  tickets: [id: string, number: string, seat: string, valid: 0 | 1, usedAt: string | null][];
}

export async function doorList(q: Queryable, performanceId: string): Promise<DoorList | undefined> {
  const p = await one<{ title: string; starts_at: Date; status: string; now: Date; time_zone: string }>(
    q,
    `select d.title, p.starts_at, p.status, clock_timestamp() as now, (select time_zone from venue)
       from performance p join production d on d.id = p.production_id where p.id = $1`,
    [performanceId],
  );
  if (!p) return undefined;
  const tickets = await rows<{
    id: string;
    number: string;
    seat: string;
    status: string;
    used_at: Date | null;
  }>(
    q,
    `select t.id, t.number, s.section || ' ' || s.row_label || s.number as seat, t.status,
            (select min(scanned_at) from door_scan where ticket_id = t.id and let_in and evening = $2) as used_at
       from ticket t join seat s on s.id = t.seat_id where t.performance_id = $1 order by t.number`,
    [performanceId, p.starts_at],
  );
  return {
    performanceId,
    title: p.title,
    startsAt: p.starts_at.toISOString(),
    timeZone: p.time_zone,
    cancelled: p.status === 'cancelled',
    madeAt: p.now.toISOString(),
    tickets: tickets.map((t) => [
      t.id,
      t.number,
      t.seat,
      t.status === 'valid' ? 1 : 0,
      t.used_at?.toISOString() ?? null,
    ]),
  };
}

export const ScanBatch = z.object({
  deviceId: z.uuid(),
  deviceName: line(40).min(1),
  /** The phone's clock at the moment of sending. The server compares it with its own. */
  sentAt: z.iso.datetime(),
  scans: z
    .array(
      z.object({
        id: z.uuid(),
        ticketId: z.uuid(),
        performanceId: z.uuid(),
        scannedAt: z.iso.datetime(),
        /** True when the phone has already let the guest in without asking the server. */
        letIn: z.boolean(),
      }),
    )
    .min(1)
    .max(100),
});
export type ScanBatch = z.infer<typeof ScanBatch>;

export interface ScanAnswer {
  id: string;
  result: 'admitted' | 'already_used' | 'void_ticket' | 'unknown_ticket';
  /** For already_used: where and when the ticket was first let in. */
  first?: { device: string; at: string; seat: string } | undefined;
}

/**
 * Records scans from one phone. A scan that let somebody in is never refused:
 * it has already happened. It is stored with the result that it should have had.
 */
export async function recordScans(
  pool: Pool,
  batch: ScanBatch,
  staff: { id: string; login: string },
): Promise<ScanAnswer[]> {
  const skew = Math.max(
    -2_000_000_000,
    Math.min(2_000_000_000, new Date(batch.sentAt).getTime() - Date.now()),
  );
  const answers: ScanAnswer[] = [];
  for (const scan of batch.scans)
    answers.push(
      await tx(pool, `staff:${staff.login}`, async (c): Promise<ScanAnswer> => {
        // The performance first, as everywhere (see locks.ts). It cannot be moved or cancelled meanwhile.
        const performance = await one<{ starts_at: Date; moved_from: Date | null; moved_at: Date | null }>(
          c,
          `select starts_at, moved_from, moved_at from performance where id = $1 for share`,
          [scan.performanceId],
        );
        if (!performance) return { id: scan.id, result: 'unknown_ticket' };
        // A phone without a connection may send scans after the performance has been moved.
        // They belong to the evening that was called off, not to the new one.
        const scannedAt = new Date(scan.scannedAt).getTime() - skew;
        const evening =
          performance.moved_at && performance.moved_from && scannedAt < performance.moved_at.getTime()
            ? performance.moved_from
            : performance.starts_at;
        // The ticket row is the lock: two phones asking about one ticket take turns.
        const ticket = await one<{ status: string }>(
          c,
          `select status from ticket where id = $1 and performance_id = $2 for update`,
          [scan.ticketId, scan.performanceId],
        );
        if (!ticket) return { id: scan.id, result: 'unknown_ticket' };

        const known = await one<{ result: ScanAnswer['result']; ticket_id: string; device_id: string; evening: Date }>(
          c,
          `select result, ticket_id, device_id, evening from door_scan where id = $1`,
          [scan.id],
        );
        let result: ScanAnswer['result'];
        let counted = evening;
        if (known) {
          if (known.ticket_id !== scan.ticketId || known.device_id !== batch.deviceId)
            return { id: scan.id, result: 'unknown_ticket' };
          result = known.result;
          counted = known.evening;
          // The server's "no" was lost on the way and the phone, on its own, said yes.
          if (scan.letIn)
            await c.query(
              `update door_scan set let_in = true, offline = true where id = $1 and not let_in`,
              [scan.id],
            );
        } else {
          const admitted = await one(
            c,
            `select 1 from door_scan where ticket_id = $1 and evening = $2 and result = 'admitted'`,
            [scan.ticketId, evening],
          );
          result = ticket.status === 'void' ? 'void_ticket' : admitted ? 'already_used' : 'admitted';
          await c.query(
            `insert into door_scan (id, ticket_id, performance_id, device_id, device_name, staff_id,
                                    scanned_at, clock_skew_ms, offline, result, let_in, evening)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [
              scan.id,
              scan.ticketId,
              scan.performanceId,
              batch.deviceId,
              batch.deviceName,
              staff.id,
              scan.scannedAt,
              Math.round(skew),
              scan.letIn,
              result,
              scan.letIn || result === 'admitted',
              evening,
            ],
          );
        }
        if (result !== 'already_used') return { id: scan.id, result };
        const first = await one<{ device: string; at: Date; seat: string }>(
          c,
          `select d.device_name as device, d.scanned_at as at, s.section || ' ' || s.row_label || s.number as seat
             from door_scan d join ticket t on t.id = d.ticket_id join seat s on s.id = t.seat_id
            where d.ticket_id = $1 and d.evening = $2 and d.result = 'admitted'`,
          [scan.ticketId, counted],
        );
        return {
          id: scan.id,
          result,
          first: first && { device: first.device, at: first.at.toISOString(), seat: first.seat },
        };
      }),
    );
  return answers;
}

export interface Conflict {
  ticket_id: string;
  number: string;
  seat: string;
  performance_id: string;
  title: string;
  starts_at: Date;
  status: 'valid' | 'void';
  void_reason: string | null;
  voided_at: Date | null;
  scans: {
    device: string;
    by: string;
    at: string;
    received: string;
    skew_ms: number;
    offline: boolean;
    result: string;
  }[];
}

/** Tickets that let in more people than they should have. */
export const listConflicts = (q: Queryable, performanceId?: string): Promise<Conflict[]> =>
  rows<Conflict>(
    q,
    `select t.id as ticket_id, t.number, s.section || ' ' || s.row_label || s.number as seat,
            t.performance_id, d.title, k.evening as starts_at, t.status, t.void_reason, t.voided_at,
            json_agg(json_build_object('device', k.device_name, 'by', w.name, 'at', k.scanned_at,
                       'received', k.received_at, 'skew_ms', k.clock_skew_ms, 'offline', k.offline,
                       'result', k.result) order by k.received_at) as scans
       from ticket t join seat s on s.id = t.seat_id
       join performance p on p.id = t.performance_id join production d on d.id = p.production_id
       join door_scan k on k.ticket_id = t.id and k.let_in join staff w on w.id = k.staff_id
      where $1::uuid is null or t.performance_id = $1
      group by t.id, s.id, k.evening, d.id
     having bool_or(k.result <> 'admitted')
      order by k.evening desc, t.number limit 200`,
    [performanceId ?? null],
  );
