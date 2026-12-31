/* npm run db:seed: three staff accounts and an invented programme for the next six weeks. */
import { hashPassword } from '../src/server/auth.ts';
import { createPool } from '../src/server/db.ts';
import { addDemoStaff, topUpDemo } from '../src/server/demo.ts';

const { DATABASE_URL, MIGRATE_DATABASE_URL, DEMO_STAFF_PASSWORD } = process.env;
if (!DATABASE_URL || !MIGRATE_DATABASE_URL || !DEMO_STAFF_PASSWORD) {
  console.error('Set DATABASE_URL, MIGRATE_DATABASE_URL and DEMO_STAFF_PASSWORD. "npm run setup" writes a .env file.');
  process.exit(1);
}
const owner = createPool(MIGRATE_DATABASE_URL, 1);
const pool = createPool(DATABASE_URL, 4);
await addDemoStaff(owner, DEMO_STAFF_PASSWORD, hashPassword);
const added = await topUpDemo(pool);
await Promise.all([owner.end(), pool.end()]);
console.log(`Added ${added} performances. Staff logins: boxoffice, admin, door. Their password is DEMO_STAFF_PASSWORD in .env.`);
