import { buildSignatureHeader, computeSignature, verifySignature } from '../../src/providers/signature';

const secret = 'unit_test_secret_value';
const payload = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded' });
const now = 1_800_000_000;

describe('webhook signature', () => {
  it('accepts a correctly signed payload', () => {
    const header = buildSignatureHeader(secret, payload, now);
    expect(verifySignature({ header, payload, secret, now })).toEqual({ ok: true });
  });

  it('accepts a Buffer payload (raw request body)', () => {
    const header = buildSignatureHeader(secret, payload, now);
    expect(verifySignature({ header, payload: Buffer.from(payload), secret, now }).ok).toBe(true);
  });

  it('rejects a payload changed after signing', () => {
    const header = buildSignatureHeader(secret, payload, now);
    const tampered = payload.replace('succeeded', 'failed');
    expect(verifySignature({ header, payload: tampered, secret, now })).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rejects a signature made with another secret', () => {
    const header = buildSignatureHeader('attacker_secret_value', payload, now);
    expect(verifySignature({ header, payload, secret, now })).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it('rejects an old timestamp (replay attack)', () => {
    const header = buildSignatureHeader(secret, payload, now - 301);
    expect(verifySignature({ header, payload, secret, now })).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  it('rejects a timestamp swapped into a valid signature', () => {
    const signature = computeSignature(secret, now - 1000, payload);
    const header = `t=${now},v1=${signature}`;
    expect(verifySignature({ header, payload, secret, now })).toEqual({ ok: false, reason: 'signature_mismatch' });
  });

  it.each([
    [undefined, 'missing_header'],
    ['', 'missing_header'],
    ['garbage', 'malformed_header'],
    [`t=${now},v1=abc`, 'malformed_header'],
    [`t=soon,v1=${'a'.repeat(64)}`, 'malformed_header'],
  ])('rejects header %p as %s', (header, reason) => {
    expect(verifySignature({ header, payload, secret, now })).toEqual({ ok: false, reason });
  });
});
