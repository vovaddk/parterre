/*
 * Applies db/migrations in order, each file once and in one transaction, then
 * grants the application's role its rights.
 *
 *   MIGRATE_DATABASE_URL  the owner of the tables
 *   DATABASE_URL          the application; its role is created when it does not exist
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildSeats, PRODUCTIONS, ZONES } from '../db/house.ts';

const DIR = new URL('../db/migrations/', import.meta.url);

export async function migrate(ownerUrl: string, appUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    // Two deployments at once: the second waits here and then finds nothing to do.
    await client.query(`select pg_advisory_lock(7214001)`);
    await client.query(`create table if not exists schema_migration (
      name text primary key, sha256 text not null, applied_at timestamptz not null default now())`);
    const done = new Map(
      (await client.query(`select name, sha256 from schema_migration`)).rows.map((r) => [r.name, r.sha256]),
    );
    const files = (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const name of files) {
      const sql = (await readFile(new URL(name, DIR), 'utf8')).replaceAll('\r\n', '\n');
      const sha = createHash('sha256').update(sql).digest('hex');
      if (done.has(name)) {
        if (done.get(name) !== sha) throw new Error(`${name} was changed after it had been applied`);
        continue;
      }
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query(`insert into schema_migration (name, sha256) values ($1, $2)`, [name, sha]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw new Error(`${name}: ${(error as Error).message}`);
      }
      applied.push(name);
    }
    await grantRights(client, appUrl);
    await fillHouse(client);
  } finally {
    await client.end();
  }
  return applied;
}

async function grantRights(client: pg.Client, appUrl: string): Promise<void> {
  const { username, password } = new URL(appUrl);
  const role = decodeURIComponent(username);
  const owner = (await client.query(`select current_user as name`)).rows[0].name;
  if (role === owner)
    throw new Error(
      'DATABASE_URL and MIGRATE_DATABASE_URL use the same role. Give the application its own, so that it cannot change the history.',
    );
  const id = pg.escapeIdentifier(role);
  const exists = await client.query(`select 1 from pg_roles where rolname = $1`, [role]);
  if (exists.rowCount === 0)
    await client.query(`create role ${id} login password ${pg.escapeLiteral(decodeURIComponent(password))}`);
  const grants = await readFile(new URL('../db/grants.sql', import.meta.url), 'utf8');
  await client.query(grants.replaceAll(':role', id));
}

/** The hall itself: the same in a test, in a demo and in production. */
async function fillHouse(client: pg.Client): Promise<void> {
  await client.query(
    `insert into venue (name, time_zone, currency) values ('Tansy Street Theatre', 'Europe/London', 'GBP')
     on conflict do nothing`,
  );
  for (const [code, name] of ZONES)
    await client.query(`insert into zone values ($1, $2) on conflict do nothing`, [code, name]);
  const s = buildSeats();
  await client.query(
    `insert into seat (id, section, row_label, number, zone, x, y, step_free, wheelchair)
     select * from unnest($1::int[], $2::text[], $3::text[], $4::int[], $5::char(1)[], $6::real[], $7::real[],
                          $8::bool[], $9::bool[]) on conflict do nothing`,
    [
      s.map((x) => x.id), s.map((x) => x.section), s.map((x) => x.row), s.map((x) => x.number),
      s.map((x) => x.zone), s.map((x) => x.x), s.map((x) => x.y), s.map((x) => x.stepFree), s.map((x) => x.wheelchair),
    ],
  );
  for (const p of PRODUCTIONS)
    await client.query(
      `insert into production (id, title, author, blurb, running_minutes, advisory, hue)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing`,
      [p.id, p.title, p.author, p.blurb, p.running, p.advisory, p.hue],
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { DATABASE_URL, MIGRATE_DATABASE_URL } = process.env;
  if (!DATABASE_URL || !MIGRATE_DATABASE_URL) {
    console.error('Set DATABASE_URL and MIGRATE_DATABASE_URL. "npm run setup" writes a .env file.');
    process.exit(1);
  }
  const applied = await migrate(MIGRATE_DATABASE_URL, DATABASE_URL);
  console.log(applied.length ? `Applied ${applied.join(', ')}.` : 'The database is up to date.');
}
