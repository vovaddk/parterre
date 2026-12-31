/** The hall and the plays. All of it is invented. */

export interface SeatSeed {
  id: number;
  section: string;
  row: string;
  number: number;
  zone: string;
  x: number;
  y: number;
  stepFree: boolean;
  wheelchair: boolean;
}

export const ZONES = [
  ['A', 'Best view'],
  ['B', 'Good view'],
  ['C', 'Side and back'],
  ['D', 'Top of the house'],
] as const;

const STALLS: [string, number][] = [
  ['A', 14], ['B', 16], ['C', 18], ['D', 18], ['E', 20],
  ['F', 20], ['G', 20], ['H', 20], ['J', 18], ['K', 16],
]; // prettier-ignore
const CIRCLE: [string, number][] = [['AA', 22], ['BB', 24], ['CC', 20]];

function zoneOf(row: string, fromMiddle: number): string {
  if (row === 'CC') return 'D';
  if (row === 'BB') return fromMiddle < 7 ? 'C' : 'D';
  if (row === 'AA') return fromMiddle < 7 ? 'B' : 'C';
  if ('CDEFG'.includes(row)) return fromMiddle < 7 ? 'A' : 'B';
  if ('ABH'.includes(row)) return fromMiddle < 7 ? 'B' : 'C';
  return 'C';
}

export function buildSeats(): SeatSeed[] {
  const seats: SeatSeed[] = [];
  let id = 0;
  const place = (section: string, rows: [string, number][], top: number) =>
    rows.forEach(([row, count], i) => {
      for (let k = 0; k < count; k++) {
        const t = k - (count - 1) / 2;
        const aisle = Math.abs(t) > count / 6 ? Math.sign(t) * 0.55 : 0;
        seats.push({
          id: ++id,
          section,
          row,
          number: k + 1,
          zone: zoneOf(row, Math.abs(t)),
          x: Number((t + aisle).toFixed(3)),
          y: Number((top + i * 1.1 - 0.0176 * t * t).toFixed(3)),
          stepFree: row === 'K',
          wheelchair: row === 'K' && (k === 0 || k === count - 1),
        });
      }
    });
  place('Stalls', STALLS, 0);
  place('Circle', CIRCLE, 12.6);
  return seats;
}

export const PRODUCTIONS = [
  {
    id: 'the-weighing-room',
    title: 'The Weighing Room',
    author: 'Ines Calloway',
    running: 110,
    hue: 'apricot',
    advisory: 'One loud bang in the second half.',
    blurb:
      'A parcel arrives at a small harbour customs house and weighs a little more every time it is put on the scales. Five officers, one night shift, and a form that has no box for it.',
  },
  {
    id: 'eleven-ways-to-leave-a-lighthouse',
    title: 'Eleven Ways to Leave a Lighthouse',
    author: 'Tobias Renn',
    running: 135,
    hue: 'mint',
    advisory: 'The first two rows may get wet.',
    blurb:
      'Perpetua has packed. Aldous has not noticed. There is no boat until Thursday, and a man in the water keeps shouting that he is one. A comedy with songs and a working lamp.',
  },
  {
    id: 'a-short-history-of-fog',
    title: 'A Short History of Fog',
    author: 'Maud Ferrier Oake',
    running: 85,
    hue: 'rose',
    advisory: null,
    blurb:
      'A nine-piece band plays a town through one hundred years of bad weather. Nobody on stage speaks above a murmur, and the last ten minutes happen in the dark.',
  },
  {
    id: 'the-understudys-dog',
    title: 'The Understudy’s Dog',
    author: 'Pell Harrow',
    running: 70,
    hue: 'sky',
    advisory: 'For everyone over five. There is a real dog.',
    blurb:
      'The leading lady is stuck on a train, the understudy has lost her voice, and only the dog knows every line. A family show with a long interval for biscuits.',
  },
] as const;
