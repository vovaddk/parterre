/* The order page with JavaScript: a running clock, looking again while the bank is silent, printing. */
const printButton = document.querySelector<HTMLButtonElement>('[data-print]');
if (printButton) {
  printButton.hidden = false;
  printButton.addEventListener('click', () => window.print());
}

if (document.querySelector('[data-waiting]')) setTimeout(() => location.reload(), 4_000);

const clock = document.querySelector<HTMLElement>('[data-until]');
const left = clock?.querySelector<HTMLElement>('[data-left]');
if (clock && left) {
  const warn = document.querySelector<HTMLElement>('[data-warn]');
  // Count from the server's clock: the visitor's own may be minutes away from it.
  const until = Date.parse(clock.dataset.until ?? '');
  const ahead = performance.timeOrigin - Date.parse(clock.dataset.now ?? '');
  const tick = () => {
    const seconds = Math.ceil((until - (Date.now() - ahead)) / 1000);
    if (seconds <= 0) {
      clearInterval(timer);
      location.replace(location.pathname);
      return;
    }
    left.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left`;
    clock.classList.toggle('soon', seconds <= 60);
    // A screen reader hears it twice and not every second.
    if (warn && (seconds === 120 || seconds === 30)) warn.textContent = seconds === 120 ? 'Two minutes left to pay.' : 'Thirty seconds left to pay.';
  };
  const timer = setInterval(tick, 1000);
  tick();
}

export {};
