import { Router } from 'express';
import { z } from 'zod';
import type { FakePaymentProvider } from '../../providers/fake-provider';
import { notFound } from '../../http/errors';

/**
 * Development-only helpers to control the fake provider (never mounted in production).
 * Used in the demo to resend webhooks and prove they are not applied twice.
 */
export function devRouter(fakeProvider: FakePaymentProvider): Router {
  const router = Router();

  router.post('/fake-provider/payments/:providerPaymentId/redeliver', async (req, res) => {
    const id = z.string().min(1).parse(req.params.providerPaymentId);
    if (fakeProvider.eventsFor(id).length === 0) throw notFound('Provider payment');
    res.json({ redelivered: await fakeProvider.redeliver(id) });
  });

  return router;
}
