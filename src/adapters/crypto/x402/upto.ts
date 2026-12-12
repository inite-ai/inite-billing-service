import { getAddress, isAddress, isHex, toHex } from 'viem';
import { z } from 'zod';
import { CHAINS } from '../chains';
import {
  MIN_VALIDITY_SECONDS,
  USDC_DOMAIN,
  X402Error,
  X402_NETWORK,
  usdcAddress,
} from './protocol';

/**
 * x402's `upto` scheme on EVM: the payer signs the most a request may cost,
 * and whoever they named settles what it did cost (specs/schemes/upto in the
 * x402 repository).
 *
 * EIP-3009 cannot do this, its signature is for one exact amount. `upto`
 * signs a Permit2 transfer instead, with a witness that fixes the recipient
 * and the one address allowed to choose the amount: here, billing's relayer.
 * The relayer calls x402's proxy contract, which checks both and moves the
 * amount it is given, never more than was signed.
 *
 * The payer must have let Permit2 spend their USDC. A payer that has not, and
 * holds no ETH to send an approval, signs that leave too (an EIP-2612 permit,
 * x402's `eip2612GasSponsoring` extension) and the relayer carries it to the
 * chain in the same transaction as the payment, on billing's fees.
 */

/** Uniswap's Permit2, the same address on every EVM chain. */
export const PERMIT2_ADDRESS = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3');
/** x402's proxy for `upto`, the spender the payer signs for. Deployed on Base. */
export const UPTO_PROXY_ADDRESS = getAddress('0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002');

export const UPTO_WITNESS_TYPES = {
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'Witness' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  Witness: [
    { name: 'to', type: 'address' },
    { name: 'facilitator', type: 'address' },
    { name: 'validAfter', type: 'uint256' },
  ],
} as const;

export const UPTO_PROXY_ABI = [
  {
    type: 'function',
    name: 'settle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'permit',
        type: 'tuple',
        components: [
          {
            name: 'permitted',
            type: 'tuple',
            components: [
              { name: 'token', type: 'address' },
              { name: 'amount', type: 'uint256' },
            ],
          },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      { name: 'amount', type: 'uint256' },
      { name: 'owner', type: 'address' },
      {
        name: 'witness',
        type: 'tuple',
        components: [
          { name: 'to', type: 'address' },
          { name: 'facilitator', type: 'address' },
          { name: 'validAfter', type: 'uint256' },
        ],
      },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'settleWithPermit',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'permit2612',
        type: 'tuple',
        components: [
          { name: 'value', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'r', type: 'bytes32' },
          { name: 's', type: 'bytes32' },
          { name: 'v', type: 'uint8' },
        ],
      },
      {
        name: 'permit',
        type: 'tuple',
        components: [
          {
            name: 'permitted',
            type: 'tuple',
            components: [
              { name: 'token', type: 'address' },
              { name: 'amount', type: 'uint256' },
            ],
          },
          { name: 'nonce', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      { name: 'amount', type: 'uint256' },
      { name: 'owner', type: 'address' },
      {
        name: 'witness',
        type: 'tuple',
        components: [
          { name: 'to', type: 'address' },
          { name: 'facilitator', type: 'address' },
          { name: 'validAfter', type: 'uint256' },
        ],
      },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [],
  },
] as const;

export const PERMIT2_ABI = [
  {
    type: 'function',
    name: 'nonceBitmap',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'wordPos', type: 'uint256' },
    ],
    outputs: [{ type: 'uint256' }],
  },
] as const;

export const ERC20_ALLOWANCE_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'nonces',
    stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

/** x402's extension by which a payer hands over a signed leave for Permit2. */
export const EIP2612_GAS_SPONSORING = 'eip2612GasSponsoring';

/**
 * The payer's leave for Permit2 to spend their USDC, signed and not yet on
 * chain (EIP-2612). For exactly the payment's maximum: x402's proxy refuses
 * any other value, so a sponsored leave never outlives its payment by more
 * than what the payment did not use.
 */
export interface SponsoredPermit {
  owner: `0x${string}`;
  spender: `0x${string}`;
  value: bigint;
  /** The owner's permit nonce in the token when they signed. */
  nonce: bigint;
  deadline: bigint;
  signature: `0x${string}`;
}

export const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** The typed data of an EIP-2612 permit of USDC on Base. */
export function permitTypedData(p: Omit<SponsoredPermit, 'signature'>) {
  return {
    domain: { ...USDC_DOMAIN, chainId: CHAINS.BASE.evm!.chainId, verifyingContract: usdcAddress() },
    types: PERMIT_TYPES,
    primaryType: 'Permit' as const,
    message: {
      owner: p.owner,
      spender: p.spender,
      value: p.value,
      nonce: p.nonce,
      deadline: p.deadline,
    },
  };
}

/** What a server that sponsors the leave says in its terms. */
export function sponsoringOffer() {
  return {
    info: {
      description:
        'A payer who has not approved Permit2 may send a signed EIP-2612 permit for it; it is put on chain with the payment.',
      version: '1',
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        from: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' },
        asset: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' },
        spender: { type: 'string', pattern: '^0x[a-fA-F0-9]{40}$' },
        amount: { type: 'string', pattern: '^[0-9]+$' },
        nonce: { type: 'string', pattern: '^[0-9]+$' },
        deadline: { type: 'string', pattern: '^[0-9]+$' },
        signature: { type: 'string', pattern: '^0x[a-fA-F0-9]+$' },
        version: { type: 'string', pattern: '^[0-9]+(\\.[0-9]+)*$' },
      },
      required: ['from', 'asset', 'spender', 'amount', 'nonce', 'deadline', 'signature', 'version'],
    },
  };
}

