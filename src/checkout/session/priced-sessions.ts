import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { AffiliatesService } from '../../affiliates/affiliates.service';
import { CatalogService } from '../../catalog/catalog.service';
import { checkItem, itemTemplate } from '../../catalog/item-entitlements';
import { resolveFrontendUrl } from '../../common/config/frontend-url';
import {
  CheckoutMode,
  CheckoutSessionResponseDto,
  CreateCheckoutSessionDto,
} from '../../common/dto/checkout.dto';
import { moneyToNumber, roundMoney, toMoney } from '../../common/money';
import { PrismaService } from '../../common/services/prisma.service';
import { FunnelService } from '../../funnel/funnel.service';
import { RiskService } from '../../risk/risk.service';
import { isWalletTopupProduct, ownTopupAddress } from '../../common/topup-product';
import { newCheckoutLink } from '../checkout-link';
import { CheckoutIdempotency } from './idempotency';
import { CART_MAX_LINES, CART_MAX_QTY, CartSessionInput, checkoutPageUrl } from './types';

/**
 * Phase 1 for the catalogue's own prices: the order of one price, and the
 * order of a cart of several. Each is created `created`, with no payment
 * intent, and answered with the address of its checkout page.
 */
export class PricedSessions {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogService: CatalogService,
    private readonly affiliatesService: AffiliatesService,
    private readonly funnelService: FunnelService,
    private readonly configService: ConfigService,
    private readonly idempotency: CheckoutIdempotency,
    private readonly logger: Logger,
    private readonly riskService?: RiskService,
  ) {}

  async buildSession(
    userId: string,
    dto: CreateCheckoutSessionDto,
    idemKey: string | null,
    clientIp?: string,
    callerServiceId?: string,
  ): Promise<CheckoutSessionResponseDto> {
    // Get price (includes product via CatalogService)
    const price = await this.catalogService.getPriceByCode(dto.priceCode);
    const product = price.product;

    if (!product) {
      throw new NotFoundException(`Product not found for price: ${dto.priceCode}`);
    }

    if (callerServiceId && product.serviceId !== callerServiceId) {
      // Deliberately the same message as an unknown price: a service key should
      // not be able to enumerate another service's catalogue by watching which
      // codes come back "wrong tenant" versus "not found".
      throw new NotFoundException(`Price not found: ${dto.priceCode}`);
    }

    // Reject checkout if the product is inactive
    if (!product.isActive) {
      throw new BadRequestException(`Product ${product.code} is not active`);
    }

    // The buyer's side need not say how it is paid: a price with a period on a
    // subscription product is a plan, anything else is bought once.
    const mode =
      dto.mode ??
      (product.type === 'subscription' && price.interval
        ? CheckoutMode.SUBSCRIPTION
        : CheckoutMode.PAYMENT);

    // Validate mode matches product type
    if (mode === 'SUBSCRIPTION' && product.type !== 'subscription') {
      throw new BadRequestException(`Product ${product.code} is not a subscription product`);
    }
    // A subscription product's price with a period may also be bought once:
    // a year paid up front, no renewal, access for exactly that period
    // (grantEntitlementsForOrder → orderAccessEndsAt, #191). Refusing it here
    // left #191 unreachable — every one-time annual licence on inite.ai was
    // answered 400 at checkout. A price without a period on a subscription
    // product still has to be bought as a subscription.
    if (mode === 'PAYMENT' && product.type === 'subscription' && !price.interval) {
      throw new BadRequestException(
        `Product ${product.code} is a subscription product, use SUBSCRIPTION mode`,
      );
    }

    // A wallet top-up is paid out in USDC to the address the order names, so
    // the order names the buyer's own INITE wallet or is not opened: whoever
    // asks, and whatever their metadata says.
    if (
      isWalletTopupProduct(product) &&
      !(await ownTopupAddress(this.prisma, userId, dto.metadata))
    ) {
      throw new BadRequestException(
        'A wallet top-up is opened from the fund page of an INITE wallet, for that wallet',
      );
    }

    // A product sold per item (a chapter, an episode): the selling service
    // names the item, never the buyer, and it must fit the product's patterns.
    let item: Record<string, string> | undefined;
    const template = itemTemplate(product);
    if (template) {
      if (!callerServiceId) {
        throw new BadRequestException(
          `Product ${product.code} is sold per item; its site opens the checkout`,
        );
      }
      item = checkItem(template, (dto.metadata as Record<string, unknown> | undefined)?.item);
    }

    // Handle referral code if provided
    if (dto.referralCode) {
      const affiliate = await this.affiliatesService.getAffiliateByCode(dto.referralCode);
      if (affiliate) {
        // Self-referral prevention
        if (affiliate.userId === userId) {
          this.logger.debug(`Self-referral blocked for user ${userId}`);
        } else {
          try {
            await this.affiliatesService.trackReferral(affiliate.id, userId, dto.referralCode);
          } catch (error: any) {
            this.logger.debug(`Referral tracking: ${error.message}`);
          }
        }
      }
    }

    // Create order with status 'created' — do NOT create payment intent
    const link = newCheckoutLink();
    const order = await this.prisma.order.create({
      data: {
        userId,
        priceId: price.id,
        mode,
        status: 'created',
        amount: price.amount,
        currency: price.currency,
        externalId: `order_${randomUUID()}`,
        // What was bought, as it read at this moment. Without it, renaming a
        // product or repricing it rewrites what every past order says it was
        // for.
        snapshot: {
          priceCode: price.code,
          priceAmount: price.amount.toString(),
          currency: price.currency,
          interval: price.interval ?? null,
          trialDays: price.trialDays ?? null,
          productCode: product.code,
          productName: product.name,
          productType: product.type,
          serviceId: product.serviceId ?? null,
          ...(item ? { item } : {}),
          capturedAt: new Date().toISOString(),
        },
        metadata: {
          ...dto.metadata,
          ...(item ? { item } : {}),
          referralCode: dto.referralCode,
          successUrl: dto.successUrl,
          errorUrl: dto.errorUrl,
          linkTokenHash: link.hash,
        },
      },
    });

    // Risk assessment (monitor-only unless RISK_BLOCKING_ENABLED)
    if (this.riskService) {
      try {
        const risk = await this.riskService.assessCheckout(order, {
          ip: clientIp,
        });
        if (risk.status === 'blocked') {
          await this.prisma.order.update({
            where: { id: order.id },
            data: {
              status: 'failed',
              metadata: { ...(order.metadata as any), riskBlocked: true },
            },
          });
          throw new BadRequestException('This order cannot be processed. Please contact support.');
        }
      } catch (error: any) {
        if (error instanceof BadRequestException) throw error;
        // Risk scoring must never break checkout
        this.logger.warn(`Risk assessment failed: ${error.message}`);
      }
    }

    // Track funnel event: checkout_started
    this.funnelService.track({
      userId,
      eventType: 'checkout_started',
      stage: 'checkout',
      orderId: order.id,
      productId: price.productId,
      serviceId: product.serviceId ?? undefined,
      amount: Number(order.amount),
      currency: order.currency,
      properties: {
        priceCode: dto.priceCode,
        referralCode: dto.referralCode,
      },
    });

    const frontendUrl = resolveFrontendUrl(this.configService);
    const response: CheckoutSessionResponseDto = {
      sessionId: order.id,
      checkoutUrl: `${checkoutPageUrl(frontendUrl, order.id, dto.locale)}#t=${link.token}`,
    };

    // Store for idempotency
    if (idemKey) {
      await this.idempotency.idempotencySet(idemKey, response);
    }

    return response;
  }

  async buildCartSession(
    userId: string,
    input: CartSessionInput,
    callerServiceId: string,
  ): Promise<CheckoutSessionResponseDto & { amount: string; currency: string }> {
    const lines = input.lines ?? [];
    if (lines.length === 0 || lines.length > CART_MAX_LINES) {
      throw new BadRequestException(`A cart has 1 to ${CART_MAX_LINES} lines`);
    }
    const seen = new Set<string>();
    const priced: Array<{
      price: Awaited<ReturnType<CatalogService['getPriceByCode']>>;
      quantity: number;
    }> = [];
    for (const line of lines) {
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > CART_MAX_QTY) {
        throw new BadRequestException(`A cart line's quantity is 1 to ${CART_MAX_QTY}`);
      }
      if (seen.has(line.priceCode)) {
        throw new BadRequestException(`Price ${line.priceCode} is in the cart twice`);
      }
      seen.add(line.priceCode);
      const price = await this.catalogService.getPriceByCode(line.priceCode);
      const product = price.product;
      // Another service's price reads as unknown, as in createSession.
      if (!product || product.serviceId !== callerServiceId) {
        throw new NotFoundException(`Price not found: ${line.priceCode}`);
      }
      if (!product.isActive) {
        throw new BadRequestException(`Product ${product.code} is not active`);
      }
      if (product.type === 'subscription' || price.interval) {
        throw new BadRequestException(`Product ${product.code} cannot be sold in a cart`);
      }
      const meta = (product.metadata as Record<string, any>) || {};
      if (
        itemTemplate(product) ||
        meta.entitlements ||
        meta.entitlementKey ||
        meta.credits ||
        meta.creditsPerPeriod ||
        meta.commitment
      ) {
        throw new BadRequestException(
          `Product ${product.code} grants access and cannot be sold in a cart`,
        );
      }
      priced.push({ price, quantity: line.quantity });
    }
    const currency = String(priced[0].price.currency).toUpperCase();
    if (priced.some((p) => String(p.price.currency).toUpperCase() !== currency)) {
      throw new BadRequestException('Every price in a cart has the same currency');
    }
    const amount = roundMoney(
      priced.reduce((sum, p) => sum.plus(toMoney(p.price.amount).mul(p.quantity)), toMoney(0)),
    );
    if (amount.lte(0)) {
      throw new BadRequestException('A cart must cost something');
    }

    const first = priced[0].price;
    const items = priced.map((p) => ({
      priceCode: p.price.code,
      productCode: p.price.product.code,
      productName: p.price.product.name,
      quantity: p.quantity,
      unitAmount: toMoney(p.price.amount).toFixed(2),
      lineAmount: roundMoney(toMoney(p.price.amount).mul(p.quantity)).toFixed(2),
    }));
    const link = newCheckoutLink();
    const order = await this.prisma.order.create({
      data: {
        userId,
        priceId: first.id,
        mode: 'PAYMENT',
        status: 'created',
        amount,
        currency: first.currency,
        externalId: `order_${randomUUID()}`,
        snapshot: {
          priceCode: first.code,
          priceAmount: first.amount.toString(),
          currency: first.currency,
          interval: null,
          trialDays: null,
          productCode: first.product.code,
          productName: first.product.name,
          productType: first.product.type,
          serviceId: first.product.serviceId ?? null,
          cart: items,
          capturedAt: new Date().toISOString(),
        },
        metadata: {
          ...(input.metadata ?? {}),
          cart: items,
          successUrl: input.successUrl,
          errorUrl: input.errorUrl,
          linkTokenHash: link.hash,
        },
      },
    });

    this.funnelService.track({
      userId,
      eventType: 'checkout_started',
      stage: 'checkout',
      orderId: order.id,
      productId: first.productId,
      serviceId: first.product.serviceId ?? undefined,
      amount: moneyToNumber(amount),
      currency: order.currency,
      properties: { priceCode: first.code, cartLines: items.length },
    });

    const frontendUrl = resolveFrontendUrl(this.configService);
    return {
      sessionId: order.id,
      checkoutUrl: `${checkoutPageUrl(frontendUrl, order.id, input.locale)}#t=${link.token}`,
      amount: amount.toFixed(2),
      currency: String(order.currency),
    };
  }
}
