/* npm run db:start | db:stop: a PostgreSQL cluster in .local/, only for this project. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCluster, isRunning, startCluster, stopCluster } from './pg-cluster.ts';

const directory = fileURLToPath(new URL('../.local/pg', import.meta.url));
const url = process.env.MIGRATE_DATABASE_URL;
if (!url) {
  console.error('Run "npm run setup" first: it writes the .env file.');
  process.exit(1);
}
const { port, password } = new URL(url);

if (process.argv[2] === 'stop') {
  if (isRunning(directory)) await stopCluster(directory);
  console.log('PostgreSQL has stopped.');
} else if (isRunning(directory)) {
  console.log(`PostgreSQL is already running on port ${port}.`);
} else {
  if (!existsSync(directory))
    await createCluster({ directory, port: Number(port), password: decodeURIComponent(password) }, false);
  await startCluster(directory);
  console.log(`PostgreSQL is running on port ${port}. Its files are in .local/pg.`);
}
