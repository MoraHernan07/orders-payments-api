import { orderStateMachine, paymentStateMachine } from '../../src/domain/state-machine';
import { AppError } from '../../src/http/errors';

describe('order state machine', () => {
  it.each([
    ['pending', 'paid'],
    ['pending', 'cancelled'],
    ['paid', 'refunded'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(orderStateMachine.can(from, to)).toBe(true);
  });

  it.each([
    ['paid', 'pending'],
    ['paid', 'cancelled'],
    ['cancelled', 'paid'],
    ['refunded', 'paid'],
    ['pending', 'refunded'],
  ] as const)('rejects %s -> %s', (from, to) => {
    expect(orderStateMachine.can(from, to)).toBe(false);
  });

  it('assert throws a 409 AppError with a stable code', () => {
    expect.assertions(3);
    try {
      orderStateMachine.assert('cancelled', 'paid');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(409);
      expect((error as AppError).code).toBe('INVALID_ORDER_TRANSITION');
    }
  });

  it('final states have no way out', () => {
    expect(orderStateMachine.next('cancelled')).toEqual([]);
    expect(orderStateMachine.next('refunded')).toEqual([]);
  });
});

describe('payment state machine', () => {
  it('a failed payment is final', () => {
    expect(paymentStateMachine.next('failed')).toEqual([]);
  });

  it('a refund can fail and return the payment to succeeded', () => {
    expect(paymentStateMachine.can('refund_pending', 'succeeded')).toBe(true);
  });

  it('cannot refund a payment that never succeeded', () => {
    expect(paymentStateMachine.can('pending', 'refund_pending')).toBe(false);
  });
});
