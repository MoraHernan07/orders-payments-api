import crypto from 'node:crypto';

export const SIGNATURE_HEADER = 'provider-signature';
export const DEFAULT_TOLERANCE_SECONDS = 300;

/** HMAC-SHA256 over "timestamp.body". The timestamp is signed too, so it cannot be swapped. */
export function computeSignature(secret: string, timestamp: number, payload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest('hex');
}

/** Header format: `t=<unix seconds>,v1=<hex signature>` (same idea as Stripe). */
export function buildSignatureHeader(secret: string, payload: string | Buffer, timestamp = nowSeconds()): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, payload)}`;
}

export type VerifyFailure = 'missing_header' | 'malformed_header' | 'timestamp_out_of_tolerance' | 'signature_mismatch';
export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure };

export interface VerifyInput {
  header: string | undefined;
  payload: string | Buffer;
  secret: string;
  toleranceSeconds?: number;
  now?: number;
}

export function verifySignature({
  header,
  payload,
  secret,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
  now = nowSeconds(),
}: VerifyInput): VerifyResult {
  if (!header) return { ok: false, reason: 'missing_header' };

  const parts = new Map(
    header.split(',').map((part) => {
      const index = part.indexOf('=');
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()] as const;
    }),
  );
  const timestamp = Number(parts.get('t'));
  const signature = parts.get('v1') ?? '';

  if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) {
    return { ok: false, reason: 'malformed_header' };
  }
  // Rejects old captured requests being replayed later.
  if (Math.abs(now - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }

  const expected = Buffer.from(computeSignature(secret, timestamp, payload), 'hex');
  const received = Buffer.from(signature, 'hex');
  // Constant-time comparison: does not leak how many characters matched.
  if (!crypto.timingSafeEqual(expected, received)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
