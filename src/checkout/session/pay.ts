import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readPolicy } from '../../commitments/commitment-policy';
import { resolveFrontendUrl } from '../../common/config/frontend-url';
import { Connector } from '../../common/connectors/connector.interface';
import { PaySessionResponseDto } from '../../common/dto/checkout.dto';
import { CreateIntentInput } from '../../common/interfaces/payment-rail-adapter.interface';
import { moneyToNumber, toMoney } from '../../common/money';
import { PrismaService } from '../../common/services/prisma.service';
import { PaymentOrchestratorService } from '../../payment-orchestrator/payment-orchestrator.service';
import { PromoCodesService } from '../../promo-codes/promo-codes.service';
import { OpenSalePolicy } from '../open-sale.policy';
import { quoteInput, railDecision } from '../rail-decision';
import { SessionAccess } from './access';
import { PaymentAttempts } from './attempts';

/**
 * Phase 2: paying a session. The promo code is applied, the rail is chosen
 * and asked for a payment, and the attempt is recorded as the order's live
 * one; an order discounted to nothing is fulfilled at once.
 */
export class SessionPayment {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    private readonly promoCodesService: PromoCodesService,
    private readonly configService: ConfigService,
    private readonly access: SessionAccess,
    private readonly attempts: PaymentAttempts,
    private readonly logger: Logger,
    private readonly openPolicy?: OpenSalePolicy,
  ) {}

  /**
   * Phase 2: Initiate payment for a checkout session.
   * Validates promo code, applies discount, creates PaymentIntent.
   * If amount is 0 (100% discount), fulfills immediately and returns successUrl.
   */
  async paySession(
    sessionId: string,
    userId: string | undefined,
    data: {
      rail?: string;
      promoCode?: string;
      cryptoChain?: string;
      cryptoToken?: string;
      method?: string;
    },
    buyerEmail?: string,
    linkToken?: string,
  ): Promise<PaySessionResponseDto> {
    const order = await this.prisma.order.findUnique({
      where: { id: sessionId },
      include: {
        price: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Checkout session not found');
    }

    // Paid through the link, the order stays with the buyer the store opened
    // it for: their DID for a signed-in store, the store's guest id otherwise.
    if (linkToken) {
      this.access.assertLink(order, linkToken);
      userId = order.userId;
    } else if (!userId) {
      throw new UnauthorizedException('Authentication required');
    } else if (order.userId !== userId) {
      order.userId = await this.access.claimGuestOrder(order, userId);
    }

    if (order.status !== 'created') {
      throw new BadRequestException(`Order is in '${order.status}' status and cannot be paid`);
    }

    const price = order.price;
    const product = price.product;
    const metadata = (order.metadata as Record<string, any>) || {};
    // A stake is the person's own money held against a promise, not a sale: a
    // discount would hold less than the promise says (docs/commitments.md).
    if (data.promoCode && readPolicy(product.metadata)) {
      throw new BadRequestException('Promo codes do not apply to a stake');
    }
    // Decimal is what is stored and what is written back; the number below is
    // only for the adapter interface, which takes one.
    let orderAmountDecimal = toMoney(order.amount);
    const originalAmount = moneyToNumber(orderAmountDecimal);

    // Validate + apply promo code if provided (wrapped in transaction to prevent race conditions)
    let promoValidation: any = null;
    // The same code sent again with a second pay call — a crypto customer
    // switching network, a retry — was already applied to this order's amount
    // and counted against its limits. Applying it twice would refuse the
    // customer for having used their one redemption on this very order.
    const promoAlreadyApplied =
      !!data.promoCode && !!metadata.promoCodeId && metadata.promoCode === data.promoCode;
    // A promo code is checked against one price; a cart is several.
    if (data.promoCode && Array.isArray(metadata.cart)) {
      throw new BadRequestException('A promo code does not apply to a cart');
    }
    if (data.promoCode && !promoAlreadyApplied) {
      promoValidation = await this.promoCodesService.validatePromoCode(
        data.promoCode,
        price.id,
        userId,
      );

      if (!promoValidation.isValid) {
        throw new BadRequestException(`Invalid promo code: ${promoValidation.error}`);
      }

      orderAmountDecimal = toMoney(promoValidation.finalAmount);

      // Atomic transaction: re-check per-user limit + increment usage + create record + update order
      await this.prisma.$transaction(async (tx) => {
        // Re-check per-user limit INSIDE transaction to prevent TOCTOU race
        if (promoValidation.promoCode.maxUsagePerUser !== null) {
          // One buyer's uses of one code are counted one at a time: without
          // the lock two of their orders paid at once both read the same
          // count and both pass.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`promo:${promoValidation.promoCode.id}:${userId}`}))`;
          const userUsageCount = await tx.promoCodeUsage.count({
            where: {
              promoCodeId: promoValidation.promoCode.id,
              userId,
            },
          });
          if (userUsageCount >= promoValidation.promoCode.maxUsagePerUser) {
            throw new BadRequestException('Promo code per-user limit reached');
          }
        }

        // Atomically increment global usage count with WHERE condition to prevent race
        const updated = await tx.promoCode.updateMany({
          where: {
            id: promoValidation.promoCode.id,
            currentUsageCount: {
              lt: promoValidation.promoCode.maxUsageCount || 999999999,
            },
          },
          data: { currentUsageCount: { increment: 1 } },
        });
        if (updated.count === 0) {
          throw new BadRequestException('Promo code usage limit reached');
        }

        // Create usage record
        await tx.promoCodeUsage.create({
          data: {
            promoCodeId: promoValidation.promoCode.id,
            orderId: order.id,
            userId,
            discountApplied: promoValidation.discountAmount,
            originalAmount,
            finalAmount: promoValidation.finalAmount,
          },
        });

        // Update order with discounted amount and promo metadata
        await tx.order.update({
          where: { id: order.id },
          data: {
            amount: orderAmountDecimal,
            metadata: {
              ...metadata,
              promoCode: data.promoCode,
              promoCodeId: promoValidation.promoCode.id,
              originalAmount,
              discountAmount: promoValidation.discountAmount,
            },
          },
        });
      });
    }

    const successUrl = metadata.successUrl || '';
    const errorUrl = metadata.errorUrl || '';

    // If amount is 0 (100% discount), skip payment — fulfill immediately
    const orderAmount = moneyToNumber(orderAmountDecimal);
    if (orderAmountDecimal.isZero()) {
      const paymentIntent = await this.prisma.paymentIntent.create({
        data: {
          orderId: order.id,
          rail: 'PROMO',
          status: 'created',
          providerIntentId: `promo_${order.id}`,
          amount: 0,
          currency: price.currency,
          snapshot: { promoCode: data.promoCode, fullDiscount: true },
        },
      });

      // Transition created → paid triggers full fulfillment (order status, entitlements, etc.)
      await this.paymentOrchestrator.applyStateTransition(paymentIntent.id, 'paid');

      return {
        checkoutUrl: successUrl,
        paymentIntentId: paymentIntent.id,
      };
    }

    // Determine rail for payment
    let rail: string;
    const open = product.type === 'open';
    if (open && !this.openPolicy) {
      throw new BadRequestException('Open products are not sold here');
    }
    if (data.rail) {
      rail = data.rail;
    } else if (open) {
      const [first] = await this.openPolicy!.eligibleRails(order.currency, orderAmountDecimal);
      if (!first) {
        throw new BadRequestException('No payment method takes an amount this small');
      }
      rail = first;
    } else {
      const activeProvider = await this.prisma.paymentProvider.findFirst({
        where: { isActive: true },
      });
      if (!activeProvider) {
        throw new BadRequestException('No payment providers are configured.');
      }
      rail = activeProvider.code;
    }

    if (open) {
      // The minimum the checkout page applied, enforced: a rail named directly
      // is held to it too. Then the service's day, counting this order once.
      if (!(await this.openPolicy!.railTakes(rail, order.currency, orderAmountDecimal))) {
        throw new BadRequestException(
          `${rail} does not take ${orderAmountDecimal.toFixed(2)} ${order.currency}; choose another payment method`,
        );
      }
      const service = product.serviceId
        ? await this.prisma.service.findUnique({ where: { id: product.serviceId } })
        : null;
      if (!service) throw new BadRequestException('This open product has no service');
      await this.openPolicy!.assertWithinCap(service, order.currency, orderAmountDecimal, order.id);
    }

    let adapter: Connector | null;
    try {
      adapter = (this.paymentOrchestrator.getAdapter(rail) as Connector) ?? null;
    } catch {
      adapter = null;
    }

    // The rail says what it would do with this order; a refusal is left to the
    // adapter, which answers the buyer in its own words as it always has.
    const railRow = await this.prisma.paymentProvider.findUnique?.({
      where: { code: rail },
      select: { code: true, currencies: true, config: true },
    });
    const decision =
      adapter && railRow
        ? railDecision(
            adapter,
            railRow,
            quoteInput({ ...order, amount: orderAmountDecimal } as any),
          )
        : null;

    const intentInput: CreateIntentInput = {
      orderId: order.externalId!,
      amount: orderAmount,
      exactAmount: orderAmountDecimal.toFixed(),
      ...(decision?.ok ? { purpose: decision.purpose } : {}),
      currency: price.currency,
      mode: order.mode,
      successUrl,
      errorUrl,
      cryptoChainId: data.cryptoChain,
      cryptoToken: data.cryptoToken,
      method: data.method,
      metadata: {
        ...metadata,
        order_id: order.id,
        price_code: price.code,
        product_code: product.code,
        // Rails that collect the buyer's email (lava.top requires one) and
        // send the customer back when they are done.
        buyerEmail:
          metadata.buyerEmail || metadata.email || (await this.buyerEmail(userId, buyerEmail)),
        returnUrl: `${resolveFrontendUrl(this.configService)}/orders`,
        checkoutReturnUrl: `${resolveFrontendUrl(this.configService)}/checkout/${order.id}`,
      },
    };

    // Reuse a still-live intent for this order + rail instead of creating a
    // second one. Without this a double-click / retry (or two tabs) issues two
    // payment URLs for the same order — the customer can pay both and get
    // double-charged. A DIFFERENT rail is a deliberate method switch: the previous
    // attempt is set aside (superseded) when the new one is recorded.
    await this.attempts.leaveOtherAttempt(order, rail);
    const liveIntent = await this.prisma.paymentIntent.findFirst({
      where: {
        orderId: order.id,
        rail,
        status: { in: ['created', 'opened'] },
        // One set aside earlier is brought back if it is for the same money.
        OR: [{ supersededAt: null }, { amount: orderAmountDecimal, status: 'created' }],
      },
      orderBy: { createdAt: 'desc' },
    });
    if (liveIntent) {
      // Unless the rail says this request needs a new one — a crypto customer
      // who switched network, or whose invoice ran out of time. The old intent
      // is closed without touching the order, which is still being paid for.
      const replace = adapter?.replaceLiveIntent
        ? await adapter.replaceLiveIntent(liveIntent, intentInput)
        : false;
      if (!replace) {
        this.logger.log(
          `Reusing live payment intent ${liveIntent.id} for order ${order.id} (${rail})`,
        );
        if (liveIntent.supersededAt) await this.attempts.makeLive(order.id, liveIntent.id);
        return {
          checkoutUrl: liveIntent.checkoutUrl || '',
          paymentIntentId: liveIntent.id,
          ...(await this.describe(adapter, liveIntent)),
        };
      }
      await adapter?.releaseIntent?.(liveIntent);
      await this.prisma.paymentIntent.updateMany({
        where: { id: liveIntent.id, status: 'created' },
        data: { status: 'expired' },
      });
      this.logger.log(`Replaced payment intent ${liveIntent.id} for order ${order.id} (${rail})`);
    }

    if (!adapter) {
      throw new BadRequestException(
        `Payment provider ${rail} is not available. Please select another payment method.`,
      );
    }

    // Create payment intent with adapter. A provider refusal used to leave no
    // trace but the buyer's error message: record it, then rethrow unchanged.
    let intentResult: Awaited<ReturnType<Connector['createPaymentIntent']>>;
    try {
      intentResult = await adapter.createPaymentIntent(intentInput);
    } catch (error) {
      await this.attempts.recordProviderFailure(error, {
        orderId: order.id,
        priceCode: price.code,
        rail,
        method: data.method,
        amount: orderAmountDecimal,
        currency: price.currency,
      });
      throw error;
    }
    const crypto = rail === 'CRYPTO' ? intentResult.metadata || {} : null;

    // Create payment intent record. The partial unique index
    // (payment_intents_one_live_per_order) enforces one live intent per order at
    // the DB level, closing the race the reuse-check above can't (two requests
    // that both miss the check before either inserts). If a concurrent request
    // won, our insert hits a unique violation (P2002) — reuse the winner's intent
    // instead of surfacing a 500. Our own provider intent is left to expire.
    let paymentIntent;
    try {
      paymentIntent = await this.attempts.recordAttempt(order.id, {
        data: {
          orderId: order.id,
          rail,
          status: 'created',
          providerIntentId: intentResult.providerIntentId,
          providerCheckoutId: intentResult.providerCheckoutId,
          checkoutUrl: intentResult.checkoutUrl,
          amount: orderAmountDecimal,
          currency: price.currency,
          expiresAt: intentResult.expiresAt,
          snapshot: intentResult.metadata || {},
          ...(crypto
            ? {
                method: 'crypto',
                cryptoChainId: crypto.chain ?? null,
                cryptoToken: crypto.token ?? null,
                cryptoAmount: crypto.amount ?? null,
                receiverAddress: crypto.receiverAddress ?? null,
              }
            : {}),
        },
      });
    } catch (error: any) {
      if (error instanceof ConflictException) {
        await adapter.releaseIntent?.({ providerIntentId: intentResult.providerIntentId });
        throw error;
      }
      if (error?.code === 'P2002') {
        await adapter.releaseIntent?.({ providerIntentId: intentResult.providerIntentId });
        const winner = await this.prisma.paymentIntent.findFirst({
          where: {
            orderId: order.id,
            rail,
            status: { in: ['created', 'opened'] },
            supersededAt: null,
          },
          orderBy: { createdAt: 'desc' },
        });
        if (winner) {
          this.logger.log(
            `Concurrent intent race for order ${order.id} (${rail}) — reusing ${winner.id}`,
          );
          return {
            checkoutUrl: winner.checkoutUrl || '',
            paymentIntentId: winner.id,
            ...(await this.describe(adapter, winner)),
          };
        }
        throw new ConflictException(
          'Another payment for this order was just started; reload to continue it',
        );
      }
      throw error;
    }

    return {
      checkoutUrl: intentResult.checkoutUrl || '',
      paymentIntentId: paymentIntent.id,
      ...(await this.describe(adapter, paymentIntent)),
    };
  }

  /**
   * The buyer's email: from their token, or the last one this service saw
   * for them. Undefined when neither exists; a rail that needs one says so.
   */
  private async buyerEmail(userId: string, fromToken?: string): Promise<string | undefined> {
    if (fromToken) return fromToken;
    const contact = await this.prisma.userContact
      ?.findUnique({ where: { userId }, select: { email: true } })
      .catch(() => null);
    return contact?.email ?? undefined;
  }

  /**
   * Payment instructions for a rail that has no page to redirect to, as a
   * fragment of the pay response — empty for rails that redirect.
   */
  private async describe(
    adapter: Connector | null,
    intent: { providerIntentId: string | null; status: string; snapshot: unknown },
  ): Promise<{ payment?: Record<string, any> }> {
    const payment = adapter?.describeIntent ? await adapter.describeIntent(intent) : null;
    return payment ? { payment } : {};
  }
}
