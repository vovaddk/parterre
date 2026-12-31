import { isInputError } from 'astro:actions';

/** One sentence for the person, whatever went wrong with their form. */
export function errorText(error: Error | undefined): string | undefined {
  if (!error) return undefined;
  if (!isInputError(error)) return error.message;
  const first = Object.values(error.fields as Record<string, string[] | undefined>).flat()[0];
  return first && !first.startsWith('Invalid') ? first : 'Please check the form: something in it is missing or not filled in correctly.';
}

export const REASONS: Record<string, string> = {
  seats_gone: 'The payment arrived after the hold had ended and the seats had gone to someone else',
  duplicate_payment: 'The order had already been paid',
  amount_mismatch: 'The amount received was not the amount of the order',
  order_given_up: 'The order had been given up before the payment arrived',
  performance_cancelled: 'The performance was cancelled',
  performance_started: 'The payment arrived after the performance had begun',
  returned_at_counter: 'Returned at the box office',
  performance_moved: 'Returned because the performance was moved',
};

const REFUND_STATES: Record<string, string> = {
  requested: 'waiting to be sent',
  sent: 'sent to the bank',
  succeeded: 'paid back',
  failed: 'needs attention',
};

/** Money of a counter sale does not go through the bank. */
export const refundState = (r: { status: string; at_counter: boolean }): string =>
  r.at_counter && r.status === 'requested' ? 'to be handed back at the box office' : (REFUND_STATES[r.status] ?? r.status);

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
