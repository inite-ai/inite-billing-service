import { BadRequestException } from '@nestjs/common';
import { getAddress, parseUnits } from 'viem';
import { CHAINS } from '../adapters/crypto/chains';
import { usdcAddress } from '../adapters/crypto/x402/protocol';
import { PERMIT2_ADDRESS, UPTO_PROXY_ADDRESS } from '../adapters/crypto/x402/upto';

/** What an agent may spend, in US dollars (USDC is one dollar each). */
export interface AgentLimits {
  perPayment: string;
  daily: string;
  monthly: string;
  /** Only these site origins, when set. */
  merchants?: string[];
  /** Only these receiving addresses (lowercase), when set. */
  payees?: string[];
  /**
   * The agent's key may also sign a payment priced as a maximum (x402
   * `upto`). Set by billing when the person approves the agent while that is
   * switched on, because it is the key's Turnkey policy that has to allow it:
   * an agent approved earlier has a policy that does not.
   */
  upto?: boolean;
  /** Billing's own: the Turnkey policies made at this approval, removed at the next. */
  policyIds?: string[];
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = { perPayment: '10', daily: '20', monthly: '50' };
const MAX = { perPayment: 1_000, daily: 2_000, monthly: 10_000 };
const AMOUNT = /^\d{1,7}(\.\d{1,2})?$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** Turnkey evaluates the list on every signature; keep it short. */
const MAX_PAYEES = 10;

import { WALLET_GRANT_TYPE, WALLET_SCOPE } from '../access/wallet-grant';

export { WALLET_GRANT_TYPE, WALLET_SCOPE };

/** USDC base units of a dollar amount. */
export const usdc = (dollars: string) => parseUnits(dollars, 6);

/**
 * Limits as INITE Auth's grant states them (`authorization_details` of type
 * `inite_wallet`), or the defaults when the token only has the scope.
 */
export function limitsFromGrant(details: Array<Record<string, unknown>> | undefined): AgentLimits {
  const grant = details?.find((d) => d?.type === WALLET_GRANT_TYPE);
  const limits = (grant?.limits ?? {}) as Record<string, unknown>;
  const pick = (value: unknown, fallback: string) =>
    typeof value === 'string' && AMOUNT.test(value) ? value : fallback;
  const merchants = Array.isArray(grant?.merchants)
    ? (grant!.merchants as unknown[]).filter((m): m is string => typeof m === 'string')
    : undefined;
  const payees = Array.isArray(grant?.payees)
    ? (grant!.payees as unknown[])
        .filter((p): p is string => typeof p === 'string' && ADDRESS.test(p))
        .slice(0, MAX_PAYEES)
        .map((p) => p.toLowerCase())
    : undefined;
  return {
    perPayment: pick(limits.per_payment, DEFAULT_AGENT_LIMITS.perPayment),
    daily: pick(limits.daily, DEFAULT_AGENT_LIMITS.daily),
    monthly: pick(limits.monthly, DEFAULT_AGENT_LIMITS.monthly),
    ...(merchants?.length ? { merchants } : {}),
    ...(payees?.length ? { payees } : {}),
  };
}

/** Limits the person sets on approval: dollars and cents, each under its maximum, payment ≤ day ≤ month. */
export function checkLimits(input: Partial<AgentLimits>): AgentLimits {
  const field = (key: keyof typeof MAX) => {
    const value = String(input[key] ?? '').trim();
    if (!AMOUNT.test(value) || Number(value) <= 0 || Number(value) > MAX[key]) {
      throw new BadRequestException(`${key} must be more than 0 and at most ${MAX[key]} dollars`);
    }
    return String(Number(value));
  };
  const limits: AgentLimits = {
    perPayment: field('perPayment'),
    daily: field('daily'),
    monthly: field('monthly'),
  };
  if (
    Number(limits.perPayment) > Number(limits.daily) ||
    Number(limits.daily) > Number(limits.monthly)
  ) {
    throw new BadRequestException('Limits must satisfy per payment ≤ daily ≤ monthly');
  }
  if (input.merchants?.length) {
    limits.merchants = input.merchants.map((m) => {
      const url = new URL(m);
      if (url.protocol !== 'https:') throw new BadRequestException(`${m} must be https`);
      return url.origin;
    });
  }
  if (input.payees?.length) {
    if (input.payees.length > MAX_PAYEES) {
      throw new BadRequestException(`At most ${MAX_PAYEES} payee addresses`);
    }
    limits.payees = input.payees.map((p) => {
      if (!ADDRESS.test(p)) throw new BadRequestException(`${p} is not an address`);
      return p.toLowerCase();
    });
  }
  return limits;
}

/**
 * The Turnkey policy on an agent's user in the person's wallet: sign USDC
 * `TransferWithAuthorization` on Base, for at most the per-payment limit, to
 * the listed payees when the person listed any, and nothing else. Enforced by Turnkey, so even billing cannot make the agent's
 * key sign a larger payment, a transaction or any other message.
 */
export function agentPolicy(input: {
  turnkeyUserId: string;
  perPayment: string;
  name: string;
  payees?: string[];
}) {
  const payees = (input.payees ?? []).map(
    (p) => `eth.eip_712.message['to'] == '${p.toLowerCase()}'`,
  );
  const signing = [
    "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2'",
    "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712'",
  ];
  const exact = [
    "eth.eip_712.domain.name == 'USD Coin'",
    `eth.eip_712.domain.chain_id == ${CHAINS.BASE.evm!.chainId}`,
    `eth.eip_712.domain.verifying_contract == '${usdcAddress().toLowerCase()}'`,
    "eth.eip_712.primary_type == 'TransferWithAuthorization'",
    `eth.eip_712.message['value'] <= ${usdc(input.perPayment)}`,
    // With a list of payees the key itself cannot sign a transfer to anyone else.
    ...(payees.length ? [`(${payees.join(' || ')})`] : []),
  ];
  return {
    policyName: `INITE agent: ${input.name}`.slice(0, 100),
    effect: 'EFFECT_ALLOW',
    consensus: `approvers.any(user, user.id == '${input.turnkeyUserId}')`,
    condition: [...signing, ...exact].join(' && '),
    notes: POLICY_NOTES,
  };
}

const POLICY_NOTES =
  'Made by INITE billing when the wallet owner approved this agent with their passkey.';

/**
 * Every policy an agent's user gets: the exact payment, and with `upto` one
 * more for each other thing the key signs, the Permit2 transfer and the
 * leave for Permit2.
 *
 * One policy for each kind of signature, never one with an "or" between
 * them. Turnkey evaluates every clause of a condition, and a clause that
 * reads a field the message does not have is an error that voids the whole
 * policy: a condition "exact or Permit2" would read `permitted` in an exact
 * payment, fail, and allow nothing at all. Separate policies fail apart: the
 * one written for the message at hand is the one that allows it.
 */
export function agentPolicies(input: {
  turnkeyUserId: string;
  perPayment: string;
  name: string;
  payees?: string[];
  upto?: boolean;
}) {
  const exact = agentPolicy(input);
  if (!input.upto) return [exact];
  const signing = [
    "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2'",
    "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712'",
  ];
  const [permit2, permit] = uptoClauses({ perPayment: input.perPayment, payees: input.payees });
  const more = (label: string, clauses: string[]) => ({
    ...exact,
    policyName: `INITE agent (${label}): ${input.name}`.slice(0, 100),
    condition: [...signing, ...clauses].join(' && '),
  });
  return [exact, more('upto', permit2), more('Permit2 approval', permit)];
}

/** An address as a typed EIP-712 value, in either spelling Turnkey may hold it in. */
const address = (field: string, value: string) => {
  const lower = value.toLowerCase();
  return lower === value
    ? `${field} == '${lower}'`
    : `(${field} == '${lower}' || ${field} == '${value}')`;
};

/**
 * What an agent's key signs to pay a price that is a maximum, under the same
 * limits as an exact payment.
 *
 * The payment itself: a Permit2 transfer of USDC, of at most the per-payment
 * limit, that only x402's upto proxy can move, to a listed payee when the
 * person listed any. The limit is on what is signed, the maximum, so whatever
 * the seller settles is under it.
 *
 * And the wallet's leave for Permit2 to move it, when the chain has none: an
 * EIP-2612 permit of USDC whose spender is Permit2 and nobody else, of at
 * most the per-payment limit. Permit2 moves nothing without a signature of
 * the first kind, so this adds no way to spend.
 */
export function uptoClauses(input: { perPayment: string; payees?: string[] }): string[][] {
  const chain = `eth.eip_712.domain.chain_id == ${CHAINS.BASE.evm!.chainId}`;
  const message = (path: string) => `eth.eip_712.typed_message${path}`;
  const payees = (input.payees ?? []).map((p) =>
    address(message("['witness']['to']"), getAddress(p)),
  );
  return [
    [
      "eth.eip_712.domain.name == 'Permit2'",
      chain,
      `eth.eip_712.domain.verifying_contract == '${PERMIT2_ADDRESS.toLowerCase()}'`,
      "eth.eip_712.primary_type == 'PermitWitnessTransferFrom'",
      address(message("['permitted']['token']"), usdcAddress()),
      `${message("['permitted']['amount']")} <= ${usdc(input.perPayment)}`,
      address(message("['spender']"), UPTO_PROXY_ADDRESS),
      ...(payees.length ? [`(${payees.join(' || ')})`] : []),
    ],
    [
      "eth.eip_712.domain.name == 'USD Coin'",
      chain,
      `eth.eip_712.domain.verifying_contract == '${usdcAddress().toLowerCase()}'`,
      "eth.eip_712.primary_type == 'Permit'",
      address(message("['spender']"), PERMIT2_ADDRESS),
      `${message("['value']")} <= ${usdc(input.perPayment)}`,
    ],
  ];
}

/** The most one INITE checkout payment may be, whatever a site's limit says. */
export const CHECKOUT_MAX_PAYMENT = String(MAX.perPayment);

/**
 * The Turnkey policy on a wallet's "INITE checkout" user: sign USDC
 * `TransferWithAuthorization` on Base to INITE billing's receiving wallet, and
 * nothing else. Sites the person allowed are charged through it; whatever a
 * site or billing does, this key can pay only INITE checkout invoices.
 */
export function checkoutPolicy(input: { turnkeyUserId: string; receiver: string }) {
  return {
    policyName: 'INITE checkout: pay INITE invoices',
    effect: 'EFFECT_ALLOW',
    consensus: `approvers.any(user, user.id == '${input.turnkeyUserId}')`,
    condition: [
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2'",
      "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712'",
      "eth.eip_712.domain.name == 'USD Coin'",
      `eth.eip_712.domain.chain_id == ${CHAINS.BASE.evm!.chainId}`,
      `eth.eip_712.domain.verifying_contract == '${usdcAddress().toLowerCase()}'`,
      "eth.eip_712.primary_type == 'TransferWithAuthorization'",
      `eth.eip_712.message['to'] == '${input.receiver.toLowerCase()}'`,
      `eth.eip_712.message['value'] <= ${usdc(CHECKOUT_MAX_PAYMENT)}`,
    ].join(' && '),
    notes:
      'Made by INITE billing when the wallet owner allowed sites to charge it, with their passkey.',
  };
}
