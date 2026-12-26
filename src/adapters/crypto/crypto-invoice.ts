import { Decimal } from '@prisma/client/runtime/library';
import { CreateIntentInput } from '../../common/interfaces/payment-rail-adapter.interface';
import { formatUnits } from './amount.util';
import { CHAINS, ChainId, paymentUri, txExplorerUrl } from './chains';
import { Invoice } from './crypto-ledger';
import { FxRates, UsdQuote } from './fx';

/**
 * An invoice as it is priced and as it is shown, without a database: the
 * amount it asks for before its unique tail, what is kept on the payment
 * intent when it is opened, and what the checkout page reads.
 */

/**
 * What an invoice asks for before its unique tail. Up, never down: the
 * customer covers the last fraction of a cent, the shop is never short by it.
 */
export function invoiceBase(
  amount: string | number,
  quote: UsdQuote,
  fxMarkupPercent: number,
  decimals: number,
): { usd: Decimal; markupPercent: number; baseAmountRaw: string } {
  const markupPercent = quote.source === 'par' ? 0 : fxMarkupPercent;
  const usd = FxRates.toUsd(amount, quote, markupPercent);
  const baseAmountRaw = usd
    .mul(new Decimal(10).pow(decimals))
    .toDecimalPlaces(0, Decimal.ROUND_CEIL)
    .toFixed(0);
  return { usd, markupPercent, baseAmountRaw };
}

type Chain = (typeof CHAINS)[ChainId];
type TokenInfo = NonNullable<Chain['tokens'][keyof Chain['tokens']]>;

/** What a newly opened invoice puts on its payment intent's snapshot. */
export function invoiceSnapshot(a: {
  input: CreateIntentInput;
  invoice: Invoice;
  chainId: ChainId;
  chain: Chain;
  token: string;
  tokenInfo: TokenInfo;
  receiverAddress: string;
  amount: string;
  memo: string;
  expiresAt: Date;
  quote: UsdQuote;
  markupPercent: number;
  usd: Decimal;
}): Record<string, any> {
  const { input, invoice, chainId, chain, token, tokenInfo, receiverAddress, amount, memo } = a;
  const { expiresAt, quote, markupPercent, usd } = a;
  return {
    chain: chainId,
    chainName: chain.name,
    network: chain.network,
    token,
    contractAddress: tokenInfo.contractAddress,
    decimals: tokenInfo.decimals,
    receiverAddress,
    amount,
    baseAmount: formatUnits(invoice.baseAmountRaw, tokenInfo.decimals),
    onChainAmount: invoice.amountRaw,
    memo,
    explorerUrl: chain.explorerUrl,
    requiredConfirmations: chain.confirmations,
    paymentUri: paymentUri(chainId, tokenInfo, receiverAddress, invoice.amountRaw, amount),
    price: { amount: String(input.amount), currency: String(input.currency).toUpperCase() },
    fx:
      quote.source === 'par'
        ? null
        : {
            perUsd: quote.perUsd.toString(),
            source: quote.source,
            publishedAt: quote.publishedAt?.toISOString() ?? null,
            markupPercent,
            usd: usd.toDecimalPlaces(6, Decimal.ROUND_CEIL).toString(),
          },
    order_id: input.metadata?.order_id ?? input.orderId,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * What the checkout page needs to show for an invoice: where to send, how
 * much exactly, until when, and how far along the payment is.
 */
export function describeInvoice(invoice: Invoice, snapshot: Record<string, any>) {
  const chainId = invoice.chain as ChainId;
  const chain = CHAINS[chainId];
  const tokenInfo = chain?.tokens[invoice.token as keyof typeof chain.tokens];
  const amount = formatUnits(invoice.amountRaw, invoice.decimals);

  return {
    type: 'crypto',
    invoiceId: invoice.invoiceId,
    invoiceStatus: invoice.status,
    chain: chainId,
    chainName: chain?.name ?? chainId,
    network: chain?.network ?? chainId,
    token: invoice.token,
    contractAddress: tokenInfo?.contractAddress ?? snapshot.contractAddress,
    address: invoice.receiverAddress,
    amount,
    amountRaw: invoice.amountRaw,
    baseAmount: formatUnits(invoice.baseAmountRaw, invoice.decimals),
    memo: invoice.memo,
    expiresAt: invoice.expiresAt.toISOString(),
    paymentUri: tokenInfo
      ? paymentUri(chainId, tokenInfo, invoice.receiverAddress, invoice.amountRaw, amount)
      : invoice.receiverAddress,
    confirmations: invoice.confirmations,
    requiredConfirmations: chain?.confirmations ?? 1,
    txHash: invoice.txHash,
    txUrl: invoice.txHash && chain ? txExplorerUrl(chainId, invoice.txHash) : null,
    price: snapshot.price ?? null,
    fx: snapshot.fx ?? null,
  };
}
