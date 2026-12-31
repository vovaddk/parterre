/** Decides whether a guest may come in. No page and no network code here: see link.ts and app.ts. */
import { normaliseCode } from '../../lib/number.ts';
import { readTicket } from '../../lib/ticket-code.ts';
import type { ScanAnswer } from '../../server/door.ts';
import type { SavedList, Scan, Store } from './store.ts';

export type Verdict =
  | { letIn: true; seat: string; checked: 'server' | 'phone'; note?: string }
  | { letIn: false; title: string; detail: string; seat?: string };

export interface Gate {
  store: Store;
  /** Fetches the list again. Resolves to undefined when it cannot be had. */
  refresh(): Promise<SavedList | undefined>;
  /** Asks the server. Resolves to undefined when there is no answer in time. */
  ask(scan: Scan): Promise<ScanAnswer | undefined>;
  now(): Date;
  /** How a moment is written for the person at the door. */
  time(iso: string): string;
}

export type Shown = { code: string } | { number: string };

const stop = (title: string, detail: string, seat?: string): Verdict => ({
  letIn: false,
  title,
  detail,
  ...(seat !== undefined && { seat }),
});

export async function check(gate: Gate, saved: SavedList, shown: Shown): Promise<Verdict> {
  let list = saved;
  let ticketId: string;
  let seat: string;
  if ('code' in shown) {
    let facts = await readTicket(shown.code, list.keys);
    if (facts === 'unknown_key') {
      // Signed with a key that is newer than this phone's list, or made up.
      const fresh = await gate.refresh();
      if (!fresh)
        return stop('This phone’s list is too old', `It cannot check this ticket: the list is from ${gate.time(list.madeAt)}. Find a connection, or use another phone.`);
      list = fresh;
      facts = await readTicket(shown.code, list.keys);
    }
    if (!facts || facts === 'unknown_key') return stop('Not our ticket', 'This code was not issued by the theatre.');
    if (facts.performanceId !== list.performanceId) {
      const other = await gate.store.list(facts.performanceId);
      return stop(
        'Another performance',
        other ? `This ticket is for ${other.title}, ${gate.time(other.startsAt)}.` : 'This ticket is genuine, but for a different performance.',
      );
    }
    ({ ticketId, seat } = facts);
  } else {
    const number = normaliseCode(shown.number);
    const found = list.tickets.find(([, n]) => n === number);
    if (!found)
      return stop('Number not found', `${number || 'This'} is not in the list from ${gate.time(list.madeAt)}. Check the number or scan the code.`);
    [ticketId, , seat] = found;
  }

  if (list.cancelled) return stop('Performance cancelled', 'All its tickets are being refunded.', seat);
  const known = list.tickets.find(([id]) => id === ticketId);
  if (known && !known[3]) return stop('Refunded ticket', 'The money was returned and the seat may belong to someone else.', seat);

  const own = (await gate.store.scansOf(ticketId)).filter((s) => s.evening === list.startsAt);
  const here = own.find((s) => s.letIn);
  if (here) return stop('Already used', `Let in by this phone at ${gate.time(here.scannedAt)}.`, seat);
  // A phone that died before it showed the answer asks again under the same id and gets the same answer.
  // Its first try may be the very admission that the list mentions, so the server is asked before the list is believed.
  const unfinished = own.find((s) => s.state === 'asking');
  const usedInList = known?.[4] ? stop('Already used', `Let in at ${gate.time(known[4])}.`, seat) : undefined;
  if (usedInList && !unfinished) return usedInList;
  const scan: Scan = unfinished ?? {
    id: crypto.randomUUID(),
    ticketId,
    performanceId: list.performanceId,
    seat,
    evening: list.startsAt,
    scannedAt: gate.now().toISOString(),
    letIn: false,
    state: 'asking',
  };
  await gate.store.saveScans([scan]);
  const answer = await gate.ask(scan);

  if (!answer && usedInList) return usedInList;
  if (!answer) {
    await gate.store.saveScans([{ ...scan, letIn: true, state: 'waiting' }]);
    return {
      letIn: true,
      seat,
      checked: 'phone',
      ...(!known && { note: `Sold after this phone fetched its list at ${gate.time(list.madeAt)}.` }),
    };
  }
  await gate.store.saveScans([{ ...scan, letIn: answer.result === 'admitted', state: 'sent', answer }]);
  switch (answer.result) {
    case 'admitted':
      return { letIn: true, seat, checked: 'server' };
    case 'already_used':
      return stop('Already used', answer.first ? `Let in at ${gate.time(answer.first.at)}, ${answer.first.device}.` : 'Let in earlier.', seat);
    case 'void_ticket':
      return stop('Refunded ticket', 'The money was returned and the seat may belong to someone else.', seat);
    case 'unknown_ticket':
      return stop('Unknown ticket', 'The code is genuine, but the box office has no such ticket. Send the guest there.', seat);
  }
}

/** Tickets of this performance that are inside, as far as this phone knows. */
export async function insideCount(store: Store, list: SavedList): Promise<number> {
  const inside = new Set(list.tickets.filter((t) => t[4]).map((t) => t[0]));
  for (const scan of await store.scansFor(list.performanceId)) if (scan.letIn && scan.evening === list.startsAt) inside.add(scan.ticketId);
  return inside.size;
}
