/**
 * Checks billing's x402 `upto` code against the real Permit2, x402 proxy and
 * USDC contracts on Base: what a wallet signs (src/wallet/upto-pay.ts), what
 * the gateway reads from the wire and the calldata the relayer sends
 * (src/adapters/crypto/x402/upto.ts).
 *
 * Nothing is sent and no key of ours is used. Each case is an eth_call with a
 * state override that gives a throwaway payer USDC, so it needs only a Base
 * RPC that accepts overrides (the public one does):
 *
 *   BASE_RPC_URL=https://mainnet.base.org npm run x402:check-upto
 *
 * Run it after changing the typed data, the proxy ABI or an address. A unit
 * test cannot tell a field out of order from a correct one; the contract can.
 */
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseSignature,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

import * as protocol from '../src/adapters/crypto/x402/protocol';
import * as upto from '../src/adapters/crypto/x402/upto';
import * as pay from '../src/wallet/upto-pay';

const USDC = protocol.usdcAddress() as `0x${string}`;
const client = createPublicClient({
  chain: base,
  transport: http(process.env.BASE_RPC_URL ?? 'https://mainnet.base.org'),
});

const slot = (key: `0x${string}`, index: bigint | `0x${string}`) =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: typeof index === 'bigint' ? 'uint256' : 'bytes32' }],
      [key, index as any],
    ),
  );

