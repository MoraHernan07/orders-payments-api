import { z } from 'zod';

export const CreateOrderBody = z
  .object({
    customerEmail: z.email().transform((email) => email.toLowerCase()),
    items: z
      .array(
        z
          .object({
            sku: z.string().trim().min(1).max(64),
            quantity: z.number().int().min(1).max(100),
          })
          .strict(), // rejects extra fields such as a client-sent "price"
      )
      .min(1)
      .max(20)
      .refine((items) => new Set(items.map((item) => item.sku)).size === items.length, {
        message: 'Each SKU may appear only once',
      }),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof CreateOrderBody>;

export const IdempotencyKeyHeader = z
  .string({ error: 'Idempotency-Key header is required' })
  .trim()
  .min(8, 'Idempotency-Key must be at least 8 characters')
  .max(255);

export const OrderIdParam = z.uuid({ error: 'Order id must be a UUID' });

/** Body for pay/refund. `simulate` only matters with the fake provider. */
export const SimulateBody = z
  .object({ simulate: z.enum(['succeed', 'fail']).optional() })
  .strict();
