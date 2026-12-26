import { BadRequestException } from '@nestjs/common';
import { RAILS } from '../../common/connectors/rail';
import { WebhookParseResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { parseRawAmount } from './amount.util';
import { CHAINS, isChainId, receiverKey } from './chains';
import { IngestResult } from './crypto-ledger';
import { IncomingTransfer } from './watchers/types';

/**
 * A transfer between the chain and the books, without a database: how an
 * indexer's report is read, how a recorded transfer is put on its intent, the
 * webhook event it becomes, and the check of a transfer against its invoice.
 */

/** The event a transfer nobody's invoice claims is filed under — recorded, not processed as a payment. */
export const UNMATCHED_TRANSFER_EVENT = 'crypto.transfer.unmatched';

/**
 * A recorded transfer as it is put on its intent's snapshot.
 *
 * A transfer an admin assigned to its invoice (`resolvedBy`) is marked
 * `manual`, and stays so however often it is attached again. The mark is what
 * lets it pay an invoice it does not match by amount: the admin looked. It
 * used to be set only by the assignment itself. The next sighting of the same
 * transfer, one confirmation deeper or final, attached it again without the
 * mark, the amount was checked after all, and an order an admin had settled
 * by hand went back to waiting for a payment that had already come.
 */
export function observedTransferOf(transfer: {
  chain: string;
  txHash: string;
  fromAddress: string | null;
  toAddress: string;
  token: string;
  amountRaw: string;
  confirmations: number;
  isFinal: boolean;
  resolvedBy: string | null;
}): Record<string, any> {
  return {
    chain: transfer.chain,
    txHash: transfer.txHash,
    from: transfer.fromAddress,
    to: transfer.toAddress,
    token: transfer.token,
    amount: transfer.amountRaw,
    confirmations: transfer.confirmations,
    isFinal: transfer.isFinal,
    ...(transfer.resolvedBy ? { manual: true, resolvedBy: transfer.resolvedBy } : {}),
  };
}

/**
 * The transfer an external indexer reported, as the ledger takes one.
 *
 * Expected payload:
 * `{ chain, txHash, from?, to, token, amount, confirmations, memo?, blockNumber? }`,
 * where `amount` is either in the token's smallest unit or a decimal.
 */
export function transferOfWebhook(rawPayload: any): IncomingTransfer & { memo?: string | null } {
  const { chain, txHash, from, to, token, amount, confirmations, memo } = rawPayload ?? {};

  if (!isChainId(chain) || !txHash || !to || !token) {
    throw new BadRequestException(
      'Invalid crypto webhook: chain, txHash, to and token are required',
    );
  }
  const tokenSymbol = String(token).toUpperCase();
  const tokenInfo =
    CHAINS[chain].tokens[tokenSymbol as keyof (typeof CHAINS)[typeof chain]['tokens']];
  if (!tokenInfo) {
    throw new BadRequestException(
      `Invalid crypto webhook: ${tokenSymbol} is not accepted on ${chain}`,
    );
  }
  const amountRaw = parseRawAmount(amount, tokenInfo.decimals);
  if (amountRaw === null) {
    throw new BadRequestException('Invalid crypto webhook: unreadable amount');
  }
  const depth = Number(confirmations ?? 0);
  const isFinal = depth >= CHAINS[chain].confirmations;

  return {
    chain,
    txHash: String(txHash),
    token: tokenSymbol,
    from: from ?? null,
    to: String(to),
    amountRaw: amountRaw.toString(),
    decimals: tokenInfo.decimals,
    confirmations: depth,
    isFinal,
    memo: memo ? String(memo) : null,
  };
}

/** The webhook event a recorded transfer turns into. */
export function transferEvent(result: IngestResult): WebhookParseResult {
  const { transfer, invoice } = result;
  const phase = result.phase ?? (transfer.isFinal ? 'final' : 'seen');
  const payload = {
    chain: transfer.chain,
    txHash: transfer.txHash,
    from: transfer.fromAddress,
    to: transfer.toAddress,
    token: transfer.token,
    amount: transfer.amountRaw,
    confirmations: transfer.confirmations,
    confirmed: transfer.isFinal,
    transferId: transfer.id,
  };

  if (!invoice || transfer.invoiceId !== invoice.id) {
    return {
      webhookId: `crypto_${transfer.chain}_${transfer.txHash}_unmatched`,
      eventType: UNMATCHED_TRANSFER_EVENT,
      entityId: transfer.id,
      rail: RAILS.CRYPTO,
      payload,
    };
  }
  return {
    webhookId: `crypto_${transfer.chain}_${transfer.txHash}_${phase}`,
    eventType: phase === 'final' ? 'payment.paid' : 'payment.confirming',
    entityId: invoice.invoiceId,
    rail: RAILS.CRYPTO,
    payload,
  };
}

/**
 * Check an observed transfer against the invoice it is attached to: same
 * chain and token, our wallet, at least the invoiced amount. An admin's
 * manual attribution is trusted on the amount — they looked.
 */
export function validateObservedTransfer(
  snapshot: Record<string, any>,
  observed: Record<string, any>,
): { ok: boolean; reason?: string } {
  if (snapshot.chain && observed.chain && snapshot.chain !== observed.chain) {
    return { ok: false, reason: 'chain_mismatch' };
  }
  if (
    snapshot.token &&
    observed.token &&
    String(snapshot.token).toUpperCase() !== String(observed.token).toUpperCase()
  ) {
    return { ok: false, reason: 'token_mismatch' };
  }
  if (snapshot.receiverAddress && observed.to && isChainId(snapshot.chain)) {
    if (
      receiverKey(snapshot.chain, snapshot.receiverAddress) !==
      receiverKey(snapshot.chain, observed.to)
    ) {
      return { ok: false, reason: 'receiver_mismatch' };
    }
  }
  if (observed.manual === true) return { ok: true };

  const decimals = Number(snapshot.decimals ?? 0);
  const expected = parseRawAmount(snapshot.onChainAmount, 0);
  const got = parseRawAmount(observed.amount, decimals);
  if (expected === null || got === null) {
    return { ok: false, reason: 'unparseable_amount' };
  }
  if (got < expected) {
    return { ok: false, reason: 'amount_too_low' };
  }
  return { ok: true };
}