export interface UptoPayment {
  network: string;
  from: `0x${string}`;
  token: `0x${string}`;
  /** The most the payer signed for. */
  max: bigint;
  spender: `0x${string}`;
  nonce: bigint;
  deadline: bigint;
  to: `0x${string}`;
  facilitator: `0x${string}`;
  validAfter: bigint;
  signature: `0x${string}`;
  /** The payer's signed leave for Permit2, when they sent one. Used only if the chain has none. */
  permit?: SponsoredPermit;
}

const address = z.string().refine((v) => isAddress(v, { strict: false }), 'not an address');
const uint = z
  .union([z.string(), z.number()])
  .transform((v) => String(v))
  .refine((v) => /^(\d{1,78}|0x[0-9a-fA-F]{1,64})$/.test(v), 'not an integer')
  // 78 digits can still be more than a uint256 holds.
  .refine((v) => BigInt(v) < 2n ** 256n, 'not a uint256');

const payload = z.object({
  x402Version: z.literal(2),
  accepted: z.object({ scheme: z.literal('upto'), network: z.string() }).passthrough(),
  payload: z.object({
    signature: z.string().refine((v) => isHex(v), 'not hex'),
    permit2Authorization: z.object({
      permitted: z.object({ token: address, amount: uint }),
      from: address,
      spender: address,
      nonce: uint,
      deadline: uint,
      witness: z.object({ to: address, facilitator: address, validAfter: uint }),
    }),
  }),
});

const decimal = z.string().regex(/^\d{1,78}$/);
const sponsored = z.object({
  from: address,
  asset: address,
  spender: address,
  amount: decimal,
  nonce: decimal,
  deadline: decimal,
  // r, s, v: the proxy takes the permit in that form and no other.
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  version: z.string(),
});

/**
 * The signed leave a payment carries, or undefined when it carries none. One
 * that is there and malformed is refused, not skipped: the payer meant it to
 * count.
 */
function parseSponsoredPermit(json: unknown): SponsoredPermit | undefined {
  const info = (json as any)?.extensions?.[EIP2612_GAS_SPONSORING]?.info;
  // A payer that sends nothing echoes the server's own offer, which has no signature.
  if (!info || typeof info !== 'object' || info.signature === undefined) return undefined;
  const parsed = sponsored.safeParse(info);
  if (!parsed.success) {
    throw new X402Error('invalid_eip2612_permit', 'The EIP-2612 permit is malformed');
  }
  if (getAddress(parsed.data.asset).toLowerCase() !== usdcAddress().toLowerCase()) {
    throw new X402Error('invalid_eip2612_permit', 'The EIP-2612 permit is for another token');
  }
  return {
    owner: getAddress(parsed.data.from),
    spender: getAddress(parsed.data.spender),
    value: BigInt(parsed.data.amount),
    nonce: BigInt(parsed.data.nonce),
    deadline: BigInt(parsed.data.deadline),
    signature: parsed.data.signature as `0x${string}`,
  };
}

/** Whether a PaymentPayload says it is `upto`, before anything else is read from it. */
export const isUpto = (json: unknown) => (json as any)?.accepted?.scheme === 'upto';

