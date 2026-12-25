import { CreditBalance, Prisma } from '@prisma/client';

/**
 * Find or create a CreditBalance record for a user+service pair.
 * Accepts either PrismaService or a transaction client as the first argument.
 */
export async function findOrCreateBalance(
  db: any,
  userId: string,
  serviceId?: string,
): Promise<CreditBalance> {
  // A platform-wide balance has no service, and a compound unique lookup
  // cannot express that: Prisma rejects a null inside `userId_serviceId`
  // outright ("Argument `serviceId` must not be null"), so every credit
  // operation that named no service threw before it did anything. A filter
  // takes null and means IS NULL, which is what was wanted all along.
  const scope = { userId, serviceId: serviceId ?? null };

  const existing = await db.creditBalance.findFirst({ where: scope });
  if (existing) return existing;

  try {
    return await db.creditBalance.create({
      data: { ...scope, balance: 0, totalGranted: 0, totalUsed: 0 },
    });
  } catch (error: any) {
    // Two first-time grants for the same scope can race between the read and
    // the insert; the unique index decides, and the loser reads the winner's
    // row. Inside a transaction the conflict has already aborted it, so this
    // rethrows and the caller retries the whole thing.
    if (error?.code === 'P2002') {
      const raced = await db.creditBalance.findFirst({ where: scope });
      if (raced) return raced;
    }
    throw error;
  }
}

/**
 * The balance, locked and read behind the lock. Every write that depends on
 * what the buckets hold goes through here, so a renewal, a consume and a
 * refund of the same balance happen one after another.
 */
export async function lockBalance(
  db: any,
  userId: string,
  serviceId?: string,
): Promise<CreditBalance> {
  const balance = await findOrCreateBalance(db, userId, serviceId);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM billing.credit_balances WHERE id = ${balance.id}::uuid FOR UPDATE`,
  );
  return (await db.creditBalance.findUnique({ where: { id: balance.id } })) ?? balance;
}
