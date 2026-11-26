import { AppError } from '../http/errors';

export const ORDER_STATUSES = ['pending', 'paid', 'cancelled', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed', 'refund_pending', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface StateMachine<S extends string> {
  can(from: S, to: S): boolean;
  assert(from: S, to: S): void;
  next(from: S): readonly S[];
}

function createStateMachine<S extends string>(entity: string, transitions: Record<S, readonly S[]>): StateMachine<S> {
  return {
    can: (from, to) => transitions[from].includes(to),
    assert(from, to) {
      if (!transitions[from].includes(to)) {
        throw new AppError(409, `INVALID_${entity.toUpperCase()}_TRANSITION`, `${entity} cannot move from '${from}' to '${to}'`);
      }
    },
    next: (from) => transitions[from],
  };
}

/** The only moves an order may make. Anything else is a bug or a bad request. */
export const orderStateMachine = createStateMachine<OrderStatus>('Order', {
  pending: ['paid', 'cancelled'],
  paid: ['refunded'],
  cancelled: [],
  refunded: [],
});

/** A failed payment is final; the order stays pending so the customer can retry. */
export const paymentStateMachine = createStateMachine<PaymentStatus>('Payment', {
  pending: ['succeeded', 'failed'],
  succeeded: ['refund_pending'],
  failed: [],
  refund_pending: ['refunded', 'succeeded'],
  refunded: [],
});
