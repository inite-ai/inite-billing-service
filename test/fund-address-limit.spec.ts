import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccessObservationsService } from '../src/access/access-observations.service';
import {
  AccessSettingsService,
  type AccessPolicyMode,
} from '../src/access/access-settings.service';
import { AccessStore } from '../src/access/access-store';
import { CheckoutController, PROMO_CHECKS_PER_MINUTE } from '../src/checkout/checkout.controller';
import { ProblemDetailsFilter } from '../src/common/problem/problem.filter';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { PrismaService } from '../src/common/services/prisma.service';
import {
  FUND_ADDRESS_LIMIT,
  FUND_STARTS_PER_DAY,
  FUND_STARTS_PER_HOUR,
  FundAddressLimitGuard,
} from '../src/wallet/fund-address-limit.guard';
import { TreasuryService } from '../src/wallet/treasury.service';
import { WalletFundController } from '../src/wallet/wallet-fund.controller';
import { WalletService } from '../src/wallet/wallet.service';

/**
 * How many top-ups may be started for one wallet address, whoever asks.
 *
 * The real controller and the real guard over HTTP; the services behind the
 * handlers are stand-ins that count how often they were reached. The store
 * is the one the access settings use, in the process (no Redis).
 */
const WALLET = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const MIXED_CASE = '0xAbCdEf0000000000000000000000000000000001';
/** 00:30 UTC: a clock hour and a day with room to move in. */
const START = Date.UTC(2026, 0, 10, 0, 30, 0);
const HOUR = 3_600_000;

