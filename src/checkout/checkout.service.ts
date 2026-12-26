import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../common/redis/redis.service';
import { RiskService } from '../risk/risk.service';
import { PrismaService } from '../common/services/prisma.service';
import { CatalogService } from '../catalog/catalog.service';
import { PaymentOrchestratorService } from '../payment-orchestrator/payment-orchestrator.service';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import { FunnelService } from '../funnel/funnel.service';
import {
  CreateCheckoutSessionDto,
  CheckoutSessionResponseDto,
  PaySessionResponseDto,
} from '../common/dto/checkout.dto';
import { SAFE_REF } from './open-product';
import { OpenSalePolicy } from './open-sale.policy';
import { SessionAccess } from './session/access';
import { PaymentAttempts } from './session/attempts';
import { CheckoutIdempotency } from './session/idempotency';
import { OpenSessions } from './session/open-sessions';
import { SessionPayment } from './session/pay';
import { PricedSessions } from './session/priced-sessions';
import { SessionReader } from './session/read';
import { CartSessionInput, OpenSessionInput, OpenSessionResponse } from './session/types';

export { CART_MAX_LINES, CART_MAX_QTY, checkoutPageUrl, isGuestUserId } from './session/types';
export type {
  CartSessionInput,
  OpenLineInput,
  OpenSessionInput,
  OpenSessionResponse,
} from './session/types';

