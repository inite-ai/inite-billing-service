/**
 * `paid-calls.ts` and `mcp-x402-calls.ts` were split into parts. Everything
 * else imports from those two paths, so what they export must stay exactly
 * what it was: a name that went missing would break an importer, and a helper
 * of a part that leaked out would become something others start to rely on.
 *
 * The two files each had a `canonical` with the same text. It is one function
 * now. The hashes taken over it are signed and stored, so its text for the
 * shapes both callers pass is pinned here as well.
 */
import * as paid from '../src/mcp/paid-calls';
import * as x402 from '../src/mcp/mcp-x402-calls';
import * as hash from '../src/mcp/paid-calls-hash';

describe('the paid-calls files after the split', () => {
  it('paid-calls exports the names it exported before, and no others', () => {
    expect(Object.keys(paid).sort()).toEqual(
      [
        'CALL_OUTCOME',
        'CLIENT_CAPABILITIES',
        'CREDIT_UNIT',
        'GET_OUTCOME',
        'KEY_LIFETIME_SECONDS',
        'MCP_VERSION',
        'PAID_CALLS',
        'PAYMENT_REQUIRED',
        'PROTOCOL_VERSION',
        'advertise',
        'authorization',
        'boundNonce',
        'callDigest',
        'canonical',
        'capability',
        'complete',
        'credits',
        'declared',
        'hasResult',
        'hashable',
        'invalidPayment',
        'isJsonRpcError',
        'keyUsed',
        'modernTool',
        'outcome',
        'priceTools',
        'refusal',
        'replay',
        'resultHash',
        'statement',
        'termsHash',
        'termsOf',
        'usedCredits',
        'x402Only',
        'x402Required',
        'x402Statement',
      ].sort(),
    );
  });

  it('mcp-x402-calls exports the names it exported before, and no others', () => {
    expect(Object.keys(x402).sort()).toEqual(
      [
        'CALL_TIMEOUT_SECONDS',
        'MIN_CALL_VALIDITY_SECONDS',
        'McpX402Calls',
        'X402_PAYMENT',
        'X402_PAYMENT_RESPONSE',
        'callFingerprint',
        'canonical',
        'usdcUnit',
        'validCallKey',
      ].sort(),
    );
  });

  it('both paths give the one canonical function', () => {
    expect(x402.canonical).toBe(paid.canonical);
    expect(paid.canonical).toBe(hash.canonical);
  });

  it('canonical text: keys by code unit, undefined members dropped, null for a hole', () => {
    const value = { b: [1, undefined, { z: null, a: 'é' }], a: undefined, A: 1.5, '': true };
    expect(paid.canonical(value)).toBe('{"":true,"A":1.5,"b":[1,null,{"a":"é","z":null}]}');
    expect(paid.canonical(undefined)).toBe('null');
  });

  // Each expected value is SHA-256 of the canonical text written out by hand.
  it('the digests over it are those of the hand-written canonical text', () => {
    expect(paid.termsHash({ b: 1, a: '2' })).toBe(
      '58d563c66ca0e46828def23887d2609668e0cdab0af912ec649ac4b2d0473aa0',
    );
    expect(paid.boundNonce('abc', 'key-1')).toBe(
      '0x2278c1d5e9f51bac31559c73f6fc671c0a1322ebc3d551b8f52f97116a70d670',
    );
    expect(
      paid.callDigest({
        server: 's',
        method: 'tools/call',
        params: { name: 't', _meta: { left: 'out' } },
      }),
    ).toBe('6fca52601f263dcb3afef7e134f64ef1722b0b7ee434b2a9c18bbe7140c71188');
    expect(
      x402.callFingerprint({
        server: 'https://s',
        tool: 't',
        arguments: { q: 'x' },
        payTo: '0xABC',
        asset: 'asset-1',
        max: '5',
        operationKey: 'key-1',
      }),
    ).toBe('6c025dc1247e9eba9c0554c917c3659c040d304041260f73b3647225a53ad75b');
  });
});
