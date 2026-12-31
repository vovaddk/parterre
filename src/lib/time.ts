/*
 * The theatre's clock on the wall, in terms of instants. Two days a year have
 * local times that do not exist or that happen twice, so turning a local time
 * into an instant can have zero, one or two answers.
 */

const HOUR = 3_600_000;

function wallClock(instant: Date, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Every instant at which the zone's clocks show `local` (YYYY-MM-DDTHH:mm), earliest first. */
export function instantsAt(local: string, zone: string): Date[] {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return [];
  const asUtc = Date.parse(`${local}:00Z`);
  if (Number.isNaN(asUtc) || new Date(asUtc).toISOString().slice(0, 16) !== local) return [];
  const found: Date[] = [];
  // Offsets in use today are whole quarters of an hour between -12:00 and +14:00.
  for (let offset = -14 * HOUR; offset <= 12 * HOUR; offset += HOUR / 4) {
    const candidate = new Date(asUtc + offset);
    if (wallClock(candidate, zone) === local) found.push(candidate);
  }
  return found;
}

/** The value for an <input type="datetime-local"> in the theatre's zone. */
export const toLocalInput = (instant: Date, zone: string): string => wallClock(instant, zone);

export function formatDay(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(instant);
}

export function formatDayShort(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(instant);
}

export function formatTime(instant: Date, zone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
}

/** "BST" or "GMT": shown where a wrong guess would matter. */
export function zoneAbbreviation(instant: Date, zone: string): string {
  return (
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(instant)
      .find((p) => p.type === 'timeZoneName')?.value ?? zone
  );
}

/** Day of the week in the zone, Monday = 0. */
export function weekdayIndex(instant: Date, zone: string): number {
  const day = wallClock(instant, zone).slice(0, 10);
  return (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export const localDate = (instant: Date, zone: string): string => wallClock(instant, zone).slice(0, 10);
