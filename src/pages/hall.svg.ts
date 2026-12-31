import type { APIRoute } from 'astro';
import { buildSeats } from '../../db/house.ts';
import { HALL_VIEW, SEAT_SHAPE } from '../lib/hall.ts';

/** The empty hall: every small seat plan on the site lies on this one picture. */
export const prerender = true;

export const GET: APIRoute = () => {
  const seats = buildSeats().map((s) => `<use href="#s" x="${Math.round(s.x * 10)}" y="${Math.round(s.y * 10)}"/>`);
  return new Response(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${HALL_VIEW}" fill="#3b2d42"><defs><path id="s" d="${SEAT_SHAPE}"/></defs>${seats.join('')}</svg>`,
    { headers: { 'content-type': 'image/svg+xml' } },
  );
};
