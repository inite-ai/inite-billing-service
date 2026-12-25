/**
 * A class is provided by one module.
 *
 * Nest builds a provider once per module that lists it. `JwtAuthGuard` was
 * listed by five modules, `ServiceAuthGuard` and `JwtOrServiceGuard` by three,
 * `ServiceTokenGuard`, `ReferralLevelsService` and `PayabilityService` by two:
 * that many instances of each, where one is exported by the module that owns
 * it and imported by the rest. These tests need no database.
 */
import { MODULE_METADATA } from '@nestjs/common/constants';
import { AffiliatesModule } from '../src/affiliates/affiliates.module';
import { ReferralLevelsService } from '../src/affiliates/referral-levels.service';
import { AppModule } from '../src/app.module';
import { AuthModule } from '../src/auth/auth.module';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { ServiceAuthGuard } from '../src/auth/guards/service-auth.guard';
import { CatalogModule } from '../src/catalog/catalog.module';
import { PayabilityService } from '../src/checkout/payability.service';
import { ServiceTokenGuard } from '../src/service-api/service-token.guard';
import { ServiceTokenModule } from '../src/service-api/service-token.module';
import { ModuleClass, modulesFrom, providersOf } from './helpers/module-graph';
import { TestAppModule } from './test-app.module';

/** Every class listed as a provider, with the modules that list it. */
function listedTwice(root: ModuleClass): string[] {
  const by = new Map<unknown, string[]>();
  for (const [module, providers] of modulesFrom(root)) {
    for (const provider of providers) {
      const token =
        typeof provider === 'function'
          ? provider
          : typeof (provider as any)?.provide === 'function'
            ? (provider as any).provide
            : undefined;
      if (token) by.set(token, [...(by.get(token) ?? []), module.name]);
    }
  }
  return [...by]
    .filter(([, modules]) => modules.length > 1)
    .map(([token, modules]) => `${(token as ModuleClass).name}: ${modules.join(', ')}`);
}

describe.each([
  ['the application', AppModule, []],
  // The test application puts its mock in place of the ONE adapter, on purpose.
  ['the test application', TestAppModule, ['OneAdapter: TestAppModule, AdaptersModule']],
])('providers of %s', (_name, root, replaced) => {
  it('no class is listed as a provider by two modules', () => {
    expect(modulesFrom(root as ModuleClass).size).toBeGreaterThan(40);
    expect(listedTwice(root as ModuleClass)).toEqual(replaced);
  });

  it.each([
    [JwtAuthGuard, AuthModule],
    [ServiceAuthGuard, AuthModule],
    [JwtOrServiceGuard, AuthModule],
    [ServiceTokenGuard, ServiceTokenModule],
    [ReferralLevelsService, AffiliatesModule],
    [PayabilityService, CatalogModule],
  ])('%p is provided by %p only', (provider, owner) => {
    expect(providersOf(root as ModuleClass, provider)).toEqual([owner.name]);
  });
});

describe('the check itself', () => {
  it('names a class that two modules list, by class or by token', () => {
    class Shared {}
    class One {}
    Reflect.defineMetadata(MODULE_METADATA.PROVIDERS, [Shared], One);
    class Two {}
    Reflect.defineMetadata(MODULE_METADATA.PROVIDERS, [{ provide: Shared, useValue: {} }], Two);
    class Root {}
    Reflect.defineMetadata(MODULE_METADATA.IMPORTS, [One, { forwardRef: () => Two }], Root);
    expect(listedTwice(Root)).toEqual(['Shared: One, Two']);
  });
});
