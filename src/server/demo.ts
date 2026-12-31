/** Keeps an invented programme on sale: six weeks ahead, closed on Mondays, some seats already sold. */
import { PRODUCTIONS } from '../../db/house.ts';
import { instantsAt, localDate } from '../lib/time.ts';
import { sellAtCounter } from './counter.ts';
import { one, type Pool, rows, tx } from './db.ts';
import { createPerformance, getHouse, getVenue, setBlocked } from './performances.ts';
import { Refusal } from './refusal.ts';

const [WEIGHING, LIGHTHOUSE, FOG, DOG] = PRODUCTIONS.map((p) => p.id) as [string, string, string, string];

// Monday first. Null is a dark day.
const WEEKS: ([string, string][] | null)[][] = [
  [null, [['19:30', WEIGHING]], null, [['19:30', WEIGHING]], [['19:30', WEIGHING]], [['14:30', DOG], ['19:30', LIGHTHOUSE]], [['15:00', LIGHTHOUSE]]],
  [null, null, [['19:30', WEIGHING]], [['19:30', WEIGHING]], [['19:30', FOG]], [['14:30', DOG], ['19:30', FOG]], [['15:00', FOG]]],
  [null, [['19:30', LIGHTHOUSE]], [['19:30', LIGHTHOUSE]], [['19:30', WEIGHING]], [['19:30', WEIGHING]], [['14:30', DOG], ['19:30', WEIGHING]], [['15:00', FOG]]],
]; // prettier-ignore

const PRICES: Record<string, Record<string, number>> = {
  [WEIGHING]: { A: 3800, B: 2900, C: 2000, D: 1200 },
  [LIGHTHOUSE]: { A: 4200, B: 3200, C: 2250, D: 1400 },
  [FOG]: { A: 3400, B: 2600, C: 1850, D: 1200 },
  [DOG]: { A: 1800, B: 1500, C: 1200, D: 900 },
};
const NAMES = ['Hester Quill', 'Osric Penhallow', 'Wren Abbot', 'Idris Vane', 'Marigold Tapp', 'Lorcan Fisk', 'Betony Sharpe', 'Caspian Rudd'];
const DAYS_AHEAD = 42;

let checkedFor = '';

export async function topUpDemo(pool: Pool, now = new Date()): Promise<number> {
  const { time_zone } = await getVenue(pool);
  const today = localDate(now, time_zone);
  if (checkedFor === today) return 0;
  const admin = await one<{ id: string; login: string }>(pool, `select id, login from staff where login = 'admin'`);
  const cashier = await one<{ id: string; login: string }>(pool, `select id, login from staff where login = 'boxoffice'`);
  if (!admin || !cashier) return 0;

  let added = 0;
  const known = new Set(
    (await rows<{ starts_at: Date }>(pool, `select starts_at from performance where starts_at > $1`, [now])).map((r) =>
      r.starts_at.getTime(),
    ),
  );
  for (let ahead = 0; ahead < DAYS_AHEAD; ahead++) {
    const date = new Date(Date.parse(`${today}T12:00:00Z`) + ahead * 86_400_000);
    const day = date.toISOString().slice(0, 10);
    const week = Math.floor((date.getTime() / 86_400_000 + 3) / 7) % WEEKS.length;
    for (const [time, production] of WEEKS[week]?.[(date.getUTCDay() + 6) % 7] ?? []) {
      const [startsAt] = instantsAt(`${day}T${time}`, time_zone);
      if (!startsAt || startsAt.getTime() < now.getTime() + 3_600_000 || known.has(startsAt.getTime())) continue;
      try {
        const id = await createPerformance(
          pool,
          { productionId: production, startsAt, prices: PRICES[production] as Record<string, number> },
          admin,
        );
        await sellSome(pool, id, Math.max(0.08, 0.9 - ahead * 0.03) * (0.6 + Math.random() * 0.45), cashier, admin);
        added++;
      } catch (error) {
        if (!(error instanceof Refusal)) throw error; // the hall is busy: another process was faster
      }
    }
  }
  checkedFor = today;
  return added;
}

/** Fills a share of the house the way an audience does: in small groups, from the middle outwards. */
async function sellSome(
  pool: Pool,
  performanceId: string,
  share: number,
  cashier: { id: string; login: string },
  admin: { id: string; login: string },
): Promise<void> {
  await setBlocked(pool, performanceId, [151, 152], true, 'Sound desk', admin);
  const house = await getHouse(pool, performanceId);
  const free = new Map(house.filter((s) => s.state === 'free').map((s) => [s.id, s]));
  const target = Math.round(house.length * share);
  let sold = 0;
  let misses = 0;
  while (sold < target && misses < 60) {
    const size = 1 + Math.floor(Math.random() * 4);
    const start = [...free.values()]
      .map((seat) => ({ seat, wish: Math.random() * 14 + Math.abs(seat.x) * 0.7 + Math.abs(seat.y - 4) * 0.5 }))
      .sort((a, b) => a.wish - b.wish)[0]?.seat;
    if (!start) break;
    const group = Array.from({ length: size }, (_, i) => free.get(start.id + i)).filter(
      (s) => s && s.row_label === start.row_label && s.section === start.section,
    ) as typeof house;
    if (group.length < size) misses++;
    await sellAtCounter(pool, {
      performanceId,
      seatIds: group.map((s) => s.id),
      method: Math.random() < 0.6 ? 'card' : 'cash',
      buyerName: NAMES[Math.floor(Math.random() * NAMES.length)],
      expectedTotalMinor: group.reduce((sum, s) => sum + s.price_minor, 0),
      staff: cashier,
    });
    for (const s of group) free.delete(s.id);
    sold += group.length;
  }
}

export async function addDemoStaff(owner: Pool, password: string, hash: (p: string) => Promise<string>): Promise<void> {
  for (const [login, name, role] of [
    ['boxoffice', 'Odile Marsh', 'box_office'],
    ['admin', 'Rafferty Bloom', 'admin'],
    ['door', 'Sunniva Pike', 'door'],
  ] as const)
    await tx(owner, 'job', async (c) =>
      c.query(
        `insert into staff (login, name, role, password_hash) values ($1, $2, $3, $4)
         on conflict (login) do update set password_hash = excluded.password_hash, active = true`,
        [login, name, role, await hash(password)],
      ),
    );
}
