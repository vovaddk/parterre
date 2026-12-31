/* One PostgreSQL and one copy of the built site for the whole run. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../../scripts/migrate.ts';
import { createCluster, freePort, hasPostgres, startCluster, stopCluster } from '../../scripts/pg-cluster.ts';
import { newTicketKey } from '../../scripts/ticket-key.ts';
import { hashPassword } from '../../src/server/auth.ts';
import { createPool } from '../../src/server/db.ts';
import { addDemoStaff } from '../../src/server/demo.ts';

export default async function setup() {
  if (!existsSync('dist/server/entry.mjs')) throw new Error('Run "npm run build" first.');
  let base = process.env.TEST_DATABASE_URL;
  let stopDatabase = async () => {};
  if (!base) {
    if (!hasPostgres()) throw new Error('Set TEST_DATABASE_URL to a superuser connection, or install PostgreSQL 16+.');
    const root = await mkdtemp(join(tmpdir(), 'parterre-e2e-'));
    const directory = join(root, 'pg');
    const port = await freePort();
    await createCluster({ directory, port, password: 'test' }, true);
    await startCluster(directory);
    base = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
    stopDatabase = async () => {
      await stopCluster(directory);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    };
  }
  const name = `parterre_e2e_${process.pid}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = (user?: [string, string]) => {
    const u = new URL(base as string);
    u.pathname = `/${name}`;
    if (user) [u.username, u.password] = user;
    return u.href;
  };
  const app = url(['parterre_e2e_app', 'test']);
  await migrate(url(), app);
  const owner = createPool(url(), 1);
  await addDemoStaff(owner, 'e2e-password', hashPassword);
  await owner.end();

  const port = await freePort();
  const site = `http://localhost:${port}`;
  const server = spawn(process.execPath, ['dist/server/entry.mjs'], {
    env: {
      ...process.env,
      HOST: 'localhost', PORT: String(port), SITE_URL: site, DATABASE_URL: app,
      APP_SECRET: 'e2e-secret-e2e-secret', FAKEBANK_SECRET: 'e2e-bank-e2e-bank', TICKET_KEYS: `{"1":${await newTicketKey()}}`,
      // Every test acts as a visitor with its own address, as if it came through one proxy.
      TRUSTED_PROXIES: '1',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  const stop = async () => {
    const ended = new Promise((r) => server.once('exit', r));
    if (server.exitCode === null && server.kill()) await ended;
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
    await stopDatabase();
  };
  const until = Date.now() + 30_000;
  while (!(await fetch(`${site}/healthz`).then((r) => r.ok, () => false))) {
    if (Date.now() > until || server.exitCode !== null) {
      await stop();
      throw new Error('The site did not start.');
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  Object.assign(process.env, { E2E_URL: site, E2E_OWNER_URL: url(), E2E_APP_URL: app });
  return stop;
}
