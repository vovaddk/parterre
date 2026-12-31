import { createHmac, timingSafeEqual } from 'node:crypto';
import { BadWebhook } from './provider.ts';

export const SIGNATURE_HEADER = 'x-fakebank-signature';
const WINDOW_SECONDS = 300;

const mac = (secret: string, timestamp: number, body: string): Buffer =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest();

export function signWebhook(secret: string, body: string, at = new Date()): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${mac(secret, t, body).toString('hex')}`;
}

export function checkWebhook(
  secret: string,
  header: string | null,
  body: string,
  now = new Date(),
): void {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) throw new BadWebhook('signature is missing or malformed');
  const t = Number(match[1]);
  if (!timingSafeEqual(mac(secret, t, body), Buffer.from(match[2] as string, 'hex')))
    throw new BadWebhook('signature does not match');
  if (Math.abs(now.getTime() / 1000 - t) > WINDOW_SECONDS)
    throw new BadWebhook('signature is too old');
}
