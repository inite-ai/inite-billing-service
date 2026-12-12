import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { CreditHoldsController } from '../src/credits/credit-holds.controller';
import { CreditsModule } from '../src/credits/credits.module';
import { CreditsController } from '../src/credits/credits.controller';
import { ServiceCallerGuard } from '../src/credits/service-caller.guard';

/**
 * The holds API acts only as a service, only within that service's own
 * balances, and is reachable by both service identities: the static
 * x-api-key and an INITE Auth service token (what inite.education uses).
 */
describe('CreditHoldsController', () => {
  const service = (serviceId: string) => ({
    userId: null as any,
    roles: ['service'],
    isService: true,
    serviceId,
  });
  const holds = {
    create: jest.fn().mockResolvedValue({}),
    settle: jest.fn().mockResolvedValue({}),
    release: jest.fn().mockResolvedValue({}),
    balance: jest.fn().mockResolvedValue({}),
  };
  const metering = {
    getUsageByActor: jest.fn().mockResolvedValue([]),
    getUsageBreakdown: jest.fn().mockResolvedValue([]),
  };
  const controller = new CreditHoldsController(holds as any, metering as any);
  beforeEach(() => jest.clearAllMocks());

  it('takes the service from the credential, never the body', async () => {
    await controller.create(
      service('svc-A') as any,
      {
        userId: 'org:7d0c1a52-3b8e-4f7e-9a51-2c6d8e4f1b90',
        amount: 5,
        idempotencyKey: 'k-1',
        serviceId: 'svc-B',
      } as any,
    );
    expect(holds.create).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'svc-A' }));
  });

  it('refuses a person', async () => {
    await expect(
      controller.balance({ userId: 'did:key:z6Mk', roles: [] } as any, { userId: 'x' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(holds.balance).not.toHaveBeenCalled();
  });

  it('wants units with a featureCode', async () => {
    await expect(
      controller.create(
        service('svc-A') as any,
        {
          userId: 'org:7d0c1a52-3b8e-4f7e-9a51-2c6d8e4f1b90',
          featureCode: 'edu.tutor.chat',
          idempotencyKey: 'k',
        } as any,
      ),
    ).rejects.toThrow('units');
  });

  it('groups usage by actor or by feature, within the service', async () => {
    const userId = 'org:7d0c1a52-3b8e-4f7e-9a51-2c6d8e4f1b90';
    const out = await controller.usage(service('svc-A') as any, { userId, groupBy: 'actor' });
    expect(out.groupBy).toBe('actor');
    expect(metering.getUsageByActor).toHaveBeenCalledWith(
      expect.objectContaining({ userId, serviceId: 'svc-A' }),
    );
    await controller.usage(service('svc-A') as any, { userId });
    expect(metering.getUsageBreakdown).toHaveBeenCalledWith(
      expect.objectContaining({ userId, serviceId: 'svc-A', groupBy: 'feature' }),
    );
  });

  it('is registered before GET /v1/credits/:userId, which would swallow balance and usage', () => {
    const controllers: unknown[] = Reflect.getMetadata('controllers', CreditsModule);
    expect(controllers.indexOf(CreditHoldsController)).toBeLessThan(
      controllers.indexOf(CreditsController),
    );
  });
});

describe('ServiceCallerGuard', () => {
  const ctx = (headers: Record<string, string>) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;
  const key = { canActivate: jest.fn().mockResolvedValue(true) };
  const token = { canActivate: jest.fn().mockResolvedValue(true) };
  const guard = new ServiceCallerGuard(key as any, token as any);
  beforeEach(() => jest.clearAllMocks());

  it('an x-api-key is checked as a key and only as a key', async () => {
    key.canActivate.mockRejectedValueOnce(new UnauthorizedException('Invalid API key'));
    await expect(
      guard.canActivate(ctx({ 'x-api-key': 'wrong', authorization: 'Bearer t' })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(token.canActivate).not.toHaveBeenCalled();
  });

  it('without a key, a service token', async () => {
    await guard.canActivate(ctx({ authorization: 'Bearer t' }));
    expect(token.canActivate).toHaveBeenCalled();
    expect(key.canActivate).not.toHaveBeenCalled();
  });
});
