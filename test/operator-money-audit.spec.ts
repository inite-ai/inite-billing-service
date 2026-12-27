import { CreditsService } from '../src/credits/credits.service';
import { AdminAffiliatesService } from '../src/admin/services/admin-affiliates.service';
import { AdminCreditsService } from '../src/admin/services/admin-credits.service';
import { AdminOrdersService } from '../src/admin/services/admin-orders.service';
import { ActionRegistryService } from '../src/assistant/actions/action-registry';
import { SECURITY_EVENTS } from '../src/security-events/catalogue';

/**
 * An operator's money action and the record of it are one transaction.
 *
 * Refund, credit adjustment, payout marked paid, payout marked failed: each
 * writes its security event through the client of the transaction that makes
 * the change, so the row exists exactly when the change does, and a row that
 * cannot be written fails the change.
 */
const EVENTS = [
  'order.refunded_by_operator',
  'credits.adjusted_by_operator',
  'payout.processed_by_operator',
  'payout.failed_by_operator',
] as const;

/** A Prisma stand-in whose `$transaction` hands out one marked client. */
function db(tables: Record<string, Record<string, jest.Mock>>) {
  const tx = { ...tables, isTransaction: true };
  const prisma: any = { ...tables, $transaction: jest.fn(async (run: any) => run(tx)) };
  return { prisma, tx };
}

const recorder = (fails = false) => ({
  recordChange: jest.fn(async () => {
    if (fails) throw new Error('row not written');
  }),
});

