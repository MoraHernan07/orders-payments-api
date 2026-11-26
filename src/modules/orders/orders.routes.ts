import { Router } from 'express';
import type { OrderService } from './orders.service';
import type { PaymentService } from '../payments/payments.service';
import { CreateOrderBody, IdempotencyKeyHeader, OrderIdParam, SimulateBody } from './orders.schemas';

/** HTTP layer only: validate input, call the service, choose the status code. */
export function ordersRouter({ orders, payments }: { orders: OrderService; payments: PaymentService }): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const idempotencyKey = IdempotencyKeyHeader.parse(req.get('Idempotency-Key'));
    const body = CreateOrderBody.parse(req.body);
    const { order, replayed } = await orders.createOrder(body, idempotencyKey);
    res
      .status(replayed ? 200 : 201)
      .set('Idempotent-Replayed', String(replayed))
      .location(`/orders/${order.id}`)
      .json(order);
  });

  router.get('/:id', async (req, res) => {
    res.json(await orders.getOrder(OrderIdParam.parse(req.params.id)));
  });

  router.post('/:id/pay', async (req, res) => {
    const { simulate } = SimulateBody.parse(req.body ?? {});
    const result = await payments.startPayment(OrderIdParam.parse(req.params.id), simulate);
    res.status(202).json(result); // 202 Accepted: the final result comes by webhook
  });

  router.post('/:id/cancel', async (req, res) => {
    res.json(await orders.cancelOrder(OrderIdParam.parse(req.params.id)));
  });

  router.post('/:id/refund', async (req, res) => {
    const { simulate } = SimulateBody.parse(req.body ?? {});
    const result = await payments.requestRefund(OrderIdParam.parse(req.params.id), simulate);
    res.status(202).json(result);
  });

  return router;
}
