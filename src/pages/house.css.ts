import type { APIRoute } from 'astro';
import { buildSeats } from '../../db/house.ts';

/*
 * Where every seat stands. The hall never changes, so this is one small file
 * made at build time, and the pages need no inline styles for 246 positions.
 */
export const prerender = true;

export const GET: APIRoute = () => {
  const seats = buildSeats();
  const css = seats.map((s) => `.s${s.id}{--x:${s.x};--y:${s.y}}`);
  for (const first of seats.filter((s) => s.number === 1)) css.push(`.r${first.row}{--x:${first.x};--y:${first.y}}`);
  return new Response(css.join('\n'), { headers: { 'content-type': 'text/css' } });
};
