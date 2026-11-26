/**
 * The contract every payment provider must follow (adapter pattern).
 * The rest of the app only knows this interface, so swapping the fake
 * provider for Mercado Pago or Stripe means writing one new class.
 */

export type SimulatedOutcome = 'succeed' | 'fail';

export interface CreatePaymentInput {
  /** Our payment id, echoed back in webhooks so we can find the payment. */
  reference: string;
  amountCents: number;
  currency: string;
  /** Only honored by the fake provider, to demo both paths. */
  simulate?: SimulatedOutcome;
}

export interface RefundPaymentInput {
  providerPaymentId: string;
  reference: string;
  amountCents: number;
  currency: string;
  simulate?: SimulatedOutcome;
}

export interface PaymentProvider {
  readonly name: string;
  createPayment(input: CreatePaymentInput): Promise<{ providerPaymentId: string }>;
  refundPayment(input: RefundPaymentInput): Promise<{ providerRefundId: string }>;
}

export const PROVIDER_EVENT_TYPES = ['payment.succeeded', 'payment.failed', 'refund.succeeded', 'refund.failed'] as const;
export type ProviderEventType = (typeof PROVIDER_EVENT_TYPES)[number];

/** Webhook body sent by the provider. snake_case on purpose: it is an external format. */
export interface ProviderEvent {
  id: string;
  type: ProviderEventType;
  created: number;
  data: {
    provider_payment_id: string;
    reference: string;
    amount_cents: number;
    currency: string;
    failure_reason?: string;
  };
}
