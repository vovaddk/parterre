/** A request the rules turn down. The message is written for the person who sees it. */
export class Refusal extends Error {
  readonly code: RefusalCode;
  readonly seatIds: number[];
  constructor(code: RefusalCode, message: string, seatIds: number[] = []) {
    super(message);
    this.name = 'Refusal';
    this.code = code;
    this.seatIds = seatIds;
  }
}

export type RefusalCode =
  | 'not_found'
  | 'seats_taken'
  | 'too_many_seats'
  | 'sales_closed'
  | 'hold_ended'
  | 'not_allowed'
  | 'invalid'
  | 'busy';
