/*
 * The text inside the QR code. Used by the server and, unchanged, by the door
 * phone, so it relies on WebCrypto only.
 *
 *   PT1.<base64url of: key id (1) | ticket id (16) | performance id (16) | seat label | signature (64)>
 */

export const PREFIX = 'PT1.';
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;
const HEAD = 33;
const SIGNATURE = 64;

export interface TicketFacts {
  ticketId: string;
  performanceId: string;
  seat: string;
}

export type PublicKeys = Record<string, JsonWebKey>;

function uuidBytes(uuid: string): Uint8Array {
  return Uint8Array.from(uuid.replaceAll('-', '').match(/../g) ?? [], (h) => Number.parseInt(h, 16));
}

function uuidText(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[\w-]+$/.test(text)) return undefined;
  try {
    return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** The signed part starts with the prefix, so a signature is good for this format only. */
function signedPart(payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = new TextEncoder().encode(PREFIX);
  const out = new Uint8Array(prefix.length + payload.length);
  out.set(prefix);
  out.set(payload, prefix.length);
  return out;
}

export const importPrivateKey = (jwk: JsonWebKey): Promise<CryptoKey> =>
  crypto.subtle.importKey('jwk', jwk, ALGORITHM, false, ['sign']);

export async function signTicket(key: CryptoKey, keyId: number, facts: TicketFacts): Promise<string> {
  const seat = new TextEncoder().encode(facts.seat);
  const payload = new Uint8Array(HEAD + seat.length);
  payload[0] = keyId;
  payload.set(uuidBytes(facts.ticketId), 1);
  payload.set(uuidBytes(facts.performanceId), 17);
  payload.set(seat, HEAD);
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, key, signedPart(payload)));
  const all = new Uint8Array(payload.length + SIGNATURE);
  all.set(payload);
  all.set(signature, payload.length);
  return PREFIX + toBase64Url(all);
}

/**
 * Returns what the ticket says, or undefined when it was not signed by the theatre.
 * 'unknown_key': it names a key that is not among these, so nothing can be said about it.
 */
export async function readTicket(code: string, keys: PublicKeys): Promise<TicketFacts | 'unknown_key' | undefined> {
  const text = code.trim();
  if (!text.startsWith(PREFIX) || text.length > 400) return undefined;
  const all = fromBase64Url(text.slice(PREFIX.length));
  if (!all || all.length <= HEAD + SIGNATURE) return undefined;
  const payload = all.slice(0, all.length - SIGNATURE);
  const jwk = keys[String(payload[0])];
  if (!jwk) return 'unknown_key';
  const key = await crypto.subtle.importKey('jwk', jwk, ALGORITHM, false, ['verify']);
  const good = await crypto.subtle.verify(SIGN, key, all.slice(-SIGNATURE), signedPart(payload));
  if (!good) return undefined;
  return {
    ticketId: uuidText(payload.slice(1, 17)),
    performanceId: uuidText(payload.slice(17, 33)),
    seat: new TextDecoder().decode(payload.slice(HEAD)),
  };
}
