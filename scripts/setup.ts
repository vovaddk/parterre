/* npm run setup: writes .env with fresh secrets. An existing file is left alone. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { freePort, isFree } from './pg-cluster.ts';
import { newTicketKey } from './ticket-key.ts';

const file = new URL('../.env', import.meta.url);
if (process.argv.includes('--print-key')) {
  console.log(await newTicketKey());
} else if (existsSync(file)) {
  console.log('.env is already there, nothing was changed.');
} else {
  const secret = () => randomBytes(24).toString('base64url');
  const port = await freePort();
  const web = (await isFree(4321)) ? 4321 : await freePort();
  await writeFile(
    file,
    `# Written by "npm run setup". Local use only. Never commit this file.
MIGRATE_DATABASE_URL=postgres://postgres:${secret()}@127.0.0.1:${port}/postgres
DATABASE_URL=postgres://parterre_app:${secret()}@127.0.0.1:${port}/postgres
SITE_URL=http://localhost:${web}
HOST=localhost
PORT=${web}
APP_SECRET=${secret()}
FAKEBANK_SECRET=${secret()}
TICKET_KEYS={"1":${await newTicketKey()}}
DEMO_STAFF_PASSWORD=${randomBytes(6).toString('base64url')}
`,
    { mode: 0o600 },
  );
  console.log('Wrote .env with new secrets.');
}
