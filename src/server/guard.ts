import { ActionError, type ActionAPIContext } from 'astro:actions';
import type { APIContext } from 'astro';
import { pool } from './app.ts';
import { getStaff, type Staff } from './auth.ts';
import { can, type Permission } from './permissions.ts';
import { Refusal } from './refusal.ts';

export async function currentStaff(context: Pick<APIContext, 'session'>): Promise<Staff | undefined> {
  const id = await context.session?.get('staffId');
  return id ? getStaff(pool, id) : undefined;
}

/** Actions are public addresses, so every staff action starts here and not in the page that shows it. */
export async function requireStaff(context: ActionAPIContext, permission: Permission): Promise<Staff> {
  const staff = await currentStaff(context);
  if (!staff) throw new ActionError({ code: 'UNAUTHORIZED', message: 'Please log in again.' });
  if (!can(staff.role, permission))
    throw new ActionError({ code: 'FORBIDDEN', message: 'Your role does not allow this.' });
  return staff;
}

const CODES = {
  not_found: 'NOT_FOUND',
  seats_taken: 'CONFLICT',
  too_many_seats: 'BAD_REQUEST',
  sales_closed: 'CONFLICT',
  hold_ended: 'CONFLICT',
  not_allowed: 'CONFLICT',
  invalid: 'BAD_REQUEST',
  busy: 'TOO_MANY_REQUESTS',
} as const;

/** Turns a refusal into an answer for the person. Anything else is a fault and stays in the log. */
export async function answer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Refusal) throw new ActionError({ code: CODES[error.code], message: error.message });
    if (error instanceof ActionError) throw error;
    console.error(error);
    throw new ActionError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Something went wrong on our side. Nothing was changed. Please try again.',
    });
  }
}