describe('top-ups started for one wallet address', () => {
  let app: INestApplication;
  let store: AccessStore;
  let record: jest.SpyInstance;
  let now: number;
  const started = { card: 0, pix: 0 };

  async function build(mode: AccessPolicyMode, groups: Record<string, AccessPolicyMode> = {}) {
    store = new AccessStore({ client: null } as any);
    await store.set('access-policy:settings', JSON.stringify({ mode, groups }));
    const moduleRef = await Test.createTestingModule({
      controllers: [WalletFundController],
      providers: [
        FundAddressLimitGuard,
        { provide: AccessStore, useValue: store },
        AccessSettingsService,
        AccessObservationsService,
        {
          provide: PrismaService,
          useValue: { wallet: { findUnique: async () => ({ ownerDid: 'did:key:zOwner' }) } },
        },
        {
          provide: WalletService,
          useValue: { topUpByPix: async () => ({ started: (started.pix += 1) }) },
        },
        {
          provide: TreasuryService,
          useValue: { startCardTopup: async () => ({ started: (started.card += 1) }) },
        },
        { provide: ProblemSettingsService, useValue: { legacyMembers: () => true } },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    const observations = app.get(AccessObservationsService);
    jest.spyOn((observations as any).logger, 'warn').mockImplementation();
    record = jest.spyOn(observations, 'record');
  }

  const start = (address: string, by: 'card' | 'pix' = 'card') =>
    request(app.getHttpServer()).post(`/v1/public/fund/${address}/${by}`).send({ amount: '10' });

  async function startTimes(times: number, address = WALLET): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < times; i += 1) statuses.push((await start(address)).status);
    return statuses;
  }

  beforeEach(() => {
    now = START;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    started.card = 0;
    started.pix = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  describe('enforce for the group `public`', () => {
    beforeEach(() => build('observe', { public: 'enforce' }));

    it('lets the hour’s starts through and refuses the next with Retry-After', async () => {
      expect(await startTimes(FUND_STARTS_PER_HOUR)).toEqual(Array(FUND_STARTS_PER_HOUR).fill(201));
      const refused = await start(WALLET);
      expect(refused.status).toBe(429);
      expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(refused.body).toMatchObject({
        status: 429,
        code: 'rate_limited',
        reason: FUND_ADDRESS_LIMIT,
        retry_after: 1800,
      });
      expect(refused.headers['retry-after']).toBe('1800');
      // The refused request opened no order.
      expect(started.card).toBe(FUND_STARTS_PER_HOUR);
    });

    it('counts card and PIX together, and the address in any letter case', async () => {
      for (let i = 0; i < FUND_STARTS_PER_HOUR / 2; i += 1) {
        expect((await start(MIXED_CASE, 'card')).status).toBe(201);
        expect((await start(MIXED_CASE.toLowerCase(), 'pix')).status).toBe(201);
      }
      expect((await start(MIXED_CASE.toUpperCase().replace('0X', '0x'), 'pix')).status).toBe(429);
      expect((await start(MIXED_CASE, 'card')).status).toBe(429);
      expect(started).toEqual({ card: FUND_STARTS_PER_HOUR / 2, pix: FUND_STARTS_PER_HOUR / 2 });
    });

    it('counts each address by itself', async () => {
      await startTimes(FUND_STARTS_PER_HOUR + 1);
      expect((await start(WALLET)).status).toBe(429);
      expect((await start(OTHER)).status).toBe(201);
    });

    it('opens again with the next hour, until the day’s starts are used', async () => {
      const hours = FUND_STARTS_PER_DAY / FUND_STARTS_PER_HOUR;
      for (let hour = 0; hour < hours; hour += 1) {
        now = START + hour * HOUR;
        expect(await startTimes(FUND_STARTS_PER_HOUR)).toEqual(
          Array(FUND_STARTS_PER_HOUR).fill(201),
        );
      }
      // A new hour, but the day is used up: wait for the next day (UTC).
      now = START + hours * HOUR;
      const refused = await start(WALLET);
      expect(refused.status).toBe(429);
      expect(refused.body.retry_after).toBe((24 - hours) * 3600 - 1800);
      // The next day it opens.
      now = START + 24 * HOUR;
      expect((await start(WALLET)).status).toBe(201);
    });

    it('does not count what is not an address, and leaves the answer to the handler', async () => {
      const statuses = await startTimes(FUND_STARTS_PER_HOUR + 5, 'nonsense');
      // The stand-in treasury takes anything; the guard refused none of them.
      expect(statuses).toEqual(Array(FUND_STARTS_PER_HOUR + 5).fill(201));
      expect(record).not.toHaveBeenCalled();
    });

    it('does not limit reading the wallet or a top-up', async () => {
      await startTimes(FUND_STARTS_PER_HOUR + 1);
      const shown = await request(app.getHttpServer()).get(
        `/v1/public/fund/${WALLET}/topups/11111111-1111-4111-8111-111111111111`,
      );
      expect(shown.status).not.toBe(429);
    });

    it('lets the request through when the store does not answer', async () => {
      jest.spyOn(store, 'incrementBy').mockRejectedValue(new Error('store down'));
      const warn = jest
        .spyOn((app.get(FundAddressLimitGuard) as any).logger, 'warn')
        .mockImplementation();
      expect(await startTimes(FUND_STARTS_PER_HOUR + 3)).toEqual(
        Array(FUND_STARTS_PER_HOUR + 3).fill(201),
      );
      // One warning a minute, and never the address.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).not.toContain(WALLET.slice(2));
    });
  });

  describe('observe, the default', () => {
    beforeEach(() => build('observe'));

    it('refuses nothing, and counts each start over the limit as a would-deny', async () => {
      expect(await startTimes(FUND_STARTS_PER_HOUR + 2)).toEqual(
        Array(FUND_STARTS_PER_HOUR + 2).fill(201),
      );
      expect(started.card).toBe(FUND_STARTS_PER_HOUR + 2);
      expect(record).toHaveBeenCalledTimes(2);
      expect(record).toHaveBeenLastCalledWith(
        expect.objectContaining({
          route: 'POST /v1/public/fund/:address/card',
          group: 'public',
          mode: 'observe',
          reason: FUND_ADDRESS_LIMIT,
          principal: 'anonymous',
        }),
      );
      // The record names the route, never the wallet.
      expect(JSON.stringify(record.mock.calls)).not.toContain(WALLET.slice(2));
    });

    it('is the mode when nothing is stored', async () => {
      await app.close();
      await build('observe');
      await store.set('access-policy:settings', 'not json');
      expect(await startTimes(FUND_STARTS_PER_HOUR + 1)).toEqual(
        Array(FUND_STARTS_PER_HOUR + 1).fill(201),
      );
    });
  });

  describe('off', () => {
    beforeEach(() => build('enforce', { public: 'off' }));

    it('counts nothing and refuses nothing', async () => {
      const counted = jest.spyOn(store, 'incrementBy');
      expect(await startTimes(FUND_STARTS_PER_HOUR + 2)).toEqual(
        Array(FUND_STARTS_PER_HOUR + 2).fill(201),
      );
      expect(counted).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });
  });

  it('keeps no wallet address in the store', async () => {
    await build('observe');
    const counted = jest.spyOn(store, 'incrementBy');
    await start(WALLET);
    expect(counted).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(counted.mock.calls)).not.toContain(WALLET.slice(2));
  });
});

describe('checking a promo code', () => {
  const limitOf = (handler: object) => ({
    limit: Reflect.getMetadata('THROTTLER:LIMITdefault', handler),
    ttl: Reflect.getMetadata('THROTTLER:TTLdefault', handler),
  });

  it('is ten a minute on both routes that check one', () => {
    expect(PROMO_CHECKS_PER_MINUTE).toBe(10);
    const controller = CheckoutController.prototype as any;
    expect(limitOf(controller.validateSessionPromo)).toEqual({ limit: 10, ttl: 60_000 });
    expect(limitOf(controller.validatePromoCode)).toEqual({ limit: 10, ttl: 60_000 });
  });
});
