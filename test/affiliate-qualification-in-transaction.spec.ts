/**
 * Qualification for a commission level is checked inside the fulfilment
 * transaction, on that transaction's own connection.
 *
 * It used to read on the root client. The transaction held one connection and
 * waited for counts that asked the pool for a second: with every connection
 * of the pool held by a fulfilment at that step, none could go on until the
 * pool gave up. The reason for the root client was to count committed history
 * only, and that is kept: what the transaction itself has written is left out
 * by name. Against the real database.
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AffiliatesService } from '../src/affiliates/affiliates.service';

const URL_BASE =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

/** A client whose pool is one connection and gives up after two seconds. */
function singleConnectionClient(): any {
  const url = new URL(URL_BASE);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('pool_timeout', '2');
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}

jest.setTimeout(60_000);

describe('qualification inside the fulfilment transaction', () => {
  const prisma = singleConnectionClient();
  const affiliates = new AffiliatesService(prisma, { get: () => undefined } as any, {} as any);
  const run = randomUUID().slice(0, 8);
  let serviceId: string;
  let priceId: string;

  beforeAll(async () => {
    const service = await prisma.service.create({
      data: { code: `aq-${run}`, name: 'Qualification', apiKey: `k-${randomUUID()}` },
    });
    serviceId = service.id;
    const product = await prisma.product.create({
      data: { code: `aq-${run}`, name: 'P', type: 'one_time', moduleScope: 'test', serviceId },
    });
    const price = await prisma.price.create({
      data: { code: `aq-${run}`, productId: product.id, amount: 100, currency: 'USD' },
    });
    priceId = price.id;
  });

  afterAll(async () => {
    await prisma.affiliateCommission.deleteMany({ where: { affiliate: { serviceId } } });
    await prisma.referral.deleteMany({ where: { serviceId } });
    await prisma.affiliate.updateMany({ where: { serviceId }, data: { parentAffiliateId: null } });
    await prisma.affiliate.deleteMany({ where: { serviceId } });
    await prisma.referralLevel.deleteMany({ where: { serviceId } });
    await prisma.subscription.deleteMany({ where: { priceId } });
    await prisma.order.deleteMany({ where: { priceId } });
    await prisma.price.deleteMany({ where: { id: priceId } });
    await prisma.product.deleteMany({ where: { serviceId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  const user = (name: string) => `${name}-${run}-${randomUUID().slice(0, 6)}`;

  async function levels(criteria: Record<string, unknown>, second?: Record<string, unknown>) {
    await prisma.referralLevel.deleteMany({ where: { serviceId } });
    await prisma.referralLevel.create({
      data: {
        serviceId,
        level: 1,
        commissionRate: 0.1,
        name: 'L1',
        qualificationCriteria: criteria,
      },
    });
    if (second) {
      await prisma.referralLevel.create({
        data: {
          serviceId,
          level: 2,
          commissionRate: 0.05,
          name: 'L2',
          qualificationCriteria: second,
        },
      });
    }
  }

  const affiliate = (userId: string, parentAffiliateId?: string) =>
    prisma.affiliate.create({
      data: {
        userId,
        serviceId,
        referralCode: `c-${randomUUID().slice(0, 12)}`,
        parentAffiliateId,
      },
    });

  const refer = (affiliateId: string, referredUserId: string, over: any = {}) =>
    prisma.referral.create({
      data: {
        affiliateId,
        referredUserId,
        serviceId,
        referralCode: `r-${randomUUID().slice(0, 12)}`,
        ...over,
      },
    });

  const paidOrder = (db: any, userId: string) =>
    db.order.create({
      data: { userId, priceId, amount: 100, currency: 'USD', mode: 'PAYMENT', status: 'paid' },
    });

  /**
   * A fulfilment as the orchestrator runs it: the order becomes paid and the
   * commissions are worked out in one transaction. Returns who earned what.
   */
  async function fulfil(buyer: string, alsoInTransaction?: (tx: any) => Promise<unknown>) {
    const orderId = await prisma.$transaction(async (tx: any) => {
      const order = await paidOrder(tx, buyer);
      if (alsoInTransaction) await alsoInTransaction(tx);
      await affiliates.processMultiLevelCommissions(order.id, buyer, 100, 'USD', serviceId, tx);
      return order.id;
    });
    const earned = await prisma.affiliateCommission.findMany({
      where: { orderId },
      orderBy: { level: 'asc' },
    });
    return earned.map((c: any) => [c.affiliateId, c.level, Number(c.amount)]);
  }

  it('finishes with a pool of one connection: it asks for no second one', async () => {
    await levels({
      minDirectReferrals: 1,
      minActiveReferrals: 1,
      minPersonalOrders: 1,
      personalPurchaseRequired: true,
      minDownlineOrders: 1,
    });
    const referrer = await affiliate(user('ref'));
    const earlier = user('earlier');
    await refer(referrer.id, earlier, { firstOrderPaid: true });
    await paidOrder(prisma, earlier);
    await paidOrder(prisma, referrer.userId);
    const buyer = user('buyer');
    await refer(referrer.id, buyer);

    // On the root client every one of these counts waited for the connection
    // the transaction itself was holding, and failed after `pool_timeout`.
    expect(await fulfil(buyer)).toEqual([[referrer.id, 1, 10]]);
  });

  it('does not count the referral whose first order this is', async () => {
    await levels({ minActiveReferrals: 1 });
    const referrer = await affiliate(user('ref'));
    const buyer = user('buyer');
    await refer(referrer.id, buyer);

    // The only referral that has paid is the one paying now.
    expect(await fulfil(buyer)).toEqual([]);

    const second = user('buyer2');
    await refer(referrer.id, second);
    // The first one is committed history by now.
    expect(await fulfil(second)).toEqual([[referrer.id, 1, 10]]);
  });

  it('does not count the order being paid as an order of the downline', async () => {
    await levels({ minDownlineOrders: 1 });
    const referrer = await affiliate(user('ref'));
    const buyer = user('buyer');
    await refer(referrer.id, buyer);

    expect(await fulfil(buyer)).toEqual([]);

    const second = user('buyer2');
    await refer(referrer.id, second);
    expect(await fulfil(second)).toEqual([[referrer.id, 1, 10]]);
  });

  it('does not count the buyer’s own purchase when the chain comes back to the buyer', async () => {
    // The buyer is an affiliate, and the parent of the one who referred them.
    await levels({}, { minPersonalOrders: 1 });
    const buyer = user('buyer');
    const top = await affiliate(buyer);
    const referrer = await affiliate(user('ref'), top.id);
    await refer(referrer.id, buyer);

    // Level 2 is the buyer, whose only paid order is this one.
    expect(await fulfil(buyer)).toEqual([[referrer.id, 1, 10]]);
  });

  it('does not count a subscription the transaction itself started for that buyer', async () => {
    await levels({}, { personalPurchaseRequired: true });
    const buyer = user('buyer');
    const top = await affiliate(buyer);
    const referrer = await affiliate(user('ref'), top.id);
    await refer(referrer.id, buyer);
    const pool = new PrismaClient({ datasources: { db: { url: URL_BASE } } }) as any;
    const roomy = new AffiliatesService(pool, { get: () => undefined } as any, {} as any);

    try {
      // This one read stays on the root client, so it needs a second connection.
      const orderId = await pool.$transaction(async (tx: any) => {
        const order = await paidOrder(tx, buyer);
        await tx.subscription.create({
          data: {
            userId: buyer,
            priceId,
            status: 'active',
            rail: 'LAVA',
            currentPeriodStart: new Date(),
            currentPeriodEnd: new Date(Date.now() + 86_400_000),
          },
        });
        await roomy.processMultiLevelCommissions(order.id, buyer, 100, 'USD', serviceId, tx);
        return order.id;
      });
      const earned = await pool.affiliateCommission.findMany({ where: { orderId } });
      expect(earned.map((c: any) => [c.affiliateId, c.level])).toEqual([[referrer.id, 1]]);
    } finally {
      await pool.$disconnect();
    }
  });

  it('counts a subscription of an affiliate who is not the buyer, on the transaction', async () => {
    await levels({ personalPurchaseRequired: true });
    const referrer = await affiliate(user('ref'));
    await prisma.subscription.create({
      data: {
        userId: referrer.userId,
        priceId,
        status: 'active',
        rail: 'LAVA',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
      },
    });
    const buyer = user('buyer');
    await refer(referrer.id, buyer);

    expect(await fulfil(buyer)).toEqual([[referrer.id, 1, 10]]);
  });
});
