/**
 * Reading the module graph from its metadata, without building the
 * application: what the single-client and single-provider guard tests walk.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MODULE_METADATA } from '@nestjs/common/constants';

export type ModuleClass = new (...args: never[]) => unknown;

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
export function modulesFrom(root: ModuleClass): Map<ModuleClass, unknown[]> {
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

export function providersOf(root: ModuleClass, token: unknown): string[] {
  return [...modulesFrom(root)]
    .filter(([, providers]) => providers.some((provider) => provides(provider, token)))
    .map(([module]) => module.name);
}

export function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}
