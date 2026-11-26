import express, { Router } from 'express';
import { AppError } from '../../http/errors';
import { logger } from '../../config/logger';
import { SIGNATURE_HEADER, verifySignature } from '../../providers/signature';
import type { WebhookService } from './webhooks.service';

/**
 * Mounted BEFORE express.json(): the signature is computed over the exact raw
 * bytes, and parsing then re-serializing JSON could change them.
 */
export function webhooksRouter({ webhooks, secret }: { webhooks: WebhookService; secret: string }): Router {
  const router = Router();

  router.post('/fake-provider', express.raw({ type: 'application/json', limit: '100kb' }), async (req, res) => {
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    const check = verifySignature({ header: req.get(SIGNATURE_HEADER), payload: rawBody, secret });
    if (!check.ok) {
      logger.warn('webhook_rejected', { reason: check.reason });
      throw new AppError(400, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
    }

    let event: unknown;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }

    const result = await webhooks.handle(event);
    // 200 for duplicates too: the provider must stop retrying an event we already have.
    res.status(200).json({ received: true, ...result });
  });

  return router;
}
