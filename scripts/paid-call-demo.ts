/**
 * One paid MCP tool call, start to finish, on this repository's own code:
 * the gateway refuses an unpaid call with its terms, an INITE wallet signs a
 * payment for exactly those terms, the gateway takes it, runs the tool and
 * says what it charged; then the same key is refused, and a changed price is
 * refused.
 *
 *   npm run demo:paid-call
 *
 * The gateway (`McpProxyService`), the x402 checks and the wallet
 * (`AgentPaymentsService`) are the real ones. Three things are stand-ins, so
 * that it runs with no database, no Turnkey and no money: the tables are in
 * memory, the wallet's key is a local one, and the chain accepts whatever it
 * is sent. The operator's tool is a function that answers "sunny". The key the
 * gateway signs its offers and receipts with is made from a seal secret that
 * lives only for this run.
 *
 *   npm run demo:paid-call -- --bundle call.json
 *
 * also writes what a buyer keeps from the call (offer, receipt, terms, result
 * and the seller's DID document), for a verifier that trusts neither side:
 * github.com/inite-ai/mcp-metered-execution, verify/paid-call.mjs.
 *
 *   npm run demo:paid-call -- --live --keys ~/.inite-paid-call-live.json --bundle call.json
 *
 * settles on Base for real: the chain is the chain, and the payment is one
 * transaction of 0.02 USDC. The keys file holds three local keys (payer,
 * relayer, seller) and is made on the first run, readable by its owner only.
 * That run prints the two addresses to fund and stops: the payer needs the
 * USDC, the relayer a little ETH for the fee. Nothing is sent until both are
 * there. The database and the tool stay stand-ins. Real money, small.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  formatEther,
  formatUnits,
  getAddress,
  keccak256,
  parseTransaction,
  verifyTypedData,
  type Hex,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import * as ssrf from '../src/workers/ssrf-guard';
import * as pinned from '../src/workers/pinned-post';

// A stand-in for the secret that seals billing's keys: the signing key is made from it.
process.env.KEY_SEAL_SECRET ??= randomBytes(32).toString('base64');

const toolRuns: string[] = [];
(ssrf as any).assertPublicUrl = async () => ({ ok: true, addresses: ['203.0.113.10'] });
(pinned as any).postToPinnedAddress = async (request: { body: string }) => {
  const asked = JSON.parse(request.body);
  toolRuns.push(JSON.stringify(asked.params?.arguments ?? {}));
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: asked.id,
      result: { content: [{ type: 'text', text: 'sunny' }] },
    }),
  };
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { McpProxyService } = require('../src/mcp/mcp-proxy.service');
const { McpX402Calls } = require('../src/mcp/mcp-x402-calls');
const { declares, readChallenge } = require('./paid-call-client');
const { PAID_CALLS, boundNonce, resultHash } = require('../src/mcp/paid-calls');
const { didDocument, read, signerOf } = require('../src/mcp/signed-terms');
const { Relayer, baseClient } = require('../src/adapters/crypto/x402/relayer');
const { usdcAddress } = require('../src/adapters/crypto/x402/protocol');
const { AgentPaymentsService } = require('../src/wallet/agent-payments.service');
/* eslint-enable @typescript-eslint/no-var-requires */

/** The arguments of the one call the demo pays for. */
const ASKED = { city: 'Lisbon' };

const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const LIVE = process.argv.includes('--live');
/** What one call costs here: 2 credits at 0.01 USDC. */
const PRICE = 20_000n;
/** Enough ETH for the one settlement many times over; Base asks far less. */
const FEE_FLOOR = 20_000_000_000_000n;

