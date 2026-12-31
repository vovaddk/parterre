/** What the box office needs from a payment provider. Nothing here is specific to one bank. */
export interface PaymentProvider {
  readonly name: string;
  /** Opens a hosted payment page. Calling it again with the same paymentId returns the same page. */
  openCheckout(request: CheckoutRequest): Promise<{ ref: string; url: string }>;
  /** Asks the provider directly. Used when a webhook has not arrived. */
  getPayment(paymentId: string): Promise<PaymentReport>;
  /**
   * Closes the payment page, so that nothing can be paid there any more, and says how the
   * payment ended. The answer is never "open".
   */
  closeCheckout(paymentId: string): Promise<PaymentReport>;
  /** Sends money back. Calling it again with the same refundId must not send it twice. */
  refund(request: RefundRequest): Promise<{ status: 'succeeded' | 'pending' }>;
  /** Checks the signature and reads the event. Throws BadWebhook when anything is wrong. */
  readWebhook(headers: Headers, rawBody: string, now?: Date): ProviderEvent;
}

export interface CheckoutRequest {
  paymentId: string;
  amountMinor: number;
  currency: string;
  description: string;
  returnUrl: string;
}

export interface RefundRequest {
  refundId: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
}

export interface PaymentReport {
  paymentId: string;
  status: 'open' | 'succeeded' | 'failed';
  amountMinor: number;
  currency: string;
}

export interface ProviderEvent {
  id: string;
  type: 'payment.succeeded' | 'payment.failed';
  paymentId: string;
  amountMinor: number;
  currency: string;
}

export class BadWebhook extends Error {}
