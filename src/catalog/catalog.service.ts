import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PayabilityService, PriceToAsk } from '../checkout/payability.service';
import { heldPrefixes, priceRefusal, productRefusal, refuse } from './service-catalog-rules';
import { PrismaService } from '../common/services/prisma.service';
import {
  ProductResponseDto,
  PriceResponseDto,
  StorefrontResponseDto,
} from '../common/dto/catalog.dto';
import { ProductType } from '@prisma/client';

function displayNameOf(service: { name: string; metadata: unknown }): string {
  const meta = (service.metadata ?? {}) as Record<string, unknown>;
  return typeof meta.displayName === 'string' && meta.displayName.trim()
    ? meta.displayName.trim()
    : service.name;
}

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly payabilityService?: PayabilityService,
  ) {}

  async getProducts(serviceId?: string): Promise<ProductResponseDto[]> {
    // An open product has no price to show: its service names one per sale.
    const where: any = { isActive: true, type: { not: 'open' } };
    if (serviceId) where.serviceId = serviceId;

    const products = await this.prisma.product.findMany({
      where,
      include: { prices: { where: { isActive: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return products.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      serviceId: p.serviceId || undefined,
      moduleScope: p.moduleScope,
      type: p.type,
      isActive: p.isActive,
      metadata: p.metadata as Record<string, any> | undefined,
      prices: p.prices.map((pr) => ({
        id: pr.id,
        productId: pr.productId,
        code: pr.code,
        currency: pr.currency,
        amount: pr.amount.toString(),
        interval: pr.interval || undefined,
        trialDays: pr.trialDays || undefined,
        graceDays: pr.graceDays || undefined,
        isActive: pr.isActive,
      })),
    }));
  }

  /**
   * The public storefront: every active service with its listed products and
   * their active prices, for the catalog page.
   *
   * A product stays out when its metadata says `unlisted: true` — it is still
   * active and can be bought by a direct link (a test product, a private
   * offer) — or when it has no active price to buy it with. Prices carry their
   * metadata here (a credit pack's `credits`), which the plain product list
   * leaves out. Services without anything to show are dropped.
   */
  async getStorefront(): Promise<StorefrontResponseDto> {
    const [services, products] = await Promise.all([
      this.prisma.service.findMany({
        where: { isActive: true },
        select: { id: true, code: true, name: true, metadata: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.product.findMany({
        where: { isActive: true, serviceId: { not: null }, type: { not: 'open' } },
        include: { prices: { where: { isActive: true }, orderBy: { amount: 'asc' } } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const pay = await this.payability(
      products.flatMap((product) => product.prices.map((price) => ({ ...price, product }))),
    );
    const listed = products.filter((p) => {
      const meta = (p.metadata ?? {}) as Record<string, unknown>;
      return meta.unlisted !== true && p.prices.length > 0;
    });

    return {
      services: services
        .map((service) => ({
          id: service.id,
          code: service.code,
          // `metadata.displayName` is the name customers see; `name` is the
          // operator's (often a working title like "analitics").
          name: displayNameOf(service),
          products: listed
            .filter((p) => p.serviceId === service.id)
            .map((p) => ({
              id: p.id,
              code: p.code,
              name: p.name,
              serviceId: p.serviceId || undefined,
              moduleScope: p.moduleScope,
              type: p.type,
              isActive: p.isActive,
              metadata: p.metadata as Record<string, any> | undefined,
              prices: p.prices.map((pr) => ({
                id: pr.id,
                productId: pr.productId,
                code: pr.code,
                currency: pr.currency,
                amount: pr.amount.toString(),
                interval: pr.interval || undefined,
                trialDays: pr.trialDays || undefined,
                graceDays: pr.graceDays || undefined,
                isActive: pr.isActive,
                metadata: (pr.metadata ?? undefined) as Record<string, any> | undefined,
                ...pay(pr.code),
              })),
            })),
        }))
        .filter((service) => service.products.length > 0),
    };
  }

  async getPrices(productCode?: string, serviceId?: string): Promise<PriceResponseDto[]> {
    const where: any = { isActive: true };

    if (productCode) {
      const product = await this.prisma.product.findUnique({
        where: { code: productCode },
      });
      if (!product) {
        throw new NotFoundException(`Product not found: ${productCode}`);
      }
      where.productId = product.id;
    }

    if (serviceId) {
      where.product = { ...where.product, serviceId };
    }
    // An open product's anchor prices (amount 0) are not prices to show.
    where.product = { ...where.product, type: { not: 'open' } };

    const prices = await this.prisma.price.findMany({
      where,
      include: { product: true },
      orderBy: { createdAt: 'desc' },
    });

    const pay = await this.payability(prices as any);
    return prices.map((p) => ({
      id: p.id,
      productId: p.productId,
      code: p.code,
      currency: p.currency,
      amount: p.amount.toString(),
      interval: p.interval || undefined,
      trialDays: p.trialDays || undefined,
      graceDays: p.graceDays || undefined,
      isActive: p.isActive,
      ...pay(p.code),
    }));
  }

  /** The payment fields of each price; none when rails cannot be asked here. */
  private async payability(prices: PriceToAsk[]) {
    const answers = this.payabilityService
      ? await this.payabilityService.forPrices(prices).catch((error: any) => {
          // The catalogue is read by every site: it does not go down with this.
          this.logger.warn(`Payability not answered: ${error?.message}`);
          return null;
        })
      : null;
    return (code: string) => {
      const a = answers?.get(code);
      return a
        ? { payable: a.state !== 'unpayable', collects: a.collects, methods: a.methods }
        : {};
    };
  }

  async getPriceByCode(code: string) {
    const price = await this.prisma.price.findUnique({
      where: { code },
      include: { product: true },
    });

    // An open product's prices only anchor its orders (amount 0): sold by
    // price code, one would go through as a free order. They are reached only
    // through an open line (CheckoutService.createOpenSession).
    if (!price || !price.isActive || price.product?.type === 'open') {
      throw new NotFoundException(`Price not found: ${code}`);
    }

    return price;
  }

  // ─── Service-scoped CRUD ─────────────────────────────────

  async getServiceProducts(serviceId: string) {
    return this.prisma.product.findMany({
      where: { serviceId },
      include: { prices: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** The calling service's code: its entitlements' namespace (service-catalog-rules.ts). */
  private async serviceCode(serviceId: string): Promise<string> {
    const service = await this.prisma.service.findUnique({
      where: { id: serviceId },
      select: { code: true },
    });
    if (!service) throw new NotFoundException('Service not found');
    return service.code;
  }

  /** The namespaces the service's products grant today: one read of their metadata. */
  private async servicePrefixes(serviceId: string): Promise<Set<string>> {
    const rows = await this.prisma.product.findMany({
      where: { serviceId },
      select: { metadata: true },
    });
    return heldPrefixes(rows.map((r) => r.metadata));
  }

  async createServiceProduct(
    serviceId: string,
    data: {
      code: string;
      name: string;
      type: ProductType;
      moduleScope?: string;
      metadata?: any;
    },
  ) {
    refuse(
      productRefusal(
        await this.serviceCode(serviceId),
        data,
        undefined,
        await this.servicePrefixes(serviceId),
      ),
    );
    const existing = await this.prisma.product.findFirst({
      where: { code: data.code, serviceId },
    });
    if (existing) {
      throw new BadRequestException(`Product with code '${data.code}' already exists`);
    }
    return this.prisma.product.create({
      data: {
        ...data,
        moduleScope: data.moduleScope || 'default',
        serviceId,
      },
    });
  }

  async updateServiceProduct(
    serviceId: string,
    productId: string,
    data: { name?: string; isActive?: boolean; metadata?: any },
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, serviceId },
    });
    if (!product) throw new NotFoundException('Product not found');
    if (data.metadata !== undefined) {
      refuse(
        productRefusal(
          await this.serviceCode(serviceId),
          { metadata: data.metadata },
          product.metadata,
          await this.servicePrefixes(serviceId),
        ),
      );
    }
    return this.prisma.product.update({ where: { id: productId }, data });
  }

  async deleteServiceProduct(serviceId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, serviceId },
    });
    if (!product) throw new NotFoundException('Product not found');
    return this.prisma.product.delete({ where: { id: productId } });
  }

  async getServicePrices(serviceId: string) {
    return this.prisma.price.findMany({
      where: { product: { serviceId } },
      include: { product: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createServicePrice(
    serviceId: string,
    data: {
      code: string;
      productId: string;
      amount: number;
      currency: string;
      interval?: string;
      trialDays?: number;
      graceDays?: number;
      metadata?: any;
    },
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: data.productId, serviceId },
    });
    if (!product) {
      throw new BadRequestException('Product not found or does not belong to this service');
    }
    refuse(priceRefusal(data));
    return this.prisma.price.create({
      data: {
        code: data.code,
        productId: data.productId,
        amount: data.amount,
        currency: data.currency,
        interval: data.interval,
        trialDays: data.trialDays,
        graceDays: data.graceDays,
        metadata: data.metadata,
        isActive: true,
      },
    });
  }

  async updateServicePrice(
    serviceId: string,
    priceId: string,
    data: { amount?: number; isActive?: boolean; metadata?: any },
  ) {
    const price = await this.prisma.price.findFirst({
      where: { id: priceId, product: { serviceId } },
    });
    if (!price) throw new NotFoundException('Price not found');
    refuse(priceRefusal({ metadata: data.metadata }));
    return this.prisma.price.update({ where: { id: priceId }, data });
  }

  async deleteServicePrice(serviceId: string, priceId: string) {
    const price = await this.prisma.price.findFirst({
      where: { id: priceId, product: { serviceId } },
    });
    if (!price) throw new NotFoundException('Price not found');
    return this.prisma.price.delete({ where: { id: priceId } });
  }
}
