import 'reflect-metadata';
import { AppModule } from '../src/app.module';
import { AdminController } from '../src/admin/admin.controller';
import { AdminAffiliatesController } from '../src/admin/admin-affiliates.controller';
import { AdminCatalogController } from '../src/admin/admin-catalog.controller';
import { AdminCustomersController } from '../src/admin/admin-customers.controller';
import { CommitmentsAdminController } from '../src/commitments/commitments-public.controller';
import {
  ADMIN_ACTION_SUBJECT_KEY,
  plainValue,
  type AdminActionSubjectOf,
} from '../src/security-events/admin-action.interceptor';
import { routesOf } from './support/route-inventory';

/**
 * What the `admin.action` row of an operator's money and access actions says
 * they were about. The operator is the row's actor on every operator route
 * (security-events-http.spec.ts); a route with an `:id` names its target by
 * it. These are the routes whose target is in the body.
 */
/** The operator routes of `/v1/admin` are spread over controllers by area. */
const ADMIN_CONTROLLERS = [
  AdminController,
  AdminCatalogController,
  AdminCustomersController,
  AdminAffiliatesController,
];
const subjectOf = (handler: string) => {
  const owner = ADMIN_CONTROLLERS.find((controller) => handler in controller.prototype);
  return Reflect.getMetadata(ADMIN_ACTION_SUBJECT_KEY, (owner?.prototype as any)?.[handler]) as
    ((request: { body?: unknown }) => AdminActionSubjectOf) | undefined;
};

const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const SERVICE = '11111111-1111-4111-8111-111111111111';

describe('what an operator action was about', () => {
  it('a credit adjustment names the customer, the amount and the service', () => {
    const of = subjectOf('adjustCredits')!;
    expect(
      of({ body: { userId: PERSON, amount: -40, serviceId: SERVICE, description: 'free text' } }),
    ).toEqual({
      targetType: 'user',
      targetId: PERSON,
      details: { amount: -40, serviceId: SERVICE },
    });
  });

  it('a bulk payout run names the payouts and the action', () => {
    const of = subjectOf('bulkPayouts')!;
    const ids = ['a1', 'b2', 'c3'];
    expect(of({ body: { ids, action: 'process', reason: 'free text' } })).toEqual({
      targetType: 'payouts',
      details: { action: 'process', count: 3, ids },
    });
  });

  it('an entitlement grant names the customer and the entitlement, not its value', () => {
    const of = subjectOf('createEntitlement')!;
    expect(of({ body: { userId: PERSON, key: 'pro', value: { anything: true } } })).toEqual({
      targetType: 'user',
      targetId: PERSON,
      details: { entitlement: 'pro', expiresAt: null },
    });
  });

  it('a charity payout names the charity and the period', () => {
    const of = Reflect.getMetadata(
      ADMIN_ACTION_SUBJECT_KEY,
      CommitmentsAdminController.prototype.createPayout,
    );
    expect(of({ body: { charityCode: 'red-cross', periodTo: '2026-12-01' } })).toEqual({
      targetType: 'charity',
      targetId: 'red-cross',
      details: { periodTo: '2026-12-01' },
    });
    expect(of({ body: { charityCode: 7 } }).targetId).toBeNull();
  });

  it.each(['adjustCredits', 'bulkPayouts', 'createEntitlement'] as const)(
    '%s reads a request of any shape without throwing',
    (handler) => {
      const of = subjectOf(handler)!;
      for (const body of [undefined, null, 'text', 7, [], { userId: 5, ids: 'x', amount: {} }]) {
        const subject = of({ body });
        expect(subject.targetId ?? null).toBeNull();
        for (const value of Object.values(subject.details ?? {})) {
          expect(['string', 'number', 'object']).toContain(typeof value);
        }
      }
    },
  );

  it('carries a value as a short string or a finite number, and nothing else', () => {
    expect(plainValue('x'.repeat(500))).toHaveLength(200);
    expect(plainValue(12)).toBe(12);
    for (const value of [NaN, Infinity, {}, [], true, undefined, null]) {
      expect(plainValue(value)).toBeNull();
    }
  });

  it('every operator route that moves money or credits names its target: by :id or by the body', () => {
    const MONEY = /\/(refund|adjust|payouts?|mark-paid|override|assign)(\/|$)/;
    // Takes no input: it runs the payout job now, and the route is all there is to name.
    const NO_INPUT = ['POST /v1/admin/treasury/payout'];
    const unnamed = routesOf(AppModule)
      .filter((route) => route.path.startsWith('/v1/admin/') && route.method !== 'GET')
      .filter((route) => MONEY.test(route.path) && !route.path.includes('/:'))
      .filter((route) => !NO_INPUT.includes(route.key))
      .filter((route) => !Reflect.getMetadata(ADMIN_ACTION_SUBJECT_KEY, route.handlerRef))
      .map((route) => route.key);
    expect(unnamed).toEqual([]);
  });
});
