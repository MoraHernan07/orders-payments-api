import type { OrderStatus, PaymentStatus } from '../../domain/state-machine';

// Database rows (snake_case, as Postgres returns them)

export interface OrderRow {
  id: string;
  customer_email: string;
  status: OrderStatus;
  total_cents: number;
  currency: string;
  created_at: Date;
  updated_at: Date;
}

export interface OrderItemRow {
  sku: string;
  name: string;
  quantity: number;
  unit_price_cents: number;
}

export interface PaymentRow {
  id: string;
  order_id: string;
  provider: string;
  provider_payment_id: string | null;
  status: PaymentStatus;
  amount_cents: number;
  currency: string;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

// API responses (camelCase, what clients see)

export interface PaymentView {
  id: string;
  status: PaymentStatus;
  provider: string;
  providerPaymentId: string | null;
  amountCents: number;
  currency: string;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrderView {
  id: string;
  status: OrderStatus;
  customerEmail: string;
  totalCents: number;
  currency: string;
  items: { sku: string; name: string; quantity: number; unitPriceCents: number; lineTotalCents: number }[];
  payments: PaymentView[];
  createdAt: string;
  updatedAt: string;
}

export function toPaymentView(row: PaymentRow): PaymentView {
  return {
    id: row.id,
    status: row.status,
    provider: row.provider,
    providerPaymentId: row.provider_payment_id,
    amountCents: row.amount_cents,
    currency: row.currency,
    failureReason: row.failure_reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toOrderView(order: OrderRow, items: OrderItemRow[], payments: PaymentRow[]): OrderView {
  return {
    id: order.id,
    status: order.status,
    customerEmail: order.customer_email,
    totalCents: order.total_cents,
    currency: order.currency,
    items: items.map((item) => ({
      sku: item.sku,
      name: item.name,
      quantity: item.quantity,
      unitPriceCents: item.unit_price_cents,
      lineTotalCents: item.unit_price_cents * item.quantity,
    })),
    payments: payments.map(toPaymentView),
    createdAt: order.created_at.toISOString(),
    updatedAt: order.updated_at.toISOString(),
  };
}
