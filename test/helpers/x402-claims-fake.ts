/**
 * The two calls `Settlements` makes to take the relayer's turn, over an array
 * of claim rows: for the suites that fake `x402Payment` in memory. They read
 * the filters that code uses and no others.
 */
export function turnCalls(rows: any[]) {
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([field, want]: [string, any]) => {
      const value = row[field];
      if (want === null || typeof want !== 'object' || want instanceof Date) return value === want;
      if ('not' in want) return value !== want.not;
      if ('in' in want) return want.in.includes(value);
      if ('lt' in want) return value !== undefined && value < want.lt;
      if ('gte' in want) return value === undefined || value >= want.gte;
      throw new Error(`x402 claims fake: no filter ${JSON.stringify(want)} on ${field}`);
    });
  return {
    findFirst: async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null,
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((row) => matches(row, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    },
  };
}