/** The three local keys of a live run, made once and kept readable by the owner only. */
function liveKeys() {
  const file = (flag('--keys') ?? '~/.inite-paid-call-live.json').replace(/^~/, homedir());
  try {
    // 'wx' makes the file only if it is not there, in one step: no gap between looking and writing.
    writeFileSync(
      file,
      `${JSON.stringify({ payer: generatePrivateKey(), relayer: generatePrivateKey(), seller: generatePrivateKey() }, null, 2)}\n`,
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error: any) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const keys = JSON.parse(readFileSync(file, 'utf8'));
  return {
    file,
    payer: privateKeyToAccount(keys.payer),
    relayer: privateKeyToAccount(keys.relayer),
    seller: privateKeyToAccount(keys.seller),
  };
}
const live = LIVE ? liveKeys() : null;

const CALLS = live ? live.seller.address : getAddress('0x4444444444444444444444444444444444444444');
const RELAYER = live
  ? live.relayer.address
  : getAddress('0x3333333333333333333333333333333333333333');
const owner = live ? live.payer : privateKeyToAccount(generatePrivateKey());
const sent: Hex[] = [];

const standIn = {
  verifyTypedData: (args: any) => verifyTypedData(args),
  readContract: async ({ functionName }: any) =>
    functionName === 'authorizationState' ? false : functionName === 'nonces' ? 0n : 10_000_000n,
  call: async () => ({ data: '0x' }),
  estimateGas: async () => 80_000n,
  estimateFeesPerGas: async () => ({ maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n }),
  getTransactionCount: async () => sent.length,
  sendRawTransaction: async ({ serializedTransaction }: any) => {
    sent.push(serializedTransaction);
    return keccak256(serializedTransaction);
  },
  waitForTransactionReceipt: async ({ hash }: any) => ({
    status: 'success',
    transactionHash: hash,
    gasUsed: 70_000n,
    effectiveGasPrice: 10_000_000n,
  }),
} as unknown as PublicClient;

/** Base itself, counting what is sent to it. */
function realChain(): PublicClient {
  const real = baseClient(flag('--rpc'));
  return Object.assign(Object.create(real), {
    sendRawTransaction: async (args: any) => {
      const hash = await real.sendRawTransaction(args);
      sent.push(hash);
      return hash;
    },
  }) as PublicClient;
}
const chain = live ? realChain() : standIn;

/** A live run sends nothing until the payer holds the price and the relayer the fee. */
async function funded() {
  if (!live) return true;
  const usdc = (await chain.readContract({
    address: usdcAddress(),
    abi: [
      {
        type: 'function',
        name: 'balanceOf',
        stateMutability: 'view',
        inputs: [{ name: 'a', type: 'address' }],
        outputs: [{ type: 'uint256' }],
      },
    ],
    functionName: 'balanceOf',
    args: [live.payer.address],
  })) as bigint;
  const eth = await chain.getBalance({ address: live.relayer.address });
  console.log(`Live on Base. Keys: ${live.file}`);
  console.log(
    `  payer   ${live.payer.address}  holds ${formatUnits(usdc, 6)} USDC, needs ${formatUnits(PRICE, 6)}`,
  );
  console.log(
    `  relayer ${live.relayer.address}  holds ${formatEther(eth)} ETH, needs ${formatEther(FEE_FLOOR)}`,
  );
  console.log(`  seller  ${live.seller.address}  is paid the ${formatUnits(PRICE, 6)} USDC`);
  if (usdc >= PRICE && eth >= FEE_FLOOR) return true;
  console.log(
    '\nNot funded: send USDC on Base to the payer and ETH on Base to the relayer, then run again.',
  );
  return false;
}

const claims: any[] = [];
/** The kept-answers table, in memory. Answers are sealed under a key made for this run. */
function keptAnswers() {
  process.env.KEY_SEAL_SECRET ||= randomBytes(32).toString('base64');
  const rows: any[] = [];
  const at = (where: any) => {
    const k = where.mcpServerId_userId_operationKey;
    return rows.find(
      (r) =>
        r.mcpServerId === k.mcpServerId &&
        r.userId === k.userId &&
        r.operationKey === k.operationKey,
    );
  };
  return {
    findUnique: async ({ where }: any) => at(where) ?? null,
    upsert: async ({ where, create }: any) => at(where) ?? (rows.push(create), create),
    deleteMany: async () => ({ count: 0 }),
  };
}

export function gateway(creditPrice: string) {
  const x402Payment = {
    create: async ({ data }: any) => {
      const taken = claims.some(
        (r) =>
          (r.payer === data.payer && r.nonce === data.nonce) ||
          (r.mcpServerId === data.mcpServerId && r.callKey === data.callKey),
      );
      if (taken) throw Object.assign(new Error('unique'), { code: 'P2002' });
      const made = {
        id: `claim-${claims.length + 1}`,
        status: 'claimed',
        txHash: null,
        createdAt: new Date(),
        ...data,
      };
      claims.push(made);
      return made;
    },
    findUnique: async ({ where }: any) =>
      claims.find((r) =>
        where.payer_nonce
          ? r.payer === where.payer_nonce.payer && r.nonce === where.payer_nonce.nonce
          : r.mcpServerId === where.mcpServerId_callKey.mcpServerId &&
            r.callKey === where.mcpServerId_callKey.callKey,
      ) ?? null,
    findMany: async () => claims,
    update: async ({ where, data }: any) =>
      Object.assign(
        claims.find((r) => r.id === where.id),
        data,
      ),
    delete: async () => undefined,
    deleteMany: async () => ({ count: 0 }),
  };
  const prisma: any = {
    mcpServer: {
      findFirst: async () => ({
        id: '11111111-1111-4111-8111-111111111111',
        serviceId: 'svc-a',
        slug: 'weather',
        name: 'Weather tools',
        upstreamUrl: 'https://tools.example.com/mcp',
        upstreamHeaders: {},
        isActive: true,
        pricingMode: 'per_call',
        creditsPerCall: 2,
        toolPrices: null,
        x402CreditPrice: creditPrice,
        featureCode: null,
        requiredEntitlement: null,
        priceCode: null,
      }),
    },
    mcpCall: { create: async () => ({ id: `call-${Date.now()}` }) },
    paymentProvider: {
      findUnique: async () => ({
        isActive: true,
        config: {
          wallets: { BASE: getAddress('0x2222222222222222222222222222222222222222') },
          x402: { organizationId: 'org', relayerAddress: RELAYER, callsAddress: CALLS },
        },
      }),
    },
    x402Payment,
    mcpKeptAnswer: keptAnswers(),
    $executeRaw: async () => undefined,
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const config: any = {
    get: (k: string) =>
      k === 'MCP_PAID_CALLS_ENABLED' ||
      k === 'MCP_X402_CALLS_ENABLED' ||
      k === 'MCP_KEEP_ANSWERS_ENABLED'
        ? 'true'
        : k === 'FRONTEND_URL'
          ? 'https://billing.example'
          : undefined,
  };
  const calls = new McpX402Calls(prisma, config);
  const signer = {
    address: RELAYER,
    signTransaction: async (unsigned: Hex) =>
      live ? live.relayer.signTransaction(parseTransaction(unsigned) as any) : unsigned,
  };
  (calls as any).settlements.relayer = async () => new Relayer(signer as any, chain);
  const none = async () => null;
  return new McpProxyService(
    prisma,
    { getBalance: async () => ({ balance: 0 }), chargeByKey: none, consume: none } as any,
    { getUserEntitlementsByUserId: async () => [] } as any,
    { createSession: none } as any,
    config,
    undefined,
    calls,
  );
}

function wallet() {
  const payments: any[] = [];
  const prisma: any = {
    walletAgentPayment: {
      findFirst: async ({ where }: any) =>
        payments.find((p) =>
          where.OR.some(
            (match: any) =>
              match.nonce === p.nonce ||
              (match.operationHash && match.operationHash === p.operationHash),
          ),
        ) ?? null,
      findMany: async () => [],
      create: async ({ data }: any) => {
        const made = { id: `pay-${payments.length + 1}`, status: 'signing', txHash: null, ...data };
        payments.push(made);
        return made;
      },
      update: async ({ where, data }: any) =>
        Object.assign(
          payments.find((p) => p.id === where.id),
          data,
        ),
    },
    wallet: { findUniqueOrThrow: async () => ({ agentDailyRaw: null, agentMonthlyRaw: null }) },
    walletAgent: { update: async () => undefined },
    $executeRaw: async () => undefined,
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const agents: any = {
    enter: async () => ({
      wallet: { id: 'w-1', address: owner.address, subOrganizationId: 'sub-1' },
      agent: {
        id: 'agent-1',
        walletId: 'w-1',
        agentDid: 'did:web:auth.example:agents:a',
        status: 'active',
        limits: { perPayment: '2', daily: '3', monthly: '50' },
      },
    }),
    spentSince: async () => payments.reduce((sum, p) => sum + BigInt(p.valueRaw), 0n),
    accountUrl: () => 'https://auth.example/account',
  };
  const service = new AgentPaymentsService(prisma, agents);
  (service as any).signPayload = async (_w: unknown, _a: unknown, text: string) => {
    const td = JSON.parse(text);
    const { EIP712Domain: _domain, ...types } = td.types;
    return owner.signTypedData({
      domain: td.domain,
      types,
      primaryType: td.primaryType,
      message: td.message,
    });
  };
  if (!live) (service as any).usdcBalance = async () => 10_000_000n;
  else {
    (service as any).usdcBalance = async (address: Hex) =>
      chain.readContract({
        address: usdcAddress(),
        abi: [
          {
            type: 'function',
            name: 'balanceOf',
            stateMutability: 'view',
            inputs: [{ name: 'a', type: 'address' }],
            outputs: [{ type: 'uint256' }],
          },
        ],
        functionName: 'balanceOf',
        args: [address],
      });
  }
  (service as any).client = async () => chain;
  return service;
}

const short = (value: unknown): unknown =>
  typeof value === 'string' && value.length > 90
    ? `${value.slice(0, 40)}…(${value.length} characters)`
    : Array.isArray(value)
      ? value.map(short)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, short(v)]))
        : value;
