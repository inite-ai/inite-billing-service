/**
 * One real paid MCP tool call against a running gateway: USDC on Base moves.
 *
 * `npm run demo:paid-call` shows the same exchange with stand-ins. This is
 * the payer's side alone, against a gateway that is really deployed with
 * calls paid by x402 switched on (docs/x402.md, "A live paid call"). The
 * payer is a plain key that holds USDC on Base; it needs no ETH, the
 * gateway's relayer pays the gas.
 *
 *   MCP_URL=https://…/mcp/s/<slug>  MCP_TOKEN=…  PAYER_PRIVATE_KEY=0x…  \
 *   TOOL=forecast  ARGS='{"city":"Lisbon"}'  MAX_USDC=0.05  \
 *   npm run paid-call:live            # shows the terms and stops
 *   npm run paid-call:live -- --pay   # signs and sends the paid call
 *
 * Nothing is signed without `--pay`, for more than MAX_USDC, or for terms
 * that do not match the call. The key is read from the environment and never
 * printed. Only the `exact` scheme: a price that is a maximum is refused here.
 */
import { randomBytes } from 'node:crypto';
import { formatUnits, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Authorization, typedData } from '../src/adapters/crypto/x402/protocol';
import { boundNonce, PAID_CALLS, MCP_VERSION } from '../src/mcp/paid-calls';
import { mcpNameHeader } from '../src/mcp/paid-envelope';
import { declares, readChallenge } from './paid-call-client';
import { paymentHeader } from '../src/wallet/x402-client';
import { statedTermsHash, toolMeta, toolTerms } from '../src/wallet/tool-payment';

const need = (name: string) => {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. See the top of scripts/paid-call-live.ts.`);
    process.exit(2);
  }
  return value;
};

/** The JSON-RPC response in an answer that is one JSON message or an event stream. */
function message(contentType: string, body: string): any {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body);
  const events = body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n'),
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data));
  const found = events.find((e) => e && ('result' in e || 'error' in e));
  if (!found) throw new Error('The stream carried no JSON-RPC response');
  return found;
}

async function main() {
  const url = need('MCP_URL');
  const token = need('MCP_TOKEN');
  const tool = need('TOOL');
  const args = JSON.parse(process.env.ARGS ?? '{}');
  const max = parseUnits(need('MAX_USDC'), 6);
  const pay = process.argv.includes('--pay');

  let id = 0;
  const send = async (meta: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': MCP_VERSION,
        'Mcp-Method': 'tools/call',
        'Mcp-Name': mcpNameHeader(tool),
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method: 'tools/call',
        params: { name: tool, arguments: args, _meta: { ...declares, ...meta } },
      }),
    });
    const body = await response.text();
    if (!response.ok)
      throw new Error(`The gateway answered ${response.status}: ${body.slice(0, 300)}`);
    const reply = message(response.headers.get('content-type') ?? '', body);
    if (reply.jsonrpc !== '2.0' || reply.id !== id) throw Error('Mismatched MCP response');
    return reply;
  };

  const unpaid = await send({});
  const offered = readChallenge(unpaid);
  const terms = toolTerms(offered, { upto: false });
  const named = statedTermsHash(offered, { tool, arguments: args }, terms);
  console.log(`Price: ${formatUnits(terms.amount, 6)} USDC, paid to ${terms.payTo}`);
  console.log(`Terms: ${named ?? 'not stated with a hash'}`);
  if (terms.amount > max) throw new Error(`That is more than MAX_USDC (${process.env.MAX_USDC})`);
  if (!pay) {
    console.log('Nothing signed. Run again with -- --pay to pay it.');
    return;
  }

  if (!named) throw Error('Cannot bind payment without stated terms');
  const key = `live_${randomBytes(12).toString('hex')}`;
  const payer = privateKeyToAccount(need('PAYER_PRIVATE_KEY') as `0x${string}`);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const authorization: Authorization = {
    from: payer.address,
    to: terms.payTo,
    value: terms.amount,
    validAfter: now - 60n,
    validBefore: now + BigInt(terms.maxTimeoutSeconds),
    nonce: boundNonce(named, key),
  };
  const signature = await payer.signTypedData(typedData(authorization));
  const meta = toolMeta({
    header: paymentHeader(terms, authorization, signature),
    key,
    max: terms.amount,
    termsHash: named,
    bound: true,
  });
  console.log(`Payer: ${payer.address}. Key: ${key}. Sending the paid call…`);

  const paid = await send(meta);
  const statement = paid.result?._meta?.[PAID_CALLS];
  if (!statement?.charged || statement.replayed !== false) {
    console.log(JSON.stringify(paid, null, 2));
    throw new Error('The call was not paid');
  }
  console.log(JSON.stringify({ content: paid.result.content, statement }, null, 2));
  const tx = statement.settlement?.transaction;
  if (tx) console.log(`\nhttps://basescan.org/tx/${tx}`);

  const again = await send(meta);
  const replayed = again.result?._meta?.['ai.inite/paid-calls']?.replayed === true;
  console.log(
    replayed
      ? '\nThe same key again: the kept answer, replayed; nothing more was charged'
      : `\nThe same key again: ${again.error?.data?.reason ?? 'NOT REFUSED'}` +
          (again.error?.data?.charged ? `, charged ${again.error.data.charged.amount} once` : ''),
  );
  if (!replayed && again.error?.data?.reason !== 'key_used') process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