describe('an operator’s money action is recorded in the transaction that makes it', () => {
  it('names the four events as transactional changes', () => {
    for (const event of EVENTS) {
      expect(SECURITY_EVENTS[event]).toEqual({
        class: 'change',
        outcome: 'success',
        transactional: true,
      });
    }
  });

  describe('a payout marked paid', () => {
    const build = (fails = false) => {
      const { prisma, tx } = db({
        affiliatePayout: {
          findUnique: jest.fn(async () => ({ id: 'p1', status: 'pending' })),
          update: jest.fn(async () => ({ id: 'p1', status: 'paid' })),
        },
      });
      const events = recorder(fails);
      return { service: new AdminAffiliatesService(prisma, events as any), events, prisma, tx };
    };

    it('writes the event through the transaction of the update', async () => {
      const { service, events, prisma, tx } = build();
      await expect(service.processPayout('p1')).resolves.toMatchObject({ status: 'paid' });
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(events.recordChange).toHaveBeenCalledWith(
        { event: 'payout.processed_by_operator', targetId: 'p1' },
        tx,
      );
    });

    it('fails when the event cannot be written', async () => {
      const { service } = build(true);
      await expect(service.processPayout('p1')).rejects.toThrow('row not written');
    });

    it('records nothing for a payout that is not pending', async () => {
      const { service, events, prisma } = build();
      prisma.affiliatePayout.findUnique.mockResolvedValue({ id: 'p1', status: 'paid' });
      await expect(service.processPayout('p1')).rejects.toThrow(/not in pending/);
      expect(events.recordChange).not.toHaveBeenCalled();
    });
  });

  describe('a payout marked failed', () => {
    const build = (status: string, fails = false) => {
      const { prisma, tx } = db({
        affiliatePayout: {
          findUnique: jest.fn(async () => ({
            id: 'p1',
            status,
            affiliateId: 'a1',
            totalAmount: 5,
          })),
          update: jest.fn(async () => ({ id: 'p1', status: 'failed' })),
        },
        affiliateCommission: { updateMany: jest.fn(async () => ({ count: 1 })) },
        affiliate: { update: jest.fn(async () => ({})) },
      });
      const events = recorder(fails);
      return { service: new AdminAffiliatesService(prisma, events as any), events, tx };
    };

    it('writes the event through the transaction of the reversal, without the reason', async () => {
      const { service, events, tx } = build('pending');
      await service.failPayout('p1', 'bank refused, see ticket 12');
      expect(events.recordChange).toHaveBeenCalledWith(
        { event: 'payout.failed_by_operator', targetId: 'p1' },
        tx,
      );
    });

    it('fails when the event cannot be written', async () => {
      const { service } = build('pending', true);
      await expect(service.failPayout('p1')).rejects.toThrow('row not written');
    });

    it('records nothing when nothing changes: already failed, or already paid', async () => {
      const failed = build('failed');
      await failed.service.failPayout('p1');
      expect(failed.events.recordChange).not.toHaveBeenCalled();
      const paid = build('paid');
      await expect(paid.service.failPayout('p1')).rejects.toThrow(/already been paid/);
      expect(paid.events.recordChange).not.toHaveBeenCalled();
    });
  });

  describe('a refund', () => {
    const order = (intents: object[]) => ({ id: 'o1', status: 'paid', paymentIntents: intents });

    it('hands the event to the transition, to be written in its transaction', async () => {
      const { prisma } = db({
        order: { findUnique: jest.fn(async () => order([{ id: 'pi1', status: 'paid' }])) },
      });
      const events = recorder();
      const orchestrator: any = {
        subscriptionPaidBy: jest.fn(async () => null),
        applyStateTransition: jest.fn(async () => undefined),
      };
      const service = new AdminOrdersService(prisma, orchestrator, events as any);
      jest.spyOn(service as any, 'issueProviderRefund').mockResolvedValue(undefined);
      await service.refundOrder('o1').catch(() => undefined);
      const [intent, status, data, within] = orchestrator.applyStateTransition.mock.calls[0];
      expect([intent, status, data]).toEqual(['pi1', 'refunded', undefined]);
      // Nothing is written until the transition runs it, with its own client.
      expect(events.recordChange).not.toHaveBeenCalled();
      const tx = { isTransaction: true };
      await within(tx);
      expect(events.recordChange).toHaveBeenCalledWith(
        {
          event: 'order.refunded_by_operator',
          targetId: 'o1',
          details: { paymentIntentId: 'pi1' },
        },
        tx,
      );
    });

    it('with no paid intent, marks the order and writes the event in one transaction', async () => {
      const { prisma, tx } = db({
        order: {
          findUnique: jest.fn(async () => order([])),
          update: jest.fn(async () => ({})),
        },
      });
      const events = recorder();
      const orchestrator: any = { subscriptionPaidBy: jest.fn(async () => null) };
      const service = new AdminOrdersService(prisma, orchestrator, events as any);
      jest.spyOn((service as any).logger, 'warn').mockImplementation();
      await service.refundOrder('o1').catch(() => undefined);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(events.recordChange).toHaveBeenCalledWith(
        { event: 'order.refunded_by_operator', targetId: 'o1' },
        tx,
      );
    });
  });

  describe('a credit adjustment', () => {
    it('passes the event into the ledger’s transaction, with the amount and not the wording', async () => {
      const adminAdjust = jest.fn(async (_data: any) => ({ balance: 7 }));
      const events = recorder();
      const service = new AdminCreditsService(
        { adminAdjust } as unknown as CreditsService,
        events as any,
      );
      await service.adjust({
        userId: 'did:key:zUser',
        serviceId: 'svc-1',
        amount: -3,
        description: 'goodwill, see ticket 12',
      });
      const data = adminAdjust.mock.calls[0][0];
      expect(data).toMatchObject({ userId: 'did:key:zUser', amount: -3 });
      expect(events.recordChange).not.toHaveBeenCalled();
      const tx = { isTransaction: true };
      await data.withinAdjustment(tx);
      expect(events.recordChange).toHaveBeenCalledWith(
        {
          event: 'credits.adjusted_by_operator',
          targetId: 'did:key:zUser',
          details: { amount: -3, serviceId: 'svc-1' },
        },
        tx,
      );
    });

    // The assistant's `adjust_credits`, once confirmed, called the ledger
    // itself: the balance moved and no record said which operator moved it.
    it('confirmed through the assistant, goes the same way and says so', async () => {
      const adminAdjust = jest.fn(async (_data: any) => ({ balance: 12 }));
      const events = recorder();
      const registry = new ActionRegistryService(
        {} as any,
        {} as any,
        {} as any,
        new AdminCreditsService({ adminAdjust } as unknown as CreditsService, events as any),
        {} as any,
      );
      const action = registry.get('adjust_credits')!;
      await expect(
        action.execute(
          { userId: 'did:key:zUser', serviceId: 'svc-1', amount: 5, description: 'goodwill' },
          { userId: 'did:key:zOperator', approverId: 'did:key:zOperator' },
        ),
      ).resolves.toEqual({ balance: 12 });

      expect(adminAdjust).toHaveBeenCalledTimes(1);
      const data = adminAdjust.mock.calls[0][0];
      expect(data).toMatchObject({
        userId: 'did:key:zUser',
        serviceId: 'svc-1',
        amount: 5,
        description: 'goodwill (via assistant, approved by did:key:zOperator)',
      });
      // The ledger is not handed a field it does not know.
      expect(data).not.toHaveProperty('via');
      const tx = { isTransaction: true };
      await data.withinAdjustment(tx);
      expect(events.recordChange).toHaveBeenCalledTimes(1);
      expect(events.recordChange).toHaveBeenCalledWith(
        {
          event: 'credits.adjusted_by_operator',
          targetId: 'did:key:zUser',
          details: { amount: 5, serviceId: 'svc-1', via: 'assistant' },
        },
        tx,
      );
    });

    it('confirmed through the assistant, fails when the event cannot be written', async () => {
      // A ledger stand-in that runs the hook as the real one does, in its transaction.
      const adminAdjust = jest.fn(async (data: any) => {
        await data.withinAdjustment({ isTransaction: true });
        return { balance: 12 };
      });
      const registry = new ActionRegistryService(
        {} as any,
        {} as any,
        {} as any,
        new AdminCreditsService(
          { adminAdjust } as unknown as CreditsService,
          recorder(true) as any,
        ),
        {} as any,
      );
      await expect(
        registry
          .get('adjust_credits')!
          .execute(
            { userId: 'did:key:zUser', amount: 5, description: 'goodwill' },
            { userId: 'did:key:zOperator' },
          ),
      ).rejects.toThrow('row not written');
    });
  });
});
