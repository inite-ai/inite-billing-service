import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { resolveFrontendUrl } from '../../common/config/frontend-url';
import { moneyToNumber, roundMoney } from '../../common/money';
import { PrismaService } from '../../common/services/prisma.service';
import { FunnelService } from '../../funnel/funnel.service';
import { newCheckoutLink } from '../checkout-link';
import {
  checkBounds,
  checkRef,
  openConfig,
  openEntitlementKey,
  openPriceCode,
  parseOpenAmount,
  sanitizeTitle,
} from '../open-product';
import { OpenSalePolicy } from '../open-sale.policy';
import { CART_MAX_QTY, checkoutPageUrl, OpenSessionInput, OpenSessionResponse } from './types';

/**
 * Phase 1 for an open line: the order of one item a service prices and names
 * itself, checked against its open product, and the audit row beside it.
 */
export class OpenSessions {
  constructor(
    private readonly prisma: PrismaService,
    private readonly funnelService: FunnelService,
    private readonly configService: ConfigService,
    private readonly openPolicy?: OpenSalePolicy,
  ) {}

  async buildOpenSession(
    userId: string,
    input: OpenSessionInput,
    caller: { serviceId: string; serviceCode: string; clientId?: string | null },
  ): Promise<OpenSessionResponse> {
    const line = input.line;
    const product = await this.prisma.product.findUnique({
      where: { code: String(line.productCode) },
      include: { service: true },
    });
    // Another service's product reads as unknown, as a price does.
    if (!product || product.serviceId !== caller.serviceId || !product.service) {
      throw new NotFoundException(`Product not found: ${line.productCode}`);
    }
    if (!product.isActive) throw new BadRequestException(`Product ${product.code} is not active`);
    const config = openConfig(product, caller.serviceCode);

    const currency = String(line.currency ?? '').toUpperCase();
    const unit = parseOpenAmount(line.amount);
    checkBounds(unit, currency, config);
    const title = sanitizeTitle(line.title);
    const ref = checkRef(line.ref, config);
    const quantity = line.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > CART_MAX_QTY) {
      throw new BadRequestException(`An open line's quantity is 1 to ${CART_MAX_QTY}`);
    }
    const entitlementKey = openEntitlementKey(config, ref);
    // Access is granted once, whatever the quantity: one of it is all one can buy.
    if (entitlementKey && quantity !== 1) {
      throw new BadRequestException('A line that grants access is bought once (quantity 1)');
    }
    const amount = roundMoney(unit.mul(quantity));

    await this.openPolicy!.assertWithinCap(product.service, currency, amount);
    const rails = await this.openPolicy!.eligibleRails(currency, amount);
    if (rails.length === 0) {
      throw new UnprocessableEntityException(
        `No payment method takes ${amount.toFixed(2)} ${currency}: it is below every provider's minimum`,
      );
    }

    // The order hangs on one internal price per product and currency, amount
    // 0, never sold by its code (CatalogService.getPriceByCode refuses it).
    const priceCode = openPriceCode(product.code, currency);
    if (priceCode.length > 100) {
      throw new BadRequestException(`Product code ${product.code} is too long to sell open`);
    }
    const price = await this.prisma.price.upsert({
      where: { code: priceCode },
      create: {
        productId: product.id,
        code: priceCode,
        currency,
        amount: 0,
        metadata: { open: true },
      },
      update: {},
    });
    if (price.productId !== product.id || !price.isActive) {
      throw new BadRequestException(`Product ${product.code} is not sold in ${currency} now`);
    }

    const item = {
      priceCode,
      productCode: product.code,
      productName: title,
      quantity,
      unitAmount: unit.toFixed(2),
      lineAmount: amount.toFixed(2),
      ref,
    };
    const open = { ...item, title, entitlementKey };
    const link = newCheckoutLink();
    const order = await this.prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          userId,
          priceId: price.id,
          mode: 'PAYMENT',
          status: 'created',
          amount,
          currency,
          externalId: `order_${randomUUID()}`,
          snapshot: {
            priceCode,
            priceAmount: amount.toString(),
            currency,
            interval: null,
            trialDays: null,
            productCode: product.code,
            productName: title,
            productType: 'open',
            serviceId: product.serviceId,
            open,
            cart: [item],
            capturedAt: new Date().toISOString(),
          },
          metadata: {
            ...(input.metadata ?? {}),
            open,
            cart: [item],
            // The per-item grant the orchestrator already makes on payment.
            ...(entitlementKey ? { item: { ref } } : { item: null }),
            successUrl: input.successUrl,
            errorUrl: input.errorUrl,
            linkTokenHash: link.hash,
          },
        },
      });
      await tx.openSaleAudit.create({
        data: {
          serviceId: caller.serviceId,
          clientId: caller.clientId ?? null,
          productCode: product.code,
          orderId: created.id,
          userId,
          outcome: 'opened',
          amount,
          currency,
          quantity,
          title,
          ref,
          entitlementKey,
        },
      });
      return created;
    });

    this.funnelService.track({
      userId,
      eventType: 'checkout_started',
      stage: 'checkout',
      orderId: order.id,
      productId: product.id,
      serviceId: product.serviceId ?? undefined,
      amount: moneyToNumber(amount),
      currency,
      properties: { priceCode, open: true },
    });

    const frontendUrl = resolveFrontendUrl(this.configService);
    return {
      sessionId: order.id,
      checkoutUrl: `${checkoutPageUrl(frontendUrl, order.id, input.locale)}#t=${link.token}`,
      amount: amount.toFixed(2),
      currency,
      rails,
      ...(entitlementKey ? { entitlementKey } : {}),
    };
  }
}
