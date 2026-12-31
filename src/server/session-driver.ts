/** Keeps Astro's sessions in PostgreSQL, so any number of server processes share them. */
import type { SessionDriver } from 'astro';
import { one } from './db.ts';

const TTL_HOURS = 12;

export default function postgresSessions(): SessionDriver {
  // Loaded late: the driver is created before the environment is checked.
  const pool = async () => (await import('./app.ts')).pool;
  return {
    async getItem(key: string) {
      const row = await one<{ value: string }>(
        await pool(),
        `select value from app_session where key = $1 and expires_at > now()`,
        [key],
      );
      return row?.value;
    },
    async setItem(key: string, value: unknown) {
      await (await pool()).query(
        `insert into app_session (key, value, expires_at) values ($1, $2, now() + make_interval(hours => $3))
         on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`,
        [key, value, TTL_HOURS],
      );
    },
    async removeItem(key: string) {
      await (await pool()).query(`delete from app_session where key = $1`, [key]);
    },
  };
}