async function main() {
  const payer = privateKeyToAccount(generatePrivateKey());
  const facilitator = privateKeyToAccount(generatePrivateKey()).address;
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const payee = privateKeyToAccount(generatePrivateKey()).address;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const max = 2_000_000n;

  const balanceSlot = slot(payer.address, 9n);
  const allowanceSlot = slot(upto.PERMIT2_ADDRESS, slot(payer.address, 10n));
  const funded = { [balanceSlot]: toHex(5_000_000n, { size: 32 }) };
  const approved = { ...funded, [allowanceSlot]: toHex(max, { size: 32 }) };
  const override = (stateDiff: Record<string, string>) => [
    {
      address: USDC,
      stateDiff: Object.entries(stateDiff).map(([slot, value]) => ({ slot, value })),
    },
  ];

  // The override really is the balance and the allowance.
  const erc20 = [
    {
      type: 'function',
      name: 'balanceOf',
      stateMutability: 'view',
      inputs: [{ type: 'address' }],
      outputs: [{ type: 'uint256' }],
    },
    {
      type: 'function',
      name: 'allowance',
      stateMutability: 'view',
      inputs: [{ type: 'address' }, { type: 'address' }],
      outputs: [{ type: 'uint256' }],
    },
  ] as const;
  const bal = await client.readContract({
    address: USDC,
    abi: erc20,
    functionName: 'balanceOf',
    args: [payer.address],
    stateOverride: override(approved) as any,
  });
  const alw = await client.readContract({
    address: USDC,
    abi: erc20,
    functionName: 'allowance',
    args: [payer.address, upto.PERMIT2_ADDRESS],
    stateOverride: override(approved) as any,
  });
  console.log('override balance', bal, 'allowance', alw);
  if (bal !== 5_000_000n || alw !== max) throw new Error('storage slots are not where assumed');

  // The wallet's side: plan, typed data as the JSON text given to the signer, header.
  const terms = {
    scheme: 'upto',
    amount: max,
    payTo: payee,
    facilitator,
    sponsored: true,
    accepted: {
      scheme: 'upto',
      network: protocol.X402_NETWORK,
      amount: max.toString(),
      asset: USDC,
      payTo: payee,
    },
  };
  const build = async (withPermit: boolean) => {
    const plan = {
      payment: {
        network: protocol.X402_NETWORK,
        from: payer.address,
        token: USDC,
        max,
        spender: upto.UPTO_PROXY_ADDRESS,
        nonce: BigInt(keccak256(toHex(`n${Math.random()}`))),
        deadline: now + 600n,
        to: payee,
        facilitator,
        validAfter: now - 600n,
      },
      ...(withPermit
        ? {
            permit: {
              owner: payer.address,
              spender: upto.PERMIT2_ADDRESS,
              value: max,
              nonce: 0n,
              deadline: now + 600n,
            },
          }
        : {}),
    };
    const texts = pay.uptoPayloads(plan);
    const sign = (text: string) => {
      const td = JSON.parse(text);
      const { EIP712Domain: _d, ...types } = td.types;
      return payer.signTypedData({
        domain: td.domain,
        types,
        primaryType: td.primaryType,
        message: td.message,
      });
    };
    const signature = await sign(texts.payment);
    const permitSignature = texts.permit ? await sign(texts.permit) : undefined;
    const header = pay.uptoHeader(terms, plan, signature, permitSignature);
    const json = JSON.parse(Buffer.from(Object.values(header)[0] as string, 'base64').toString());
    // Billing's side: parse what came over the wire.
    return upto.parseUptoPayment(json);
  };

  const calldata = (
    p: any,
    amount: bigint,
    sponsor: boolean,
    tamper: Partial<{ to: `0x${string}` }> = {},
  ) => {
    const settle = [
      { permitted: { token: p.token, amount: p.max }, nonce: p.nonce, deadline: p.deadline },
      amount,
      p.from,
      { to: tamper.to ?? p.to, facilitator: p.facilitator, validAfter: p.validAfter },
      p.signature,
    ] as const;
    if (!sponsor)
      return encodeFunctionData({ abi: upto.UPTO_PROXY_ABI, functionName: 'settle', args: settle });
    const { r, s, v, yParity } = parseSignature(p.permit.signature);
    return encodeFunctionData({
      abi: upto.UPTO_PROXY_ABI,
      functionName: 'settleWithPermit',
      args: [
        {
          value: p.permit.value,
          deadline: p.permit.deadline,
          r,
          s,
          v: Number(v ?? BigInt(27 + yParity)),
        },
        ...settle,
      ],
    });
  };

  const run = async (
    name: string,
    expectOk: boolean,
    from: `0x${string}`,
    data: `0x${string}`,
    state: Record<string, string>,
  ) => {
    let ok = true;
    let why = '';
    try {
      await client.call({
        account: from,
        to: upto.UPTO_PROXY_ADDRESS,
        data,
        stateOverride: override(state) as any,
      });
    } catch (e: any) {
      ok = false;
      why = (e?.shortMessage ?? e?.message ?? '').split('\n')[0];
      const raw = e?.walk?.((x: any) => x?.data)?.data;
      if (raw)
        why += ` data=${typeof raw === 'string' ? raw.slice(0, 74) : JSON.stringify(raw).slice(0, 120)}`;
    }
    const verdict = ok === expectOk ? 'PASS' : 'FAIL';
    console.log(`${verdict}  ${name}: ${ok ? 'executes' : 'reverts'}${why ? ` (${why})` : ''}`);
    return ok === expectOk;
  };

  const a = await build(false);
  const b = await build(true);
  const results = [
    await run(
      'settle, part of the maximum, by the named facilitator',
      true,
      facilitator,
      calldata(a, 700_000n, false),
      approved,
    ),
    await run('settle, the whole maximum', true, facilitator, calldata(a, max, false), approved),
    // The proxy refuses zero: a call that used nothing is settled by sending nothing.
    await run('settle, zero', false, facilitator, calldata(a, 0n, false), approved),
    await run(
      'settle by an address the payer did not name',
      false,
      stranger,
      calldata(a, 700_000n, false),
      approved,
    ),
    await run(
      'settle above the maximum',
      false,
      facilitator,
      calldata(a, max + 1n, false),
      approved,
    ),
    await run(
      'settle to another recipient',
      false,
      facilitator,
      calldata(a, 700_000n, false, { to: stranger }),
      approved,
    ),
    await run(
      'settle with no Permit2 allowance',
      false,
      facilitator,
      calldata(a, 700_000n, false),
      funded,
    ),
    await run(
      'settleWithPermit, no allowance on chain',
      true,
      facilitator,
      calldata(b, 700_000n, true),
      funded,
    ),
    await run(
      'settleWithPermit by a stranger',
      false,
      stranger,
      calldata(b, 700_000n, true),
      funded,
    ),
  ];
  if (results.includes(false)) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
