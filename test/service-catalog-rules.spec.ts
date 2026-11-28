import { BadRequestException } from '@nestjs/common';
import { CatalogService } from '../src/catalog/catalog.service';
import { priceRefusal, productRefusal } from '../src/catalog/service-catalog-rules';

/**
 * What a service may write into its own catalogue (/v1/service/catalog): the
 * family's rules, held by billing now that products sell from their own admin
 * (inite.education's sales screen, 28.11.2026).
 */
describe('service catalogue rules', () => {
  it('lets a service grant only keys in its own namespace', () => {
    expect(
      productRefusal('education', {
        type: 'one_time',
        metadata: { entitlements: ['education:programme:ai-at-work'] },
      }),
    ).toBeNull();
    expect(
      productRefusal('education', {
        type: 'one_time',
        metadata: {
          entitlementTemplate: 'education:programme:{ref}',
          itemParams: { ref: '^[a-z-]+$' },
        },
      }),
    ).toBeNull();
    expect(
      productRefusal('education', {
        type: 'one_time',
        metadata: { entitlements: ['rent:plan:pro'] },
      }),
    ).toMatch(/education:/);
    expect(
      productRefusal('education', { type: 'one_time', metadata: { entitlementKey: 'course:x' } }),
    ).toMatch(/course:x/);
    expect(
      productRefusal('education', {
        type: 'one_time',
        metadata: { entitlementTemplate: 'educationx:{ref}' },
      }),
    ).toMatch(/educationx/);
  });

  it('keeps a key the product already grants, and refuses a new foreign one on update', () => {
    const before = { entitlementKey: 'course:ai-at-work' };
    expect(
      productRefusal(
        'education',
        { metadata: { entitlementKey: 'course:ai-at-work', unlisted: true } },
        before,
      ),
    ).toBeNull();
    expect(
      productRefusal('education', { metadata: { entitlementKey: 'course:other' } }, before),
    ).toMatch(/course:other/);
  });

  it('never prices a seat', () => {
    for (const field of ['perSeat', 'pricePerSeat', 'seats', 'seatPrice', 'quantity']) {
      expect(productRefusal('education', { type: 'one_time', metadata: { [field]: 1 } })).toMatch(
        /seat/,
      );
      expect(priceRefusal({ currency: 'USD', metadata: { [field]: 1 } })).toMatch(/seat/);
    }
    expect(
      productRefusal('education', { type: 'subscription', metadata: { limits: { users: 20 } } }),
    ).toBeNull();
  });

  it('prices only in the family currencies', () => {
    expect(priceRefusal({ currency: 'BRL' })).toBeNull();
    expect(priceRefusal({ currency: 'GBP' })).toMatch(/GBP/);
    expect(priceRefusal({ currency: 'usd' })).toMatch(/usd/);
  });

  it('creates subscription and one_time products only', () => {
    expect(productRefusal('education', { type: 'open', metadata: {} })).toMatch(/open/);
    expect(productRefusal('education', { type: 'usage', metadata: {} })).toMatch(/usage/);
  });
});

describe('CatalogService on the service path', () => {
  const make = (product: unknown = null) => {
    const prisma = {
      service: { findUnique: jest.fn().mockResolvedValue({ code: 'education' }) },
      product: {
        findFirst: jest.fn().mockResolvedValue(product),
        create: jest.fn().mockImplementation(({ data }) => data),
        update: jest.fn().mockImplementation(({ data }) => data),
      },
      price: {
        create: jest.fn().mockImplementation(({ data }) => data),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
    };
    return { prisma, service: new CatalogService(prisma as any) };
  };

  it('refuses a foreign entitlement before writing anything', async () => {
    const { prisma, service } = make();
    await expect(
      service.createServiceProduct('s1', {
        code: 'education-x',
        name: 'x',
        type: 'one_time' as any,
        metadata: { entitlements: ['rent:plan:pro'] },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.product.create).not.toHaveBeenCalled();
  });

  it('writes a product within the rules', async () => {
    const { prisma, service } = make();
    await service.createServiceProduct('s1', {
      code: 'education-programme-ai-at-work',
      name: 'AI at work',
      type: 'one_time' as any,
      metadata: { entitlements: ['education:programme:ai-at-work'] },
    });
    expect(prisma.product.create).toHaveBeenCalled();
  });

  it('unlists an old product that keeps its old key', async () => {
    const { prisma, service } = make({
      id: 'p1',
      serviceId: 's1',
      metadata: { entitlementKey: 'course:ai-at-work' },
    });
    await service.updateServiceProduct('s1', 'p1', {
      isActive: false,
      metadata: { entitlementKey: 'course:ai-at-work', unlisted: true },
    });
    expect(prisma.product.update).toHaveBeenCalled();
  });

  it('refuses a price in a currency the family does not sell in', async () => {
    const { prisma, service } = make({ id: 'p1', serviceId: 's1' });
    await expect(
      service.createServicePrice('s1', {
        code: 'x-gbp',
        productId: 'p1',
        amount: 5,
        currency: 'GBP',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.price.create).not.toHaveBeenCalled();
  });
});
