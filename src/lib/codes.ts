import { createHash, createHmac, randomBytes } from 'node:crypto';

// Crockford's alphabet: no I, L, O or U, so a number can be read over the phone.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function readableCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    if (i === 4) out += '-';
    out += ALPHABET[(bytes[i] as number) & 31];
  }
  return out;
}

export const newToken = (): string => randomBytes(24).toString('base64url');

export const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

/** Network addresses are personal data, so only a keyed hash is stored. */
export const addressKey = (address: string, secret: string): Buffer =>
  createHmac('sha256', secret).update(address).digest().subarray(0, 16);
