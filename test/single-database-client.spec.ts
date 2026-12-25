/**
 * One database client for the whole application.
 *
 * `PrismaService` is a `PrismaClient`, and every instance of it is a
 * connection pool. Nest builds a provider once per module that lists it, and
 * 33 modules listed it: 33 pools, 33 connections at rest, and up to
 * 33 x (2 x cores + 1) under load against a Postgres that admits 100. It is
 * provided by `DatabaseModule` (global) and by nothing else, and these tests
 * are what keeps it so. They need no database.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../src/app.module';
import { DatabaseModule } from '../src/common/database/database.module';
import { DATABASE_POOL, pooledDatabaseUrl } from '../src/common/database/pool';
import { PrismaService } from '../src/common/services/prisma.service';
import { TestAppModule } from './test-app.module';

type ModuleClass = new (...args: never[]) => unknown;

/** A member of `imports`: a class, a `forwardRef`, a dynamic module, or a promise of one. */
function resolveImport(entry: any): { module: ModuleClass; providers: unknown[] } | undefined {
  if (!entry) return undefined;
  if (typeof entry.forwardRef === 'function') return resolveImport(entry.forwardRef());
  if (typeof entry === 'function') return { module: entry, providers: [] };
  if (typeof entry.module === 'function') {
    return { module: entry.module, providers: entry.providers ?? [] };
  }
  return undefined;
}

const provides = (provider: any, token: unknown) =>
  provider === token || (provider && typeof provider === 'object' && provider.provide === token);

/** Every module reachable from `root`, with the providers it declares. */
function modulesFrom(root: ModuleClass): Map<ModuleClass, unknown[]> {
  const seen = new Map<ModuleClass, unknown[]>();
  const visit = (module: ModuleClass, dynamicProviders: unknown[]) => {
    const known = seen.get(module);
    if (known) {
      known.push(...dynamicProviders);
      return;
    }
    seen.set(module, [
      ...(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, module) ?? []),
      ...dynamicProviders,
    ]);
    for (const entry of Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? []) {
      const resolved = resolveImport(entry);
      if (resolved) visit(resolved.module, resolved.providers);
    }
  };
  visit(root, []);
  return seen;
}

function providersOf(root: ModuleClass, token: unknown): string[] {
  return [...modulesFrom(root)]
    .filter(([, providers]) => providers.some((provider) => provides(provider, token)))
    .map(([module]) => module.name);
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

describe('one database client', () => {
  it('the walk over the module graph sees the modules of the application', () => {
    // A walk that silently stopped at the root would pass the tests below.
    expect(modulesFrom(AppModule).size).toBeGreaterThan(40);
  });

  it('only DatabaseModule provides PrismaService in the application', () => {
    expect(providersOf(AppModule, PrismaService)).toEqual([DatabaseModule.name]);
  });

  it('only DatabaseModule provides PrismaService in the test application', () => {
    expect(providersOf(TestAppModule, PrismaService)).toEqual([DatabaseModule.name]);
  });

  it('a module that lists PrismaService again is reported by name', () => {
    class Stray {}
    Reflect.defineMetadata(MODULE_METADATA.PROVIDERS, [PrismaService], Stray);
    class StrayByToken {}
    Reflect.defineMetadata(
      MODULE_METADATA.PROVIDERS,
      [{ provide: PrismaService, useValue: {} }],
      StrayByToken,
    );
    class Root {}
    Reflect.defineMetadata(
      MODULE_METADATA.IMPORTS,
      [DatabaseModule, Stray, { forwardRef: () => StrayByToken }],
      Root,
    );
    expect(providersOf(Root, PrismaService)).toEqual(['DatabaseModule', 'Stray', 'StrayByToken']);
  });

  it('no source file builds a database client of its own', () => {
    // A module the root does not import yet, a factory, a `new PrismaClient()`
    // in a service: none of them is in the graph above.
    const src = join(__dirname, '..', 'src');
    const allowed = new Set([
      'common/database/database.module.ts',
      'common/services/prisma.service.ts',
    ]);
    const offenders: string[] = [];
    for (const file of sourceFiles(src)) {
      const name = relative(src, file).split('\\').join('/');
      if (allowed.has(name)) continue;
      const text = readFileSync(file, 'utf8');
      const isModule = /@Module\s*\(/.test(text);
      if (isModule && /\bPrismaService\b/.test(text)) {
        offenders.push(`${name}: a module names PrismaService`);
      }
      if (/new\s+Prisma(Client|Service)\s*\(|extends\s+Prisma(Client|Service)\b/.test(text)) {
        offenders.push(`${name}: builds a database client`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the pool of that client', () => {
  const base = 'postgresql://user:pass@db:5432/inite_billing?schema=billing';

  it('is sized and timed here, not by the number of cores', () => {
    const url = new URL(pooledDatabaseUrl(base));
    expect(url.searchParams.get('connection_limit')).toBe(String(DATABASE_POOL.connectionLimit));
    expect(url.searchParams.get('pool_timeout')).toBe(String(DATABASE_POOL.poolTimeoutSeconds));
    expect(url.searchParams.get('schema')).toBe('billing');
    expect(url.host).toBe('db:5432');
    expect(url.pathname).toBe('/inite_billing');
  });

  it('a URL that sets its own limit keeps it, as the test runs do', () => {
    const url = new URL(pooledDatabaseUrl(`${base}&connection_limit=5&pool_timeout=3`));
    expect(url.searchParams.get('connection_limit')).toBe('5');
    expect(url.searchParams.get('pool_timeout')).toBe('3');
  });

  it('leaves two instances side by side well inside a default Postgres', () => {
    expect(DATABASE_POOL.connectionLimit * 2).toBeLessThanOrEqual(50);
  });
});