export function parseUptoPayment(json: unknown): UptoPayment {
  const parsed = payload.safeParse(json);
  if (!parsed.success) {
    throw new X402Error('invalid_payload', 'The payment is not an x402 "upto" EVM payment');
  }
  const a = parsed.data.payload.permit2Authorization;
  const permit = parseSponsoredPermit(json);
  return {
    ...(permit ? { permit } : {}),
    network: parsed.data.accepted.network,
    from: getAddress(a.from),
    token: getAddress(a.permitted.token),
    max: BigInt(a.permitted.amount),
    spender: getAddress(a.spender),
    nonce: BigInt(a.nonce),
    deadline: BigInt(a.deadline),
    to: getAddress(a.witness.to),
    facilitator: getAddress(a.witness.facilitator),
    validAfter: BigInt(a.witness.validAfter),
    signature: parsed.data.payload.signature as `0x${string}`,
  };
}

/**
 * Does this authorization cover these terms? Everything that can be checked
 * without the chain. The signed maximum must be the one the terms named:
 * x402 has it so, and it keeps a payer from being asked for more than the
 * server said a call can cost.
 */
export function checkUpto(
  payment: UptoPayment,
  terms: { payTo: string; facilitator: string; max: bigint },
  now = new Date(),
): void {
  if (payment.network !== X402_NETWORK) {
    throw new X402Error(
      'invalid_upto_evm_network_mismatch',
      `Pay on ${X402_NETWORK}, not ${payment.network}`,
    );
  }
  if (payment.token.toLowerCase() !== usdcAddress().toLowerCase()) {
    throw new X402Error('invalid_asset', 'Only USDC on Base is accepted');
  }
  if (payment.spender !== UPTO_PROXY_ADDRESS) {
    throw new X402Error('invalid_permit2_spender', 'The spender is not the x402 upto proxy');
  }
  if (payment.to.toLowerCase() !== terms.payTo.toLowerCase()) {
    throw new X402Error(
      'invalid_permit2_recipient_mismatch',
      'The authorization pays someone else',
    );
  }
  if (payment.facilitator.toLowerCase() !== terms.facilitator.toLowerCase()) {
    throw new X402Error(
      'upto_facilitator_mismatch',
      'The authorization names another facilitator than the one in the terms',
    );
  }
  if (payment.max !== terms.max) {
    throw new X402Error(
      'invalid_amount',
      `The authorization is for up to ${payment.max}, the terms say up to ${terms.max}`,
    );
  }
  const seconds = BigInt(Math.floor(now.getTime() / 1000));
  if (payment.validAfter > seconds) {
    throw new X402Error('permit2_not_yet_valid', 'The authorization is not valid yet');
  }
  if (payment.deadline < seconds + BigInt(MIN_VALIDITY_SECONDS)) {
    throw new X402Error(
      'permit2_deadline_expired',
      'The authorization expires too soon to be settled',
    );
  }
  const permit = payment.permit;
  if (!permit) return;
  // The leave must be this payer's, for Permit2 and nobody else, for exactly
  // this payment's maximum (the proxy reverts on any other value), and alive
  // for as long as the payment is.
  if (permit.owner !== payment.from) {
    throw new X402Error('invalid_eip2612_permit', 'The EIP-2612 permit is not the payer’s');
  }
  if (permit.spender !== PERMIT2_ADDRESS) {
    throw new X402Error('invalid_eip2612_permit', 'The EIP-2612 permit is not for Permit2');
  }
  if (permit.value !== payment.max) {
    throw new X402Error(
      'invalid_eip2612_permit',
      'The EIP-2612 permit must be for the authorized maximum, no more and no less',
    );
  }
  if (permit.deadline < seconds + BigInt(MIN_VALIDITY_SECONDS)) {
    throw new X402Error('invalid_eip2612_permit', 'The EIP-2612 permit expires too soon');
  }
}

/** The typed data the payer signed. */
export function uptoTypedData(p: UptoPayment) {
  return {
    domain: {
      name: 'Permit2',
      chainId: CHAINS.BASE.evm!.chainId,
      verifyingContract: PERMIT2_ADDRESS,
    },
    types: UPTO_WITNESS_TYPES,
    primaryType: 'PermitWitnessTransferFrom' as const,
    message: {
      permitted: { token: p.token, amount: p.max },
      spender: p.spender,
      nonce: p.nonce,
      deadline: p.deadline,
      witness: { to: p.to, facilitator: p.facilitator, validAfter: p.validAfter },
    },
  };
}

/** A Permit2 nonce in the form the claims table keeps nonces in: 32 bytes of hex. */
export const uptoNonce = (p: UptoPayment) => toHex(p.nonce, { size: 32 });