/**
 * Checkout, as the rest of the service calls it.
 *
 * A session is an order: phase 1 creates it (`created`, no payment intent),
 * phase 2 pays it. The work is done by the parts in `session/`, with the same
 * arguments; the idempotency claim around creation, and the two short calls of
 * the checkout page (refresh, promo check), are here:
 *
 * - `session/idempotency`     the keys of session creation, in Redis or in the process
 * - `session/priced-sessions` phase 1 for one price and for a cart
 * - `session/open-sessions`   phase 1 for an open line
 * - `session/read`            the session as the checkout page shows it
 * - `session/access`          the checkout link and the claim of a guest order
 * - `session/pay`             phase 2: promo code, rail, payment intent
 * - `session/attempts`        which attempt is the order's live one; a refused attempt's record
 * - `session/types`           inputs, responses, the page address, guest ids
 *
 * The parts are built here and not provided to Nest: they share this
 * service's logger, so the log lines keep its name.
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
  private readonly idempotency: CheckoutIdempotency;
  private readonly access: SessionAccess;
  private readonly priced: PricedSessions;
  private readonly open: OpenSessions;
  private readonly reader: SessionReader;
  private readonly payment: SessionPayment;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogService: CatalogService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    private readonly affiliatesService: AffiliatesService,
    private readonly promoCodesService: PromoCodesService,
    private readonly funnelService: FunnelService,
    private readonly configService: ConfigService,
    private readonly redis: RedisService,
    @Optional() private readonly riskService?: RiskService,
    @Optional() private readonly openPolicy?: OpenSalePolicy,
  ) {
    this.idempotency = new CheckoutIdempotency(redis, this.logger);
    this.access = new SessionAccess(prisma, this.logger);
    this.priced = new PricedSessions(
      prisma,
      catalogService,
      affiliatesService,
      funnelService,
      configService,
      this.idempotency,
      this.logger,
      riskService,
    );
    this.open = new OpenSessions(prisma, funnelService, configService, openPolicy);
    this.reader = new SessionReader(prisma, paymentOrchestrator, this.access, openPolicy);
    this.payment = new SessionPayment(
      prisma,
      paymentOrchestrator,
      promoCodesService,
      configService,
      this.access,
      new PaymentAttempts(prisma, paymentOrchestrator, this.logger),
      this.logger,
      openPolicy,
    );
  }

  /**
   * The idempotency keys of session creation, as `session/idempotency` keeps
   * them. Creation goes through these three, and a test holds the store to
   * its answers through them (test/single-redis-client.spec.ts).
   */
  private idempotencyClaim(key: string): ReturnType<CheckoutIdempotency['idempotencyClaim']> {
    return this.idempotency.idempotencyClaim(key);
  }

  private idempotencyRelease(key: string): Promise<void> {
    return this.idempotency.idempotencyRelease(key);
  }

  private idempotencySet(key: string, value: CheckoutSessionResponseDto): Promise<void> {
    return this.idempotency.idempotencySet(key, value);
  }

  /**
   * List active payment providers for checkout.
   */
  async getPaymentMethods() {
    return this.prisma.paymentProvider.findMany({
      where: { isActive: true },
      select: { code: true, name: true, supportedModes: true, currencies: true },
    });
  }

  /**
   * Phase 1: Create checkout session.
   * Creates an order with status 'created' but does NOT create a PaymentIntent.
   * Returns { sessionId, checkoutUrl } pointing to the billing frontend checkout page.
   */
  async createSession(
    userId: string,
    dto: CreateCheckoutSessionDto,
    idempotencyKey?: string,
    clientIp?: string,
    /**
     * The service whose API key made this call, when one did. A service may
     * only sell its own catalogue: without this, any module's key could open a
     * checkout for another module's product, and the resulting order, revenue
     * and affiliate commission would land in the other module's books.
     */
    callerServiceId?: string,
  ): Promise<CheckoutSessionResponseDto> {
    // Idempotency check (Redis-backed so it survives restarts and is shared
    // across instances; falls back to an in-process Map if Redis is absent).
    const idemKey = idempotencyKey ? `checkout:idem:${userId}:${idempotencyKey}` : null;
    if (idemKey) {
      const claim = await this.idempotencyClaim(idemKey);
      if (claim.kind === 'completed') {
        this.logger.debug(
          `Returning existing checkout session for idempotency key: ${idempotencyKey}`,
        );
        return claim.value;
      }
      if (claim.kind === 'in_flight') {
        // The first request is still creating this order. Answering "not yet"
        // is the only honest reply: inventing a second order would defeat the
        // key, and returning nothing would look like success.
        throw new ConflictException(
          'A checkout with this idempotency key is already being created',
        );
      }
    }

    // From here on the key is held. Anything that throws must release it, or a
    // failed attempt would lock the client out of retrying for the full TTL.
    try {
      return await this.priced.buildSession(userId, dto, idemKey, clientIp, callerServiceId);
    } catch (error) {
      if (idemKey) await this.idempotencyRelease(idemKey);
      throw error;
    }
  }

  /**
   * A cart: several of a service's own catalogue prices, each with a
   * quantity, paid as one order on any rail.
   *
   * Billing stays the price authority: the selling service names price codes
   * and quantities, never an amount. The order carries the first line's price
   * (for its product, its service and its routing), the summed amount, and the
   * lines in its snapshot. A cart grants nothing: a product with entitlements,
   * credits or per-item rules, or a subscription, cannot be put in one, so the
   * orchestrator's grants (which read the order's one price) never under- or
   * over-grant. Promo codes do not apply to a cart (paySession refuses).
   */
  async createCartSession(
    userId: string,
    input: CartSessionInput,
    idempotencyKey: string,
    callerServiceId: string,
  ): Promise<CheckoutSessionResponseDto & { amount: string; currency: string }> {
    const idemKey = `checkout:cart:${userId}:${idempotencyKey}`;
    const claim = await this.idempotencyClaim(idemKey);
    if (claim.kind === 'completed') {
      return claim.value as CheckoutSessionResponseDto & { amount: string; currency: string };
    }
    if (claim.kind === 'in_flight') {
      throw new ConflictException('A checkout with this idempotency key is already being created');
    }
    try {
      const response = await this.priced.buildCartSession(userId, input, callerServiceId);
      await this.idempotencySet(idemKey, response);
      return response;
    } catch (error) {
      await this.idempotencyRelease(idemKey);
      throw error;
    }
  }

  /**
   * An open line: one item a service prices and names itself, sold through
   * one of its open products (see open-product.ts). The service names the
   * amount, currency, title and ref; billing checks them against the
   * product's bounds, the service's daily cap and the rails' minimums, keeps
   * them on the order, and on payment grants the product's template with the
   * ref put in (or nothing, for goods the service fulfils from its webhook).
   * Every attempt is audited, refused ones with the reason.
   */
  async createOpenSession(
    userId: string,
    input: OpenSessionInput,
    idempotencyKey: string,
    caller: { serviceId: string; serviceCode: string; clientId?: string | null },
  ): Promise<OpenSessionResponse> {
    if (!this.openPolicy) throw new BadRequestException('Open products are not sold here');
    const idemKey = `checkout:open:${caller.serviceId}:${userId}:${idempotencyKey}`;
    const claim = await this.idempotencyClaim(idemKey);
    if (claim.kind === 'completed') return claim.value as OpenSessionResponse;
    if (claim.kind === 'in_flight') {
      throw new ConflictException('A checkout with this idempotency key is already being created');
    }
    try {
      const response = await this.open.buildOpenSession(userId, input, caller);
      await this.idempotencySet(idemKey, response);
      return response;
    } catch (error) {
      await this.idempotencyRelease(idemKey);
      const line = input.line;
      await this.openPolicy.audit({
        serviceId: caller.serviceId,
        clientId: caller.clientId,
        productCode: String(line.productCode ?? ''),
        userId,
        outcome: 'refused',
        reason: (error as Error)?.message ?? 'refused',
        currency: typeof line.currency === 'string' ? line.currency.slice(0, 10) : null,
        quantity: Number.isInteger(line.quantity) ? line.quantity : null,
        ref: typeof line.ref === 'string' && SAFE_REF.test(line.ref) ? line.ref : null,
      });
      throw error;
    }
  }

  /**
   * Get session details for the checkout page.
   * Returns order info, product, price, and available payment methods.
   */
  async getSession(
    sessionId: string,
    userId?: string,
    callerServiceId?: string,
    /** The token from the checkout link: opens the order without a session. */
    linkToken?: string,
  ) {
    return this.reader.getSession(sessionId, userId, callerServiceId, linkToken);
  }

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
    return this.payment.paySession(sessionId, userId, data, buyerEmail, linkToken);
  }

  /**
   * Ask the provider about this session's payment now and apply the answer,
   * then return the session as it stands. What the checkout page calls when
   * the customer comes back from the provider's page, and while it waits —
   * so the order is settled even when no webhook arrives.
   */
  async refreshPayment(sessionId: string, userId: string | undefined, linkToken?: string) {
    const order = await this.prisma.order.findUnique({ where: { id: sessionId } });
    if (!order) throw new NotFoundException('Checkout session not found');
    if (linkToken) {
      this.access.assertLink(order, linkToken);
    } else if (!userId) {
      throw new UnauthorizedException('Authentication required');
    } else if (order.userId !== userId) {
      order.userId = await this.access.claimGuestOrder(order, userId);
    }
    const intent = await this.prisma.paymentIntent.findFirst({
      where: { orderId: order.id, status: { in: ['created', 'opened'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (intent?.providerIntentId) {
      try {
        await this.paymentOrchestrator.syncIntentWithProvider(intent.id);
      } catch (error: any) {
        // The provider being slow is not the customer's error; the page asks again.
        this.logger.warn(`Could not check payment ${intent.id}: ${error.message}`);
      }
    }
    return linkToken
      ? this.getSession(sessionId, undefined, undefined, linkToken)
      : this.getSession(sessionId, userId);
  }

  /**
   * A promo code checked against this session's price, for its buyer: what the
   * checkout page asks before paying. Works through the link like the rest of
   * the session; a signed-in user must own the order.
   */
  async validateSessionPromo(
    sessionId: string,
    promoCode: string,
    userId: string | undefined,
    linkToken?: string,
  ) {
    const order = await this.prisma.order.findUnique({ where: { id: sessionId } });
    if (!order) throw new NotFoundException('Checkout session not found');
    if (linkToken) {
      this.access.assertLink(order, linkToken);
    } else if (!userId) {
      throw new UnauthorizedException('Authentication required');
    } else if (order.userId !== userId) {
      throw new ForbiddenException('You do not have access to this session');
    }
    return this.promoCodesService.validatePromoCode(promoCode, order.priceId, order.userId);
  }
}
