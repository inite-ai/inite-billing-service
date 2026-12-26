import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { PaymentIntent, Prisma } from '@prisma/client';
import { summarizeProviderError } from '../../common/helpers/provider-error';
import { toMoney } from '../../common/money';
import { PrismaService } from '../../common/services/prisma.service';
import { PaymentOrchestratorService } from '../../payment-orchestrator/payment-orchestrator.service';

/**
 * The payment attempts of one order: which of them is its live one, when
 * another may be set aside for it, and the record of an attempt a provider
 * refused to start.
 */

/** An attempt that, paid, starts a subscription its provider goes on charging. */
function startsProviderSubscription(
  mode: string | undefined,
  intent: { rail: string; snapshot: unknown },
): boolean {
  const periodicity = (intent.snapshot as Record<string, any> | null)?.periodicity;
  return intent.rail === 'LAVA'
    ? !!periodicity && periodicity !== 'ONE_TIME'
    : mode === 'SUBSCRIPTION' && intent.rail === 'STRIPE';
}

function subscriptionStillOpen(rail: string): ConflictException {
  return new ConflictException(
    `A subscription payment through ${rail} is still open: finish it, or wait for it to expire`,
  );
}

export class PaymentAttempts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    private readonly logger: Logger,
  ) {}

  /**
   * The buyer is choosing another method while an attempt on a different rail
   * is open. The provider is asked first: what is already paid or on its way
   * is not set aside. An attempt that would start a provider subscription
   * cannot be left at all — paid later, it would go on charging beside the one
   * chosen now, and no rail here can call it off before it starts.
   */
  async leaveOtherAttempt(order: { id: string; mode: string }, rail: string): Promise<void> {
    const other = await this.prisma.paymentIntent.findFirst({
      where: {
        orderId: order.id,
        rail: { not: rail },
        status: { in: ['created', 'opened'] },
        supersededAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!other || other.rail === rail) return;
    let status: string = other.status;
    if (other.providerIntentId) {
      try {
        ({ status } = await this.paymentOrchestrator.syncIntentWithProvider(other.id));
      } catch (error: any) {
        this.logger.warn(`Could not check payment ${other.id} before a switch: ${error.message}`);
      }
    }
    if (status === 'opened' || status === 'paid') {
      throw new ConflictException(`This order is already being paid through ${other.rail}`);
    }
    if (status !== 'created') {
      const fresh = await this.prisma.order.findUnique({ where: { id: order.id } });
      if (fresh && fresh.status !== 'created') {
        throw new BadRequestException(`Order is in '${fresh.status}' status and cannot be paid`);
      }
      return;
    }
    if (startsProviderSubscription(order.mode, other)) throw subscriptionStillOpen(other.rail);
  }

  /**
   * Make one attempt the order's live one, setting any other aside, with the
   * order locked: what was checked before the provider was called is checked
   * again against what the other request has written since.
   */
  private async withOrderLive<T>(
    orderId: string,
    keepIntentId: string | null,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM billing.orders WHERE id = ${orderId}::uuid FOR UPDATE`,
      );
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { status: true, mode: true },
      });
      if (order && order.status !== 'created') {
        throw new ConflictException(`This order is ${order.status}; reload the page`);
      }
      const live = await tx.paymentIntent.findFirst({
        where: {
          orderId,
          status: { in: ['created', 'opened'] },
          supersededAt: null,
          ...(keepIntentId ? { id: { not: keepIntentId } } : {}),
        },
        select: { id: true, rail: true, status: true, snapshot: true },
      });
      if (live) {
        if (live.status === 'opened') {
          throw new ConflictException(`This order is already being paid through ${live.rail}`);
        }
        if (startsProviderSubscription(order?.mode, live)) throw subscriptionStillOpen(live.rail);
        await tx.paymentIntent.updateMany({
          where: { id: live.id, status: 'created' },
          data: { supersededAt: new Date() },
        });
      }
      return write(tx);
    });
  }

  async recordAttempt(
    orderId: string,
    create: Prisma.PaymentIntentCreateArgs,
  ): Promise<PaymentIntent> {
    // The same method asked for twice: the unique index answers, and the first
    // request's payment is given back to the second.
    const same = await this.prisma.paymentIntent.findFirst({
      where: {
        orderId,
        rail: String(create.data.rail),
        status: { in: ['created', 'opened'] },
        supersededAt: null,
      },
      select: { id: true },
    });
    return this.withOrderLive(orderId, same?.id ?? null, (tx) => tx.paymentIntent.create(create));
  }

  async makeLive(orderId: string, intentId: string): Promise<void> {
    await this.withOrderLive(orderId, intentId, (tx) =>
      tx.paymentIntent.updateMany({
        where: { id: intentId, status: 'created' },
        data: { supersededAt: null },
      }),
    );
  }

  /**
   * A provider refused to start a payment: log it and keep a `failed` intent
   * with the provider's (redacted) message and code in `snapshot.providerError`.
   * The intent goes straight to the DB, not through the orchestrator — a
   * failed transition there fails the order, and the buyer can still retry
   * with another method. Never throws: the caller rethrows the provider error.
   */
  async recordProviderFailure(
    error: unknown,
    ctx: {
      orderId: string;
      priceCode: string;
      rail: string;
      method?: string;
      amount: ReturnType<typeof toMoney>;
      currency: string;
    },
  ): Promise<void> {
    const providerError = summarizeProviderError(error);
    this.logger.error(
      `Payment provider ${ctx.rail}${ctx.method ? `/${ctx.method}` : ''} failed to create intent ` +
        `for order ${ctx.orderId} (price ${ctx.priceCode}, ${ctx.amount.toString()} ${ctx.currency}): ` +
        `${providerError.message}${providerError.code ? ` [code ${providerError.code}]` : ''}`,
    );
    try {
      await this.prisma.paymentIntent.create({
        data: {
          orderId: ctx.orderId,
          rail: ctx.rail,
          status: 'failed',
          method: ctx.method ?? null,
          amount: ctx.amount,
          currency: ctx.currency,
          snapshot: {
            providerError: { ...providerError, at: new Date().toISOString() },
          },
        },
      });
    } catch (persistError: any) {
      this.logger.warn(
        `Could not record failed payment intent for order ${ctx.orderId}: ${persistError?.message}`,
      );
    }
  }
}
