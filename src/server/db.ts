import pg from 'pg';

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

/** Who is acting. It ends up in the history table. */
export type Actor = `staff:${string}` | 'buyer' | 'bank' | 'job';

export function createPool(connectionString: string, max = 10): Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    application_name: 'parterre',
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
  // A connection that dies while idle must not take the process with it.
  pool.on('error', (error) => console.error('database connection lost:', error.message));
  return pool;
}

export async function rows<T>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query(sql, params)).rows as T[];
}

export async function one<T>(
  q: Queryable,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  return (await rows<T>(q, sql, params))[0];
}

const RETRY = new Set(['40P01', '40001']); // deadlock, serialization failure

export function pgCode(error: unknown): string | undefined {
  return error instanceof pg.DatabaseError ? error.code : undefined;
}

export async function tx<T>(pool: Pool, actor: Actor, work: (c: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query('begin');
      await client.query(`select set_config('app.actor', $1, true)`, [actor]);
      const result = await work(client);
      // COMMIT of a failed transaction does not throw; it answers ROLLBACK.
      const done = await client.query('commit');
      if (done.command !== 'COMMIT') throw new Error('transaction was rolled back');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => {
        broken = true;
      });
      if (attempt < 4 && RETRY.has(pgCode(error) ?? '')) continue;
      throw error;
    } finally {
      client.release(broken);
    }
  }
}

/**
 * The moment used for seat ranges. Read it after the locks are taken: now() is
 * the start of the transaction, which may be earlier than the moment the
 * previous owner let go. Whole milliseconds, so that every range edge is
 * rounded the same way.
 */
export async function lockedNow(c: Tx): Promise<Date> {
  const row = await one<{ now: Date }>(
    c,
    `select date_trunc('milliseconds', clock_timestamp()) as now`,
  );
  return (row as { now: Date }).now;
}
