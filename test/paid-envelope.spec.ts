import { mcpNameHeader, paidEnvelopeError } from '../src/mcp/paid-envelope';
import { declares, readChallenge } from '../scripts/paid-call-client';
import { MCP_VERSION, PAID_CALLS, PROTOCOL_VERSION } from '../src/mcp/paid-calls';

describe('paid MCP envelope', () => {
  const headers = {
    'mcp-method': 'tools/call',
    'mcp-name': 'read',
    'mcp-protocol-version': MCP_VERSION,
  };
  const call = { method: 'tools/call', params: { name: 'read', _meta: declares } };
  it('checks the HTTP method, name and revision before any payment', () => {
    expect(paidEnvelopeError(call, headers)).toBeUndefined();
    for (const key of Object.keys(headers))
      expect(paidEnvelopeError(call, { ...headers, [key]: 'different' })).toMatchObject({
        code: -32020,
      });
    expect(
      paidEnvelopeError(
        {
          ...call,
          params: { ...call.params, _meta: { ...declares, [PROTOCOL_VERSION]: undefined } },
        },
        headers,
      ),
    ).toMatchObject({ code: -32602 });
    for (const name of ['вызов', '=?base64?YWJj?=', ' query ']) {
      expect(
        paidEnvelopeError(
          { ...call, params: { ...call.params, name } },
          { ...headers, 'mcp-name': mcpNameHeader(name) },
        ),
      ).toBeUndefined();
    }
  });
  it('accepts matching challenges on either version and rejects incomplete or inconsistent offers', () => {
    const terms = { tool: 'read' };
    const info = { terms, termsHash: 'test' };
    const option = { amount: '20000' };
    const data = {
      reason: 'payment_required',
      accepts: [{ method: 'x402', ...option }],
      terms: [{ method: 'x402', ...info }],
    };
    const required = { x402Version: 2, accepts: [option], extensions: { [PAID_CALLS]: { info } } };
    const result = {
      resultType: 'complete',
      isError: true,
      _meta: { [PAID_CALLS]: data },
      structuredContent: required,
      content: [{ type: 'text', text: JSON.stringify(required) }],
    };
    expect(readChallenge({ result })).toEqual(data);
    expect(readChallenge({ error: { code: -32402, data } })).toEqual(data);
    expect(() => readChallenge({ result: { ...result, resultType: 'input_required' } })).toThrow();
    expect(() => readChallenge({ result: { ...result, content: [] } })).toThrow();
    data.accepts[0].amount = '30000';
    expect(() => readChallenge({ result })).toThrow();
  });
});
