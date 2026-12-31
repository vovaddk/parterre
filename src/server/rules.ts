export const HOLD_MINUTES = 10;
export const MAX_SEATS_PER_ORDER = 8;
export const MAX_HELD_SEATS_PER_ADDRESS = 24;
/** Online sales stop this long before the start, so every hold ends before the curtain. */
export const ONLINE_SALES_END_MINUTES = 15;
/** The counter may sell to latecomers. */
export const COUNTER_SALES_END_MINUTES_AFTER_START = 30;

/** An evening can go wrong after it has begun, so cancelling is possible until a day after the start. */
export const canStillCancel = (startsAt: Date, now: Date): boolean => startsAt.getTime() >= now.getTime() - 24 * 3_600_000;
