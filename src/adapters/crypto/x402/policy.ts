import { TRANSFER_WITH_AUTHORIZATION_SELECTOR, DEFAULT_LIMITS } from './relayer';
import { usdcAddress } from './protocol';
import { CHAINS } from '../chains';
import { toFunctionSelector, getAbiItem } from 'viem';
import { UPTO_PROXY_ABI, UPTO_PROXY_ADDRESS } from './upto';

/** `settle` on x402's upto proxy, what the upto policy allows by selector. */
export const UPTO_SETTLE_SELECTOR = toFunctionSelector(
  getAbiItem({ abi: UPTO_PROXY_ABI, name: 'settle' }),
);
/** `settleWithPermit`: the same, with the payer's signed leave for Permit2 put on chain first. */
export const UPTO_SETTLE_WITH_PERMIT_SELECTOR = toFunctionSelector(
  getAbiItem({ abi: UPTO_PROXY_ABI, name: 'settleWithPermit' }),
);

const USER_PLACEHOLDER = '<billing user id>';

/**
 * The Turnkey policy that lets billing's API user relay: sign only USDC
 * `transferWithAuthorization` on Base, from the fee wallet, with no ETH
 * attached and the fee capped.
 *
 * The recipient is not pinned. The relayer carries x402 payments to our
 * wallet and withdrawals from people's INITE wallets to wherever they send
 * them; either way the recipient and the amount are fixed by the payer's own
 * signature, which the relayer cannot alter or forge. So a stolen key can do
 * no more than anyone who sees a signed authorization can: put it on chain.
 * What it costs is our fees, capped per transaction and per day.
 */
export function turnkeyPolicy(input: { turnkeyUserId?: string; relayerAddress: string }) {
  const condition = [
    "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2'",
    `wallet_account.address == '${input.relayerAddress.toLowerCase()}'`,
    `eth.tx.chain_id == ${CHAINS.BASE.evm!.chainId}`,
    `eth.tx.to == '${usdcAddress().toLowerCase()}'`,
    'eth.tx.value == 0',
    `eth.tx.max_fee_per_gas <= ${DEFAULT_LIMITS.maxFeePerGasWei}`,
    `eth.tx.data[0..10] == '${TRANSFER_WITH_AUTHORIZATION_SELECTOR}'`,
  ].join(' && ');
  return {
    policyName: 'billing: relay USDC authorizations on Base',
    effect: 'EFFECT_ALLOW',
    consensus: consensus(input.turnkeyUserId),
    condition,
  };
}

/**
 * One more policy, needed only for x402's `upto` scheme: sign calls of
 * `settle` on x402's upto proxy on Base, from the fee wallet, with no ETH
 * attached and the fee capped.
 *
 * The same reasoning holds. The payer's Permit2 signature fixes the
 * recipient, the maximum and the one address that may settle (this wallet);
 * the proxy refuses anything else. What this key adds is the choice of the
 * amount up to that maximum, which is the point of the scheme: a stolen key
 * could settle a live authorization for its full maximum, to the recipient
 * the payer signed for, and nothing more.
 *
 * `settleWithPermit` is allowed beside `settle`: it first puts on chain the
 * payer's own signed leave for Permit2, for exactly the payment's maximum.
 * That leave is the payer's signature too, and gives this key nothing a live
 * authorization did not already give it.
 */
export function turnkeyUptoPolicy(input: { turnkeyUserId?: string; relayerAddress: string }) {
  const condition = [
    "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2'",
    `wallet_account.address == '${input.relayerAddress.toLowerCase()}'`,
    `eth.tx.chain_id == ${CHAINS.BASE.evm!.chainId}`,
    `eth.tx.to == '${UPTO_PROXY_ADDRESS.toLowerCase()}'`,
    'eth.tx.value == 0',
    `eth.tx.max_fee_per_gas <= ${DEFAULT_LIMITS.maxFeePerGasWei}`,
    `(eth.tx.data[0..10] == '${UPTO_SETTLE_SELECTOR}' || eth.tx.data[0..10] == '${UPTO_SETTLE_WITH_PERMIT_SELECTOR}')`,
  ].join(' && ');
  return {
    policyName: 'billing: settle x402 upto payments on Base',
    effect: 'EFFECT_ALLOW',
    consensus: consensus(input.turnkeyUserId),
    condition,
  };
}

/**
 * The Turnkey policy that lets billing's API user open INITE wallets: create
 * a sub-organization, and nothing else. The person's passkey is the new
 * sub-organization's only root user; Turnkey keeps sub-organizations apart, so
 * this user can sign nothing inside one.
 */
export function walletsPolicy(input: { turnkeyUserId?: string }) {
  return {
    policyName: 'billing: open INITE wallets',
    effect: 'EFFECT_ALLOW',
    consensus: consensus(input.turnkeyUserId),
    condition: "activity.type == 'ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V8'",
  };
}

function consensus(turnkeyUserId?: string) {
  return `approvers.any(user, user.id == '${turnkeyUserId ?? USER_PLACEHOLDER}')`;
}
