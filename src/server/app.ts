/** The running application: its database, its payment provider, its ticket keys and its job loop. */
import type { APIContext } from 'astro';
import {
  APP_SECRET,
  DATABASE_URL,
  DEMO_STAFF_PASSWORD,
  FAKEBANK_SECRET,
  SITE_URL,
  TICKET_KEYS,
  TICKET_SIGNING_KEY,
  TRUSTED_PROXIES,
} from 'astro:env/server';
import { addressKey } from '../lib/codes.ts';
import { importPrivateKey, type PublicKeys, signTicket, type TicketFacts } from '../lib/ticket-code.ts';
import { createPool, type Pool } from './db.ts';
import { topUpDemo } from './demo.ts';
import { runJobs } from './jobs.ts';
import { networkOf, visitorAddress } from './network.ts';
import { FakeBank } from './payments/fake-bank.ts';

const JOB_SECONDS = 5;

// The development server reloads modules; the pool and the loop must survive that.
const kept = globalThis as typeof globalThis & { parterre?: { pool: Pool; timer?: NodeJS.Timeout } };
kept.parterre ??= { pool: createPool(DATABASE_URL) };

export const pool: Pool = kept.parterre.pool;
export const bank = new FakeBank(pool, FAKEBANK_SECRET, SITE_URL);
export const demoPassword: string | undefined = DEMO_STAFF_PASSWORD;
export const siteUrl = new URL(SITE_URL);

/**
 * TICKET_KEYS is {"1": <private JWK>, "2": ...}. New tickets use TICKET_SIGNING_KEY, or the highest number.
 * To change the key, add the new one while the old one still signs. When every door phone has fetched a
 * list, and with it the new public key, let the new one sign. Old tickets stay good while their key is here.
 */
const privateKeys = JSON.parse(TICKET_KEYS) as Record<string, JsonWebKey>;
const signingKeyId = TICKET_SIGNING_KEY ?? Math.max(...Object.keys(privateKeys).map(Number));
if (!Number.isInteger(signingKeyId) || signingKeyId < 0 || signingKeyId > 255)
  throw new Error('TICKET_KEYS must be a JSON object with numbered keys from 0 to 255.');
if (!privateKeys[signingKeyId]) throw new Error(`TICKET_SIGNING_KEY is ${signingKeyId}, and TICKET_KEYS has no such key.`);
const signingKey = importPrivateKey(privateKeys[signingKeyId] as JsonWebKey);

export const publicKeys: PublicKeys = Object.fromEntries(
  Object.entries(privateKeys).map(([id, { kty, crv, x, y }]) => [id, { kty, crv, x, y } as JsonWebKey]),
);
export const ticketCode = async (facts: TicketFacts): Promise<string> =>
  signTicket(await signingKey, signingKeyId, facts);

/** The visitor's network address, as a keyed hash. */
export const visitorKey = (context: Pick<APIContext, 'request' | 'clientAddress'>): Buffer =>
  addressKey(
    networkOf(visitorAddress(context.clientAddress, context.request.headers.get('x-forwarded-for'), TRUSTED_PROXIES)),
    APP_SECRET,
  );

let running = false;
export async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runJobs(pool, bank);
    if (demoPassword) await topUpDemo(pool);
  } catch (error) {
    console.error('jobs:', (error as Error).message);
  } finally {
    running = false;
  }
}

if (kept.parterre.timer) clearInterval(kept.parterre.timer);
kept.parterre.timer = setInterval(tick, JOB_SECONDS * 1000);
kept.parterre.timer.unref();
