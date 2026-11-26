import crypto from 'node:crypto';
import { logger } from '../config/logger';
import { buildSignatureHeader, SIGNATURE_HEADER } from './signature';
import type {
  CreatePaymentInput,
  PaymentProvider,
  ProviderEvent,
  ProviderEventType,
  RefundPaymentInput,
} from './payment-provider';

export interface FakeProviderOptions {
  webhookUrl: string;
  webhookSecret: string;
  deliveryDelayMs: number;
  /** false in tests: the test decides when (and how many times) to deliver. */
  autoDeliver: boolean;
  maxDeliveryAttempts?: number;
}

/**
 * Simulates an external payment provider inside the same process.
 * Like a real one, it answers immediately with an id and reports the final
 * result later through a signed webhook, retrying if our API does not answer 2xx.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  private readonly eventsByPayment = new Map<string, ProviderEvent[]>();
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly options: FakeProviderOptions) {}

  async createPayment(input: CreatePaymentInput): Promise<{ providerPaymentId: string }> {
    const providerPaymentId = `fp_${randomId()}`;
    const failed = input.simulate === 'fail';
    const event = this.buildEvent(failed ? 'payment.failed' : 'payment.succeeded', {
      provider_payment_id: providerPaymentId,
      reference: input.reference,
      amount_cents: input.amountCents,
      currency: input.currency,
      ...(failed ? { failure_reason: 'card_declined' } : {}),
    });
    this.record(providerPaymentId, event);
    this.scheduleDelivery(event);
    return { providerPaymentId };
  }

  async refundPayment(input: RefundPaymentInput): Promise<{ providerRefundId: string }> {
    const failed = input.simulate === 'fail';
    const event = this.buildEvent(failed ? 'refund.failed' : 'refund.succeeded', {
      provider_payment_id: input.providerPaymentId,
      reference: input.reference,
      amount_cents: input.amountCents,
      currency: input.currency,
      ...(failed ? { failure_reason: 'refund_rejected' } : {}),
    });
    this.record(input.providerPaymentId, event);
    this.scheduleDelivery(event);
    return { providerRefundId: `fr_${randomId()}` };
  }

  /** Every event generated for a payment, oldest first. */
  eventsFor(providerPaymentId: string): ProviderEvent[] {
    return [...(this.eventsByPayment.get(providerPaymentId) ?? [])];
  }

  /** Sends the same events again (same ids). Real providers do this; we must not double-apply. */
  async redeliver(providerPaymentId: string): Promise<{ eventId: string; status: number }[]> {
    const results = [];
    for (const event of this.eventsFor(providerPaymentId)) {
      results.push({ eventId: event.id, status: await this.deliver(event) });
    }
    return results;
  }

  /** One HTTP delivery attempt. Returns the status code our API answered with. */
  async deliver(event: ProviderEvent): Promise<number> {
    const body = JSON.stringify(event);
    const response = await fetch(this.options.webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [SIGNATURE_HEADER]: buildSignatureHeader(this.options.webhookSecret, body),
      },
      body,
    });
    return response.status;
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private buildEvent(type: ProviderEventType, data: ProviderEvent['data']): ProviderEvent {
    return { id: `evt_${randomId()}`, type, created: Math.floor(Date.now() / 1000), data };
  }

  private record(providerPaymentId: string, event: ProviderEvent): void {
    const list = this.eventsByPayment.get(providerPaymentId) ?? [];
    list.push(event);
    this.eventsByPayment.set(providerPaymentId, list);
  }

  private scheduleDelivery(event: ProviderEvent, attempt = 1): void {
    if (!this.options.autoDeliver) return;
    const delay = this.options.deliveryDelayMs * 2 ** (attempt - 1); // exponential backoff
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.attemptDelivery(event, attempt);
    }, delay);
    this.timers.add(timer);
  }

  private async attemptDelivery(event: ProviderEvent, attempt: number): Promise<void> {
    const maxAttempts = this.options.maxDeliveryAttempts ?? 4;
    try {
      const status = await this.deliver(event);
      if (status >= 200 && status < 300) return;
      logger.warn('fake_provider_delivery_rejected', { eventId: event.id, status, attempt });
    } catch (error) {
      logger.warn('fake_provider_delivery_failed', { eventId: event.id, attempt, message: (error as Error).message });
    }
    if (attempt < maxAttempts) this.scheduleDelivery(event, attempt + 1);
  }
}

function randomId(): string {
  return crypto.randomBytes(8).toString('hex');
}
