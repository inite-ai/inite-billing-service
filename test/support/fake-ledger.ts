/**
 * The credit ledger in memory, with transactions that really roll back: what a
 * callback wrote is kept if it returns and gone if it throws. Enough of the
 * Prisma surface for CreditsService.consume and CreditsService.together.
 */
export interface FakeBalance {
  id: string;
  userId: string;
  serviceId: string | null;
  balance: number;
  periodBalance: number;
  totalUsed: number;
  totalGranted: number;
}

export function fakeLedger(
  start: Array<Partial<FakeBalance> & { userId: string; balance: number }>,
) {
  const state = {
    balances: start.map((b, i) => ({
      id: `bal-${i + 1}`,
      serviceId: null,
      periodBalance: 0,
      totalUsed: 0,
      totalGranted: b.balance,
      ...b,
    })) as FakeBalance[],
    usages: [] as any[],
  };
  const transactions: string[] = [];
  const locks: string[] = [];
  const same = (b: FakeBalance, userId: string, serviceId: string | null | undefined) =>
    b.userId === userId && b.serviceId === (serviceId ?? null);
  const tx = {
    // Both lock queries name the user first and the service second.
    $queryRaw: async (q: { values: unknown[] }) => {
      const [userId, serviceId] = q.values as [string, string | null];
      locks.push(userId);
      return state.balances
        .filter((b) => same(b, userId, serviceId))
        .map((b) => ({
          id: b.id,
          balance: b.balance,
          period_balance: b.periodBalance,
          total_used: b.totalUsed,
          total_granted: b.totalGranted,
        }));
    },
    creditBalance: {
      findFirst: async ({ where }: any) =>
        state.balances.find((b) => same(b, where.userId, where.serviceId)) ?? null,
      update: async ({ where, data }: any) => {
        const b = state.balances.find((x) => x.id === where.id)!;
        b.balance -= data.balance?.decrement ?? 0;
        b.totalUsed += data.totalUsed?.increment ?? 0;
        b.periodBalance -= data.periodBalance?.decrement ?? 0;
        return b;
      },
    },
    creditUsage: {
      findFirst: async ({ where }: any) =>
        state.usages.find(
          (u) =>
            u.userId === where.userId &&
            u.idempotencyKey === where.idempotencyKey &&
            (!where.type?.not || u.type !== where.type.not),
        ) ?? null,
      create: async ({ data }: any) => {
        state.usages.push({ ...data, createdAt: new Date('2026-12-06T12:00:00Z') });
      },
    },
  };
  const prisma = {
    $transaction: async (work: (t: typeof tx) => Promise<unknown>) => {
      const before = structuredClone(state);
      try {
        const out = await work(tx);
        transactions.push('commit');
        return out;
      } catch (e) {
        state.balances = before.balances;
        state.usages = before.usages;
        transactions.push('rollback');
        throw e;
      }
    },
  };
  return {
    prisma,
    transactions,
    locks,
    balanceOf: (userId: string) => state.balances.find((b) => b.userId === userId)?.balance,
    usages: () => state.usages,
    /** Somebody else moves a balance between two steps. */
    move: (userId: string, by: number) => {
      const b = state.balances.find((x) => x.userId === userId)!;
      b.balance += by;
      if (by > 0) b.totalGranted += by;
      else b.totalUsed -= by;
    },
  };
}
