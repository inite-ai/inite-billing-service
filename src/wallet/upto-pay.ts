import { getTypesForEIP712Domain, serializeTypedData, toHex, type PublicClient } from 'viem';
import { X402_HEADERS, usdcAddress } from '../adapters/crypto/x402/protocol';
import {
  EIP2612_GAS_SPONSORING,
  ERC20_ALLOWANCE_ABI,
  PERMIT2_ABI,
  PERMIT2_ADDRESS,
  SponsoredPermit,
  UPTO_PROXY_ADDRESS,
  UptoPayment,
  permitTypedData,
  uptoTypedData,
} from '../adapters/crypto/x402/upto';
import { PaymentTerms, X402ClientError } from './x402-client';

/**
 * An INITE wallet paying a seller that prices a request as a maximum (x402's
 * `upto` scheme): the wallet signs the most the request may cost, and the
 * seller settles what it did cost.
 *
 * Two things differ from an exact payment. What is signed is a Permit2
 * transfer, whose witness fixes the recipient and the one address allowed to
 * choose the amount. And Permit2 needs the wallet's leave to spend its USDC,
 * which is a transaction an INITE wallet cannot send: it holds no ETH. So
 * when the chain has no such leave the wallet signs one (EIP-2612), for
 * exactly this payment's maximum, and the seller carries it. A seller that
 * does not say it will is not paid this way.
 *
 * WALLET_UPTO_ENABLED switches it on. Off, a price that is a maximum is
 * reported to the agent and not paid, as before.
 */
export const walletUptoEnabled = () => process.env.WALLET_UPTO_ENABLED === 'true';

/** What the wallet is about to sign for one `upto` payment. */
export interface UptoPlan {
  payment: Omit<UptoPayment, 'signature' | 'permit'>;
  /** Present when the chain has no leave for Permit2 that covers the payment. */
  permit?: Omit<SponsoredPermit, 'signature'>;
}

/**
 * Work out what to sign. `nonce` is the payment's own 32 bytes (random, or
 * the request's digest under an idempotency key): Permit2 takes any unused
 * number, so the same binding that makes an exact payment single works here.
 */
export async function planUpto(
  client: PublicClient,
  input: {
    from: `0x${string}`;
    terms: PaymentTerms;
    nonce: `0x${string}`;
    validAfter: bigint;
    deadline: bigint;
  },
): Promise<UptoPlan> {
  const { terms } = input;
  if (terms.scheme !== 'upto' || !terms.facilitator) {
    throw new X402ClientError('These are not "upto" terms');
  }
  const payment: UptoPlan['payment'] = {
    network: String(terms.accepted.network),
    from: input.from,
    token: usdcAddress(),
    max: terms.amount,
    spender: UPTO_PROXY_ADDRESS,
    nonce: BigInt(input.nonce),
    deadline: input.deadline,
    to: terms.payTo,
    facilitator: terms.facilitator,
    validAfter: input.validAfter,
  };
  const allowance = await client.readContract({
    address: usdcAddress(),
    abi: ERC20_ALLOWANCE_ABI,
    functionName: 'allowance',
    args: [input.from, PERMIT2_ADDRESS],
  });
  if (allowance >= terms.amount) return { payment };
  if (!terms.sponsored) {
    throw new X402ClientError(
      'The wallet has not approved Permit2, and the site does not carry that approval (x402 eip2612GasSponsoring)',
    );
  }
  const nonce = await client.readContract({
    address: usdcAddress(),
    abi: ERC20_ALLOWANCE_ABI,
    functionName: 'nonces',
    args: [input.from],
  });
  return {
    payment,
    permit: {
      owner: input.from,
      spender: PERMIT2_ADDRESS,
      // Exactly the maximum: what the payment does not use is all that is left standing.
      value: terms.amount,
      nonce,
      deadline: input.deadline,
    },
  };
}

const eip712 = (data: { domain: any; types: any; primaryType: string; message: any }) =>
  serializeTypedData({
    ...data,
    types: { EIP712Domain: getTypesForEIP712Domain({ domain: data.domain }), ...data.types },
  } as any);

/** The typed data to sign, as the JSON text Turnkey takes (PAYLOAD_ENCODING_EIP712). */
export function uptoPayloads(plan: UptoPlan): { payment: string; permit?: string } {
  return {
    payment: eip712(uptoTypedData({ ...plan.payment, signature: '0x' })),
    ...(plan.permit ? { permit: eip712(permitTypedData(plan.permit)) } : {}),
  };
}

/** Was this Permit2 nonce spent? How a payment a seller refused is settled once it lapsed. */
export async function uptoNonceUsed(
  client: PublicClient,
  owner: `0x${string}`,
  nonce: `0x${string}`,
  /** Read in this block, so the answer and the block's time belong together. */
  blockNumber?: bigint,
): Promise<boolean> {
  const n = BigInt(nonce);
  const word = await client.readContract({
    address: PERMIT2_ADDRESS,
    abi: PERMIT2_ABI,
    functionName: 'nonceBitmap',
    args: [owner, n >> 8n],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
  return ((word >> (n & 0xffn)) & 1n) === 1n;
}

/** The payment header to repeat the request with. */
export function uptoHeader(
  terms: PaymentTerms,
  plan: UptoPlan,
  signature: `0x${string}`,
  permitSignature?: `0x${string}`,
): Record<string, string> {
  if (plan.permit && !permitSignature) throw new Error('The Permit2 approval was not signed');
  const p = plan.payment;
  const body = {
    x402Version: 2,
    accepted: terms.accepted,
    payload: {
      signature,
      permit2Authorization: {
        permitted: { token: p.token, amount: p.max.toString() },
        from: p.from,
        spender: p.spender,
        nonce: p.nonce.toString(),
        deadline: p.deadline.toString(),
        witness: {
          to: p.to,
          facilitator: p.facilitator,
          validAfter: p.validAfter.toString(),
        },
      },
    },
    ...(plan.permit
      ? {
          extensions: {
            [EIP2612_GAS_SPONSORING]: {
              info: {
                from: plan.permit.owner,
                asset: usdcAddress(),
                spender: plan.permit.spender,
                amount: plan.permit.value.toString(),
                nonce: plan.permit.nonce.toString(),
                deadline: plan.permit.deadline.toString(),
                signature: permitSignature,
                version: '1',
              },
            },
          },
        }
      : {}),
  };
  return { [X402_HEADERS.signature]: Buffer.from(JSON.stringify(body)).toString('base64') };
}

/** A plan as JSON a database row can keep, and back. */
export function storePlan(plan: UptoPlan): Record<string, unknown> {
  const text = (v: unknown): unknown =>
    typeof v === 'bigint'
      ? toHex(v)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)]))
        : v;
  return text(plan) as Record<string, unknown>;
}

export function loadPlan(stored: any): UptoPlan {
  const p = stored.payment;
  return {
    payment: {
      network: p.network,
      from: p.from,
      token: p.token,
      max: BigInt(p.max),
      spender: p.spender,
      nonce: BigInt(p.nonce),
      deadline: BigInt(p.deadline),
      to: p.to,
      facilitator: p.facilitator,
      validAfter: BigInt(p.validAfter),
    },
    ...(stored.permit
      ? {
          permit: {
            owner: stored.permit.owner,
            spender: stored.permit.spender,
            value: BigInt(stored.permit.value),
            nonce: BigInt(stored.permit.nonce),
            deadline: BigInt(stored.permit.deadline),
          },
        }
      : {}),
  };
}
