import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { one, type Pool, type Queryable, tx } from './db.ts';
import type { Role } from './permissions.ts';

const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const derive = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, COST, (e, key) => (e ? reject(e) : resolve(key))),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${(await derive(password, salt)).toString('base64url')}`;
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, key] = stored.split('$');
  if (!salt || !key) return false;
  const expected = Buffer.from(key, 'base64url');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64url')), expected);
}

// Compared when the login does not exist, so that the answer takes equally long.
const nobody = hashPassword(randomBytes(16).toString('hex'));

export interface Staff {
  id: string;
  login: string;
  name: string;
  role: Role;
}

const LIMITS = { loginAndAddress: 5, address: 20, login: 30 };

export async function logIn(
  pool: Pool,
  login: string,
  password: string,
  addressKey: Buffer,
): Promise<Staff | 'wrong' | 'too_many'> {
  const name = login.trim().toLowerCase().slice(0, 60);
  const allowed = await tx(pool, 'job', async (c) => {
    // Attempts for one login, and from one address, take turns and are counted before the password is
    // looked at. Otherwise a hundred guesses sent together would all see zero.
    await c.query(`select pg_advisory_xact_lock(hashtextextended('login:' || $1, 0))`, [name]);
    await c.query(`select pg_advisory_xact_lock(hashtextextended('login from:' || $1, 0))`, [addressKey.toString('hex')]);
    const tried = (await one<{ both: number; address: number; login: number }>(
      c,
      `select count(*) filter (where login = $1 and address_key = $2)::int as both,
              count(*) filter (where address_key = $2)::int as address,
              count(*) filter (where login = $1)::int as login
         from login_attempt
        where at > now() - interval '15 minutes' and (login = $1 or address_key = $2)`,
      [name, addressKey],
    )) as { both: number; address: number; login: number };
    if (
      tried.both >= LIMITS.loginAndAddress ||
      tried.address >= LIMITS.address ||
      tried.login >= LIMITS.login
    )
      return false;
    await c.query(`insert into login_attempt (login, address_key) values ($1, $2)`, [
      name,
      addressKey,
    ]);
    return true;
  });
  if (!allowed) return 'too_many';
  const found = await one<Staff & { password_hash: string }>(
    pool,
    `select id, login, name, role, password_hash from staff where login = $1 and active`,
    [name],
  );
  const good = await checkPassword(password.slice(0, 200), found?.password_hash ?? (await nobody));
  if (!found || !good) return 'wrong';
  // A correct password clears the count for this person, not for the address.
  await pool.query(`delete from login_attempt where login = $1 and address_key = $2`, [name, addressKey]);
  return { id: found.id, login: found.login, name: found.name, role: found.role };
}

/** Read on every request: a role that changed or an account that was closed counts at once. */
export const getStaff = (q: Queryable, id: string): Promise<Staff | undefined> =>
  one<Staff>(q, `select id, login, name, role from staff where id = $1 and active`, [id]);
