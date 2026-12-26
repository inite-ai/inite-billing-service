import { PrismaService } from '../common/services/prisma.service';
import { RAILS } from '../common/connectors/rail';
import { CHAINS, ChainId, txExplorerUrl } from '../adapters/crypto/chains';
import { formatUnits } from '../adapters/crypto/amount.util';

/**
 * The two lists of the crypto admin pages: invoices with the order each is
 * for, and transfers with the invoice an operator might assign them to.
 * Queries and the shape of a row; nothing is written.
 */

/** Invoices, newest first, with the order each one is for. */
export async function listInvoices(
  prisma: PrismaService,
  filter: { status?: string; limit?: number },
) {
  const invoices = await prisma.cryptoInvoice.findMany({
    where: filter.status ? { status: filter.status } : {},
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(filter.limit ?? 50, 1), 200),
  });
  const intents = await prisma.paymentIntent.findMany({
    where: { providerIntentId: { in: invoices.map((i) => i.invoiceId) }, rail: RAILS.CRYPTO },
    include: { order: { include: { price: { include: { product: true } } } } },
  });
  const byInvoice = new Map(intents.map((intent) => [intent.providerIntentId, intent]));

  return invoices.map((invoice) => {
    const intent = byInvoice.get(invoice.invoiceId);
    return {
      id: invoice.id,
      invoiceId: invoice.invoiceId,
      chain: invoice.chain,
      token: invoice.token,
      receiverAddress: invoice.receiverAddress,
      amount: formatUnits(invoice.amountRaw, invoice.decimals),
      baseAmount: formatUnits(invoice.baseAmountRaw, invoice.decimals),
      status: invoice.status,
      expiresAt: invoice.expiresAt,
      txHash: invoice.txHash,
      txUrl: invoice.txHash ? txExplorerUrl(invoice.chain as ChainId, invoice.txHash) : null,
      confirmations: invoice.confirmations,
      requiredConfirmations: CHAINS[invoice.chain as ChainId]?.confirmations ?? 1,
      paidAt: invoice.paidAt,
      createdAt: invoice.createdAt,
      intent: intent ? { id: intent.id, status: intent.status } : null,
      order: intent?.order
        ? {
            id: intent.order.id,
            status: intent.order.status,
            userId: intent.order.userId,
            amount: intent.order.amount,
            currency: intent.order.currency,
            product: intent.order.price?.product?.name ?? null,
          }
        : null,
    };
  });
}

/** Transfers, newest first — by default the ones waiting for an admin. */
export async function listTransfers(
  prisma: PrismaService,
  filter: { status?: string; limit?: number },
) {
  const transfers = await prisma.cryptoTransfer.findMany({
    where: { status: filter.status ?? 'unmatched' },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(filter.limit ?? 50, 1), 200),
    include: { invoice: true },
  });
  const suggestedIds = transfers
    .map((t) => t.suggestedInvoiceId)
    .filter((id): id is string => !!id);
  const suggested = new Map(
    (await prisma.cryptoInvoice.findMany({ where: { id: { in: suggestedIds } } })).map(
      (invoice) => [invoice.id, invoice],
    ),
  );

  return transfers.map((transfer) => {
    const suggestion = transfer.suggestedInvoiceId
      ? suggested.get(transfer.suggestedInvoiceId)
      : null;
    return {
      id: transfer.id,
      chain: transfer.chain,
      token: transfer.token,
      txHash: transfer.txHash,
      txUrl: txExplorerUrl(transfer.chain as ChainId, transfer.txHash),
      from: transfer.fromAddress,
      to: transfer.toAddress,
      amount: formatUnits(transfer.amountRaw, transfer.decimals),
      confirmations: transfer.confirmations,
      isFinal: transfer.isFinal,
      source: transfer.source,
      status: transfer.status,
      note: transfer.note,
      resolvedBy: transfer.resolvedBy,
      blockTime: transfer.blockTime,
      createdAt: transfer.createdAt,
      invoice: transfer.invoice
        ? {
            id: transfer.invoice.id,
            invoiceId: transfer.invoice.invoiceId,
            status: transfer.invoice.status,
          }
        : null,
      suggestion: suggestion
        ? {
            id: suggestion.id,
            invoiceId: suggestion.invoiceId,
            amount: formatUnits(suggestion.amountRaw, suggestion.decimals),
            status: suggestion.status,
            createdAt: suggestion.createdAt,
          }
        : null,
    };
  });
}