const show = (title: string, value: unknown) =>
  console.log(`\n── ${title}\n${JSON.stringify(short(value), null, 2)}`);

async function main() {
  const caller = { userId: 'user-1', isService: false, roles: [] };
  let rpcId = 0;
  const request = (meta: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    id: ++rpcId,
    method: 'tools/call',
    params: { name: 'forecast', arguments: ASKED, _meta: { ...declares, ...meta } },
  });
  const send = async (service: any, meta?: Record<string, unknown>) => {
    const body = request(meta);
    const reply = JSON.parse(
      (await service.handle('weather', caller, body, JSON.stringify(body))).body,
    );
    if (reply.id !== body.id) throw Error('Mismatched MCP response');
    return reply;
  };

  if (!(await funded())) process.exit(2);
  console.log('A paid MCP tool call. Gateway and wallet are the real code; the database, the');
  console.log(
    live
      ? 'tool and the keys are local. The chain is Base: the payment is a real transaction.'
      : 'wallet key and the chain are stand-ins (see the top of this file).',
  );

  const service = gateway('10000');
  const refused = await send(service);
  const offered = readChallenge(refused);
  show(
    '1. The agent calls the tool with no payment. The gateway refuses, with its terms',
    refused.result ?? refused.error,
  );
  console.log(`\n   the operator's tool has run ${toolRuns.length} times`);

  // A live nonce is spent for good, so a live run needs a key no run has used.
  const key = live ? `call_${randomBytes(16).toString('hex')}` : 'call_0123456789abcdef';
  const signed = await wallet().signToolPayment(
    { ownerDid: 'did:owner', agentDid: 'did:web:auth.example:agents:a' },
    {
      server: 'https://93.184.216.34/mcp/s/weather',
      tool: 'forecast',
      arguments: ASKED,
      paymentRequired: offered,
      maxAmount: '0.05',
      operationKey: key,
    },
  );
  show(
    '2. The wallet checks the terms against the agent’s limits and signs. What it hands back',
    signed,
  );

  const paid = await send(service, signed.meta);
  show(
    '3. The agent sends the call again with that in _meta. The result, with the statement',
    paid.result,
  );
  console.log(
    `\n   the operator's tool has run ${toolRuns.length} time; transactions sent: ${sent.length}`,
  );

  const again = await send(service, signed.meta);
  show(
    '4. The answer is lost and the agent sends the same call under the same key. It gets the answer it paid for, marked replayed',
    again.result ?? again.error,
  );
  console.log(
    `\n   the operator's tool has run ${toolRuns.length} time; transactions sent: ${sent.length}`,
  );

  const fresh = await wallet().signToolPayment(
    { ownerDid: 'did:owner', agentDid: 'did:web:auth.example:agents:a' },
    {
      server: 'https://93.184.216.34/mcp/s/weather',
      tool: 'forecast',
      arguments: ASKED,
      paymentRequired: offered,
      maxAmount: '0.05',
      operationKey: live ? `call_${randomBytes(16).toString('hex')}` : 'call_fedcba9876543210',
    },
  );
  const changed = await send(gateway('5000'), fresh.meta);
  show(
    '5. The price changes between the terms and the payment. Refused, with the terms in force',
    changed.result ?? changed.error,
  );
  console.log(
    `\n   the operator's tool has run ${toolRuns.length} time; transactions sent: ${sent.length}`,
  );

  // What the buyer now holds, and what somebody who trusts neither side can check.
  const x402Terms = offered.terms.find((t: any) => t.method === 'x402');
  const did = didDocument(
    signerOf('11111111-1111-4111-8111-111111111111', 'https://billing.example/mcp/s/weather'),
  );
  const jwk = did.verificationMethod[0].publicKeyJwk;
  const offer = read(x402Terms.offer.signature, jwk)?.payload;
  const receipt = read(paid.result._meta[PAID_CALLS].receipt.signature, jwk)?.payload;
  const proven =
    Boolean(offer && receipt) &&
    offer.termsHash === receipt.termsHash &&
    boundNonce(receipt.termsHash, receipt.operationKey) === receipt.nonce &&
    resultHash(paid.result) === receipt.resultHash;
  show('6. What the gateway signed. The offer, from the refusal in step 1', offer);
  show('   and the receipt, from the result in step 3', receipt);
  console.log(
    `\n   both verify under the key in the server's DID document: ${Boolean(offer && receipt)}` +
      `\n   offer and receipt name the same terms: ${offer?.termsHash === receipt?.termsHash}` +
      `\n   the payer's nonce is SHA-256(JCS({operationKey, termsHash})), so the payer signed for these terms: ${
        receipt && boundNonce(receipt.termsHash, receipt.operationKey) === receipt.nonce
      }` +
      `\n   the answer is the one the receipt names: ${
        receipt && resultHash(paid.result) === receipt.resultHash
      }`,
  );
  const at = process.argv.indexOf('--bundle');
  if (at > 0 && process.argv[at + 1]) {
    writeFileSync(
      process.argv[at + 1],
      `${JSON.stringify(
        {
          offer: x402Terms.offer.signature,
          receipt: paid.result._meta[PAID_CALLS].receipt.signature,
          did,
          terms: x402Terms.terms,
          // What was asked for: a verifier checks it against `argumentsHash` in the terms.
          arguments: ASKED,
          result: paid.result,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`\n   written to ${process.argv[at + 1]}`);
  }

  if (
    !proven ||
    toolRuns.length !== 1 ||
    sent.length !== 1 ||
    !paid.result ||
    again.result?._meta?.['ai.inite/paid-calls']?.replayed !== true ||
    changed.result?._meta?.[PAID_CALLS]?.reason !== 'terms_changed'
  ) {
    console.error('\nNot what was expected.');
    process.exit(1);
  }
}

if (require.main === module)
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
