/** The kept-answers table, in memory: what the gateway reads and writes of it. */
export function keptAnswerRows() {
  const rows: any[] = [];
  const same = (row: any, where: any) => {
    const k = where.mcpServerId_userId_idempotencyKey;
    return (
      row.mcpServerId === k.mcpServerId &&
      row.userId === k.userId &&
      row.idempotencyKey === k.idempotencyKey
    );
  };
  return {
    rows,
    findUnique: jest.fn(async ({ where }: any) => rows.find((r) => same(r, where)) ?? null),
    upsert: jest.fn(async ({ where, create }: any) => {
      const found = rows.find((r) => same(r, where));
      if (found) return found;
      rows.push({ ...create });
      return create;
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].expiresAt < where.expiresAt.lt) rows.splice(i, 1);
      }
      return { count: before - rows.length };
    }),
  };
}
