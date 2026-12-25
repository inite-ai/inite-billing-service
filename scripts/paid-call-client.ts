import { isDeepStrictEqual } from 'node:util';
import {
  CLIENT_CAPABILITIES,
  MCP_VERSION,
  PAID_CALLS,
  PAYMENT_REQUIRED,
  PROTOCOL_VERSION,
} from '../src/mcp/paid-calls';

export const declares = {
  [PROTOCOL_VERSION]: MCP_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'inite-paid-calls', version: '0.2.0' },
  [CLIENT_CAPABILITIES]: { extensions: { [PAID_CALLS]: { methods: ['x402'] } } },
};

// Read both formats while deployments roll. Never treat an arbitrary
// tool error, a settlement failure or a price change as a fresh quote.
export function readChallenge(reply: any) {
  const { error, result } = reply;
  if (error?.code === PAYMENT_REQUIRED && !result && error.data?.reason === 'payment_required')
    return error.data;
  const data = result?._meta?.[PAID_CALLS];
  const x402 = result?.structuredContent;
  if (
    error ||
    result?.resultType !== 'complete' ||
    result.isError !== true ||
    data?.reason !== 'payment_required' ||
    x402?.x402Version !== 2 ||
    result.content?.[0]?.type !== 'text' ||
    !isDeepStrictEqual(JSON.parse(result.content[0].text), x402)
  )
    throw Error('Expected an unpaid tool challenge');
  const candidate = data.accepts?.find((item: any) => item.method === 'x402');
  const row = data.terms?.find((item: any) => item.method === 'x402');
  const signed = x402.extensions?.[PAID_CALLS]?.info;
  if (
    !candidate ||
    !row ||
    !signed ||
    !isDeepStrictEqual(candidate, { ...x402.accepts?.[0], method: 'x402' }) ||
    !isDeepStrictEqual(row.terms, signed.terms) ||
    row.termsHash !== signed.termsHash
  )
    throw Error('Inconsistent x402 payment terms');
  return data;
}
