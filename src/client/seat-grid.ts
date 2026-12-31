/*
 * Arrow keys for a seat plan. Without this script the seats are ordinary
 * checkboxes in reading order. With it the plan becomes one stop for the Tab
 * key, and the grid roles are added here because only here do they come true.
 */
export function enhanceHall(hall: HTMLElement, maxSeats = Number.POSITIVE_INFINITY): void {
  const seats = [...hall.querySelectorAll<HTMLInputElement>('input[name="seat"]')];
  const open = () => seats.filter((s) => !s.disabled);
  hall.setAttribute('role', 'grid');
  hall.setAttribute('aria-multiselectable', 'true');
  for (const row of hall.querySelectorAll('[data-row]')) row.setAttribute('role', 'row');
  for (const seat of seats) seat.closest('.seat')?.setAttribute('role', 'gridcell');

  let current = seats.find((s) => s.checked) ?? open()[0];
  const makeCurrent = (seat: HTMLInputElement | undefined) => {
    current = seat;
    for (const s of seats) s.tabIndex = s === seat ? 0 : -1;
  };
  makeCurrent(current);

  hall.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.name === 'seat') makeCurrent(event.target);
  });

  hall.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const from = event.target;
    if (!(from instanceof HTMLInputElement) || from.name !== 'seat') return;
    const next =
      event.key === 'Home' || event.key === 'End' ? edgeOfRow(from, event.key) : nearest(from, event.key, open());
    if (!next) return; // nothing that way: let the page scroll
    event.preventDefault();
    makeCurrent(next);
    next.focus();
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  hall.addEventListener('change', () => {
    const chosen = seats.filter((s) => s.checked).length;
    hall.toggleAttribute('data-full', chosen >= maxSeats);
  });
  hall.addEventListener('click', (event) => {
    const seat = event.target;
    if (seat instanceof HTMLInputElement && seat.checked && seats.filter((s) => s.checked).length > maxSeats) {
      event.preventDefault();
      hall.dispatchEvent(new CustomEvent('hall:full', { bubbles: true }));
    }
  });
}

function edgeOfRow(from: HTMLInputElement, key: 'Home' | 'End'): HTMLInputElement | undefined {
  const row = [...(from.closest('[data-row]')?.querySelectorAll<HTMLInputElement>('input:not(:disabled)') ?? [])];
  return key === 'Home' ? row[0] : row.at(-1);
}

/** The closest free seat in that direction on the screen, preferring one straight ahead. */
function nearest(from: HTMLInputElement, key: string, seats: HTMLInputElement[]): HTMLInputElement | undefined {
  const box = (s: HTMLInputElement) => (s.closest('.seat') ?? s).getBoundingClientRect();
  const here = box(from);
  const row = from.closest('[data-row]');
  const slack = 2;
  let best: { seat: HTMLInputElement; cost: number } | undefined;
  for (const seat of seats) {
    if (seat === from) continue;
    const there = box(seat);
    const sameRow = seat.closest('[data-row]') === row;
    let gap: number;
    if (key === 'ArrowRight' && sameRow) gap = there.left - here.right;
    else if (key === 'ArrowLeft' && sameRow) gap = here.left - there.right;
    else if (key === 'ArrowDown' && !sameRow) gap = there.top - here.bottom + here.height;
    else if (key === 'ArrowUp' && !sameRow) gap = here.top - there.bottom + here.height;
    else continue;
    if (gap < -slack) continue;
    // Rows are curved, so for up and down the middle of the seat decides, not its edge.
    const vertical = key === 'ArrowUp' || key === 'ArrowDown';
    if (vertical && (key === 'ArrowDown' ? there.top + there.height / 2 <= here.top + here.height / 2 : there.top + there.height / 2 >= here.top + here.height / 2)) continue;
    const aside = vertical
      ? Math.abs(there.left + there.width / 2 - here.left - here.width / 2)
      : Math.abs(there.top + there.height / 2 - here.top - here.height / 2);
    const cost = gap + 2 * aside;
    if (!best || cost < best.cost) best = { seat, cost };
  }
  return best?.seat;
}
