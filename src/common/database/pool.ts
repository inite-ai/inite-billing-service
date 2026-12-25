/**
 * The connection pool of the application's one database client.
 *
 * Prisma sizes a pool by the machine (2 x cores + 1) unless the URL says
 * otherwise, and every module used to provide its own client: 33 pools, so 33
 * connections at rest and up to 33 x (2 x cores + 1) under load (1089 on
 * sixteen cores) against a server that admits 100. With one client the size
 * is a number chosen for the database, not derived from the host:
 *
 *  - 20 connections: two instances of the application run side by side during
 *    a deploy (40), which leaves more than half of a default Postgres
 *    (`max_connections = 100`) to migrations, the operator and a third
 *    instance. A request holds a connection for one query, or for the length
 *    of its transaction.
 *  - 10 seconds waiting for a free connection, which is Prisma's own default,
 *    written down so that it is read here and not in the engine's source.
 *
 * A `DATABASE_URL` that sets `connection_limit` or `pool_timeout` keeps its
 * own value: the test runs do (test/global-setup.ts), and so can an operator
 * whose server is sized differently.
 */
export const DATABASE_POOL = {
  connectionLimit: 20,
  poolTimeoutSeconds: 10,
} as const;

/** `raw` with the pool parameters it does not already carry. */
export function pooledDatabaseUrl(raw: string): string {
  const url = new URL(raw);
  if (!url.searchParams.has('connection_limit')) {
    url.searchParams.set('connection_limit', String(DATABASE_POOL.connectionLimit));
  }
  if (!url.searchParams.has('pool_timeout')) {
    url.searchParams.set('pool_timeout', String(DATABASE_POOL.poolTimeoutSeconds));
  }
  return url.toString();
}
