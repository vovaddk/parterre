/* The seat plan page with JavaScript: arrow keys, a running total, and seats that go dark as others take them. */
import { formatMoney } from '../lib/money.ts';
import { plural } from '../lib/words.ts';
import { enhanceHall } from './seat-grid.ts';

const EVERY_MS = 8_000;
const form = document.querySelector<HTMLFormElement>('[data-choose]');
const hall = form?.querySelector<HTMLElement>('[data-hall]');
const names = form?.querySelector<HTMLElement>('[data-names]');
const go = form?.querySelector<HTMLElement>('[data-go]');

if (form && hall) {
  const max = Number(form.dataset.max);
  const key = `chosen-${form.dataset.performance}`;
  const seats = [...hall.querySelectorAll<HTMLInputElement>('input[name="seat"]')];
  const hint = names?.textContent ?? '';
  const chosen = () => seats.filter((s) => s.checked);

  // On a narrow screen the plan is wider than the window: begin at the middle.
  const pan = form.querySelector<HTMLElement>('[data-pan]');
  if (pan) pan.scrollLeft = (pan.scrollWidth - pan.clientWidth) / 2;

  const show = (before = '') => {
    if (!names || !go) return;
    const picked = chosen();
    const total = picked.reduce((sum, s) => sum + Number(s.closest<HTMLElement>('.seat')?.dataset.price), 0);
    names.textContent = before + (picked.length ? `${picked.map((s) => s.dataset.name).join(', ')}. ${formatMoney(total)} in all.` : before ? '' : hint);
    go.textContent = picked.length ? `Hold ${plural(picked.length, 'seat')} for 10 minutes` : 'Hold these seats for 10 minutes';
  };

  // After a refusal the page is new. Tick again what was ticked and is still free.
  if (form.querySelector('[role="alert"]'))
    for (const id of (sessionStorage.getItem(key) ?? '').split(','))
      for (const s of seats) if (s.value === id && !s.disabled) s.checked = true;
  sessionStorage.removeItem(key);

  if (names) {
    enhanceHall(hall, max);
    hall.addEventListener('change', () => show());
    hall.addEventListener('hall:full', () => show(`${max} seats is the most for one order. `));
    show();
    form.addEventListener('submit', (event) => {
      const best = (event.submitter as HTMLButtonElement | null)?.name === 'pick';
      if (best) for (const s of chosen()) s.checked = false; // "choose for me" means instead of these
      else if (chosen().length === 0) {
        event.preventDefault();
        names.textContent = 'Choose at least one seat first.';
        return;
      }
      sessionStorage.setItem(key, chosen().map((s) => s.value).join(','));
    });
  }

  const refresh = async () => {
    if (document.hidden) return;
    try {
      const response = await fetch(`/api/performances/${form.dataset.performance}`, { signal: AbortSignal.timeout(6_000) });
      if (!response.ok) return;
      const { house } = (await response.json()) as { house: string };
      const lost: string[] = [];
      seats.forEach((seat, i) => {
        const free = house[i] === '1';
        if (free === !seat.disabled) return;
        const box = seat.closest('.seat');
        box?.classList.toggle('is-free', free);
        box?.classList.toggle('is-hold', !free);
        if (!free && seat.checked) {
          seat.checked = false;
          lost.push(seat.dataset.name ?? '');
        }
        // A seat that has the focus stays reachable, so the keyboard user is not thrown to the top of the page.
        if (free || document.activeElement !== seat) seat.disabled = !free;
        else seat.addEventListener('blur', () => { seat.disabled = true; }, { once: true });
        const label = (seat.getAttribute('aria-label') ?? '').replace(/, (being bought by someone|sold|not on sale)$/, '');
        seat.setAttribute('aria-label', free ? label : `${label}, being bought by someone`);
      });
      if (lost.length) show(`Somebody else has just taken ${lost.join(', ')}. `);
    } catch {
      // The plan may be a little old then. The server decides in any case.
    }
  };
  setInterval(refresh, EVERY_MS);
  document.addEventListener('visibilitychange', refresh);
}
