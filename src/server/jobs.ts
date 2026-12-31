import { type Pool, rows, tx } from './db.ts';
import { markExpiredHolds } from './holds.ts';
import { checkPayment } from './payments/checkout.ts';
import type { PaymentProvider } from './payments/provider.ts';
import { sendRefunds } from './refunds.ts';

/** Less and less often, this many questions take about three days. */
const CLOSE_AFTER_CHECKS = 16;

/**
 * Finds payments whose webhook never came, and "failed" ones that the provider itself has not
 * confirmed. After about three days the payment page is closed, so no payment stays undecided
 * and none can arrive that nobody would notice.
 */
export async function checkSilentPayments(pool: Pool, provider: PaymentProvider): Promise<number> {
  const due = await tx(pool, 'job', (c) =>
    rows<{ id: string; checks: number }>(
      c,
      `update payment set checks = checks + 1,
              next_check_at = clock_timestamp() + make_interval(secs => 60 * power(2, least(checks, 9))::int)
        where id in (select id from payment where status in ('pending', 'failed') and provider = $1
                        and next_check_at <= clock_timestamp()
                      order by next_check_at limit 20 for update skip locked)
        returning id, checks`,
      [provider.name],
    ),
  );
  let found = 0;
  for (const { id, checks } of due) {
    try {
      const outcome = await checkPayment(pool, provider, id, 'job', checks >= CLOSE_AFTER_CHECKS);
      if (outcome !== 'still_open' && outcome !== 'already_recorded') found++;
    } catch (error) {
      console.error(`payment ${id} could not be checked:`, (error as Error).message);
    }
  }
  return found;
}

/**
 * Everything that has to happen without a visitor. Safe to run on several
 * machines at once: each row is taken with FOR UPDATE SKIP LOCKED.
 */
export async function runJobs(pool: Pool, provider: PaymentProvider & { deliverDue?(): Promise<number> }) {
  const jobs = {
    webhooks: () => provider.deliverDue?.() ?? Promise.resolve(0),
    payments: () => checkSilentPayments(pool, provider),
    refunds: () => sendRefunds(pool, provider),
    holds: () => markExpiredHolds(pool),
    sessions: async () =>
      (await pool.query(`delete from app_session where expires_at < now()`)).rowCount ?? 0,
    logins: async () =>
      (await pool.query(`delete from login_attempt where at < now() - interval '1 day'`)).rowCount ?? 0,
  };
  const result: Record<string, number> = {};
  for (const [name, job] of Object.entries(jobs)) {
    try {
      result[name] = await job();
    } catch (error) {
      console.error(`job ${name} failed:`, (error as Error).message);
      result[name] = -1;
    }
  }
  return result;
}
