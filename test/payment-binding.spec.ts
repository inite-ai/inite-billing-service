import { boundNonce, validKey } from '../src/wallet/payment-binding';
import { agentPolicy, checkLimits, limitsFromGrant } from '../src/wallet/agent-limits';

const base = {
  payer: 'agent-1',
  from: '0x1111111111111111111111111111111111111111',
  method: 'POST',
  url: 'https://shop.example/article',
  body: '{"id":7}',
  asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  payTo: '0x5555555555555555555555555555555555555555',
  value: 1_500_000n,
  key: 'order-2026-12-03-article-1',
};

describe('a payment bound to its request', () => {
  it('signs the same nonce for the same request under the same key', () => {
    expect(boundNonce(base)).toBe(boundNonce({ ...base }));
    expect(boundNonce(base)).toMatch(/^0x[0-9a-f]{64}$/);
    // Addresses and the method are compared as values, not as spellings.
    expect(boundNonce({ ...base, method: 'post', payTo: base.payTo.toUpperCase() })).toBe(
      boundNonce(base),
    );
  });

  it('is another payment when the same request is priced as a maximum', () => {
    // An exact payment spends a USDC nonce, an `upto` one a Permit2 nonce.
    // The same 32 bytes could be settled once in each, and were recorded and
    // counted against the limits once.
    const exact = boundNonce(base);
    const upto = boundNonce({ ...base, scheme: 'upto' });
    expect(upto).not.toBe(exact);
    expect(upto).toBe(boundNonce({ ...base, scheme: 'upto' }));
    // The nonce of an exact payment is what it was before schemes were told apart.
    expect(boundNonce({ ...base, scheme: undefined })).toBe(exact);
  });

  it('gives another nonce when anything that was approved differs', () => {
    const first = boundNonce(base);
    const changed = [
      { payer: 'agent-2' },
      { from: '0x2222222222222222222222222222222222222222' },
      { method: 'PUT' },
      { url: 'https://shop.example/article?x=1' },
      { body: '{"id":8}' },
      { body: undefined },
      { payTo: '0x6666666666666666666666666666666666666666' },
      { value: 1_500_001n },
      { key: 'order-2026-12-03-article-2' },
    ].map((change) => boundNonce({ ...base, ...change }));
    expect(new Set([first, ...changed]).size).toBe(changed.length + 1);
  });

  it('cannot be steered by moving text between fields', () => {
    expect(
      boundNonce({ ...base, url: 'https://shop.example/a', key: 'bcdefghijklmnopq' }),
    ).not.toBe(boundNonce({ ...base, url: 'https://shop.example/ab', key: 'cdefghijklmnopq' }));
  });

  it('takes keys of 16 to 128 visible characters only', () => {
    expect(validKey('0123456789abcdef')).toBe(true);
    expect(validKey('x'.repeat(128))).toBe(true);
    expect(validKey('short')).toBe(false);
    expect(validKey('x'.repeat(129))).toBe(false);
    expect(validKey('has a space in it!!')).toBe(false);
    expect(validKey(42)).toBe(false);
  });

  it('requires an explicit operation key before authorizing a payment', () => {
    expect(validKey(undefined)).toBe(false);
  });
});

describe('payees an agent may pay', () => {
  const limits = { perPayment: '2', daily: '3', monthly: '50' };
  const SHOP = '0x5555555555555555555555555555555555555555';

  it('are kept lowercase, and refused when they are not addresses or too many', () => {
    expect(
      checkLimits({ ...limits, payees: [SHOP.toUpperCase().replace('0X', '0x')] }).payees,
    ).toEqual([SHOP]);
    expect(() => checkLimits({ ...limits, payees: ['shop.example'] })).toThrow();
    expect(() => checkLimits({ ...limits, payees: Array(11).fill(SHOP) })).toThrow();
    expect(checkLimits(limits).payees).toBeUndefined();
  });

  it('come from the grant, with anything that is not an address dropped', () => {
    const grant = [{ type: 'inite_wallet', payees: [SHOP, 'nope', 7] }];
    expect(limitsFromGrant(grant).payees).toEqual([SHOP]);
  });

  it('bind the signing key itself, and leave a key without a list as it was', () => {
    const open = agentPolicy({ turnkeyUserId: 'u', perPayment: '2', name: 'a' });
    expect(open.condition).not.toContain("message['to']");
    const bound = agentPolicy({
      turnkeyUserId: 'u',
      perPayment: '2',
      name: 'a',
      payees: [SHOP, '0x6666666666666666666666666666666666666666'],
    });
    expect(bound.condition).toContain(
      `&& (eth.eip_712.message['to'] == '${SHOP}' || eth.eip_712.message['to'] == '0x6666666666666666666666666666666666666666')`,
    );
  });
});
