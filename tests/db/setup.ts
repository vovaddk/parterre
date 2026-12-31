/* One PostgreSQL for the whole run. Every test file gets its own database, copied from a template. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../scripts/migrate.ts';
import { createCluster, freePort, hasPostgres, startCluster, stopCluster } from '../../scripts/pg-cluster.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    ownerUrl: string;
    appUrl: string;
    template: string;
  }
}

export default async function setup(project: TestProject) {
  let ownerUrl = process.env.TEST_DATABASE_URL;
  let stop = async () => {};
  if (!ownerUrl) {
    // Without a database these tests fail. Skipping them quietly would hide the main promise.
    if (!hasPostgres())
      throw new Error('Set TEST_DATABASE_URL to a superuser connection, or install PostgreSQL 16+.');
    const root = await mkdtemp(join(tmpdir(), 'parterre-test-'));
    const directory = join(root, 'pg');
    const port = await freePort();
    await createCluster({ directory, port, password: 'test' }, true);
    await startCluster(directory);
    ownerUrl = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
    stop = async () => {
      await stopCluster(directory);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    };
  }
  const template = `parterre_template_${process.pid}`;
  const admin = new pg.Client({ connectionString: ownerUrl });
  await admin.connect();
  await admin.query(`create database ${template}`);
  const at = (user: 'owner' | 'app') => {
    const url = new URL(ownerUrl as string);
    url.pathname = `/${template}`;
    if (user === 'app') {
      url.username = 'parterre_test_app';
      url.password = 'test';
    }
    return url.href;
  };
  await migrate(at('owner'), at('app'));
  project.provide('ownerUrl', at('owner'));
  project.provide('appUrl', at('app'));
  project.provide('template', template);
  return async () => {
    await admin.query(`drop database if exists ${template} with (force)`);
    await admin.end();
    await stop();
  };
}
