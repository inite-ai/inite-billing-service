import { BadRequestException } from '@nestjs/common';
import { CatalogService } from '../src/catalog/catalog.service';
import { heldPrefixes, priceRefusal, productRefusal } from '../src/catalog/service-catalog-rules';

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

/**
 * Every caller of /v1/service/catalog in inite-ai on 30.11.2026 (gh search
 * code "v1/service/catalog"), with the shapes it writes. These must keep
 * passing: a rule that refuses one of them breaks a live product.
 */
describe('the live callers of the service catalogue', () => {
  const ok = (code: string, metadata: unknown, held: unknown[] = [], type = 'one_time') =>
    productRefusal(code, { type, metadata }, undefined, heldPrefixes(held));

  it('mikefluff-landing: chapters and donations per item, in USD, BRL, RUB and ARS', () => {
    expect(
      ok('mikefluff', {
        entitlementTemplate: 'mikefluff:chapter:{book}:{chapter}',
        itemParams: { book: '^[a-z0-9-]+$', chapter: '^[A-Za-z0-9_-]+$' },
      }),
    ).toBeNull();
    expect(
      ok('mikefluff', {
        entitlementTemplate: 'mikefluff:supporter:{book}',
        itemParams: { book: '^[a-z0-9-]+$' },
      }),
    ).toBeNull();
    for (const currency of ['USD', 'BRL', 'RUB', 'ARS'])
      expect(priceRefusal({ currency, metadata: {} })).toBeNull();
  });

  it('neuralcosmology: a book per product (entitlementKey), prices in USD, RUB, BRL, ARS', () => {
    expect(
      ok('neuralcosmology', { entitlementKey: 'neuralcosmology:book:bugs-academy' }),
    ).toBeNull();
    for (const currency of ['USD', 'RUB', 'BRL', 'ARS'])
      expect(priceRefusal({ currency, metadata: {} })).toBeNull();
  });

  it("inite-brain-service: a domain pack once its key is in brain's namespace, or under the prefix brain already grants", () => {
    expect(ok('brain', { entitlements: ['brain:domain_pack:p1'] })).toBeNull();
    expect(
      ok('brain', { entitlements: ['domain_pack:p2'] }, [{ entitlements: ['domain_pack:p1'] }]),
    ).toBeNull();
    // Its very first pack under the old bare key is what moves to `brain:` (inite-brain-service PR).
    expect(ok('brain', { entitlements: ['domain_pack:p1'] })).toMatch(/domain_pack:p1/);
  });

  it('education: programmes and centre licences in its own namespace; old course keys kept when unlisted', () => {
    expect(ok('education', { entitlements: ['education:programme:ai-at-work'] })).toBeNull();
    expect(
      ok(
        'education',
        { entitlements: ['education:centre-programme:ai-at-work'] },
        [],
        'subscription',
      ),
    ).toBeNull();
    expect(
      productRefusal(
        'education',
        { metadata: { entitlementKey: 'course:ai-at-work', unlisted: true } },
        { entitlementKey: 'course:ai-at-work' },
      ),
    ).toBeNull();
  });
});

describe('CatalogService on the service path', () => {
  const make = (product: unknown = null) => {
    const prisma = {
      service: { findUnique: jest.fn().mockResolvedValue({ code: 'education' }) },
      product: {
        findMany: jest.fn().mockResolvedValue([]),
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
