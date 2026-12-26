jest.mock('../src/adapters/crypto/crypto-config', () => ({
  ...jest.requireActual('../src/adapters/crypto/crypto-config'),
  loadCryptoSettings: jest.fn(async () => ({ rpcUrls: { BASE: 'https://rpc.example' } })),
}));

import { BadRequestException } from '@nestjs/common';
import { getAddress } from 'viem';
import { TreasuryService } from '../src/wallet/treasury.service';
import * as relayerModule from '../src/adapters/crypto/x402/relayer';
import { usdcAddress } from '../src/adapters/crypto/x402/protocol';

/**
 * How a treasury payout ends when something around it fails: the chain cannot
 * be read, an attempt has been retried five times, two runs open the same
 * payout, the confirmation is lost. The DB-backed suite (treasury-payouts)
 * covers exactly-once with a real database; these are the endings it does not
 * reach, and the payout of an order that is not a top-up.
 */
describe('treasury payouts: endings', () => {
  const TREASURY = getAddress('0x9999999999999999999999999999999999999999');
  const TO = getAddress('0x1111111111111111111111111111111111111111');
  const NONCE = `0x${'aa'.repeat(32)}`;
  const t: any = {
    id: 't1',
    address: TREASURY,
    subOrganizationId: 'sub-t',
    signerPublicKey: 'pub',
    signerPrivateKey: 'priv',
    perTransfer: '500',
    dailyLimit: '1000',
  };
  const open = (over: Record<string, unknown> = {}) => ({
    id: 'po1',
    orderId: 'o1',
    to: TO,
    valueRaw: '25000000',
    status: 'failed',
    nonce: NONCE,
    attempts: 1,
    validBefore: new Date(Date.now() - 10 * 60_000),
    ...over,
  });

  const build = (rows: { reconcile?: any[]; sent?: any[]; existing?: any } = {}) => {
    const prisma: any = {
      treasury: { findFirst: jest.fn(async () => t) },
      treasuryPayout: {
        findMany: jest.fn(async ({ where, select }: any) => {
          if (select?.valueRaw) return rows.sent ?? [];
          if (where?.nonce && typeof where.nonce === 'object') return rows.reconcile ?? [];
          return [];
        }),
        findUnique: jest.fn(async () => rows.existing ?? null),
        findUniqueOrThrow: jest.fn(async () => open({ status: 'signing', attempts: 1 })),
        update: jest.fn(async ({ where, data }: any) => ({ ...where, ...data })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        create: jest.fn(async ({ data }: any) => ({ id: 'po-new', ...data })),
      },
      order: { findMany: jest.fn(async () => []) },
      $executeRaw: jest.fn(async () => 1),
    };
    prisma.$transaction = jest.fn((fn: any) => fn(prisma));
    const service = new TreasuryService(prisma, { get: () => undefined } as any, {} as any);
    const chain = { readContract: jest.fn(async (_call: any): Promise<any> => false) };
    jest.spyOn(relayerModule, 'baseClient').mockImplementation(() => chain as any);
    const relayer = jest.spyOn((service as any).settlements, 'relayer').mockResolvedValue(null);
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, prisma, chain, relayer, warn };
  };

  afterEach(() => jest.restoreAllMocks());

  describe('attempts not known to be done are settled from the chain', () => {
    it('asks about the nonce of each open attempt', async () => {
      const { service, prisma, chain } = build({ reconcile: [open()] });

      await service.payOut();

      expect(prisma.treasuryPayout.findMany.mock.calls[0][0]).toEqual({
        where: {
          treasuryId: 't1',
          status: { in: ['signing', 'submitted', 'failed'] },
          nonce: { not: null },
        },
        take: 20,
      });
      expect(chain.readContract).toHaveBeenCalledWith({
        address: usdcAddress(),
        abi: relayerModule.USDC_ABI,
        functionName: 'authorizationState',
        args: [TREASURY, NONCE],
      });
    });

    it('a used nonce is a payout that was paid', async () => {
      const { service, prisma, chain } = build({ reconcile: [open({ status: 'submitted' })] });
      chain.readContract.mockResolvedValue(true);

      await service.payOut();

      expect(prisma.treasuryPayout.update).toHaveBeenCalledWith({
        where: { id: 'po1' },
        data: { status: 'mined', error: null },
      });
      expect(prisma.treasuryPayout.updateMany).not.toHaveBeenCalled();
    });

    it('a chain that cannot be read leaves the payout as it is', async () => {
      const { service, prisma, chain } = build({ reconcile: [open()] });
      chain.readContract.mockRejectedValue(new Error('rpc down'));

      await service.payOut();

      expect(prisma.treasuryPayout.update).not.toHaveBeenCalled();
      expect(prisma.treasuryPayout.updateMany).not.toHaveBeenCalled();
    });

    it('an unused nonce still inside its window (and two minutes after) is not retried', async () => {
      const { service, prisma } = build({
        reconcile: [open({ validBefore: new Date(Date.now() - 60_000) })],
      });

      await service.payOut();

      expect(prisma.treasuryPayout.update).not.toHaveBeenCalled();
      expect(prisma.treasuryPayout.updateMany).not.toHaveBeenCalled();
    });

    it('an unused, expired nonce gets a fresh attempt: the old nonce is cleared first', async () => {
      const { service, prisma, relayer } = build({ reconcile: [open()] });

      await service.payOut();

      expect(prisma.treasuryPayout.updateMany).toHaveBeenCalledWith({
        where: { id: 'po1', nonce: NONCE },
        data: { status: 'signing', nonce: null, validBefore: null, txHash: null },
      });
      // The attempt was started; without a relayer it stops before taking a nonce.
      expect(relayer).toHaveBeenCalled();
      expect(prisma.treasuryPayout.updateMany).toHaveBeenCalledTimes(1);
    });

    it('after five attempts the payout is held for an admin instead', async () => {
      const { service, prisma, relayer } = build({ reconcile: [open({ attempts: 5 })] });

      await service.payOut();

      expect(prisma.treasuryPayout.update).toHaveBeenCalledWith({
        where: { id: 'po1' },
        data: { status: 'held', error: 'Not paid after 5 attempts; an admin looks at it' },
      });
      expect(prisma.treasuryPayout.updateMany).not.toHaveBeenCalled();
      expect(relayer).not.toHaveBeenCalled();
    });
  });

  describe('paying an order that is not a top-up to a wallet', () => {
    it('is nothing without a treasury, a bad request for a non-address, and the payout it already has', async () => {
      const none = build();
      none.prisma.treasury.findFirst.mockResolvedValue(null);
      expect(await none.service.payOrderToWallet('o1', TO, '25')).toBeNull();

      const bad = build();
      await expect(bad.service.payOrderToWallet('o1', 'not-an-address', '25')).rejects.toThrow(
        BadRequestException,
      );

      const existing = { id: 'po1', orderId: 'o1', status: 'mined' };
      const again = build({ existing });
      expect(await again.service.payOrderToWallet('o1', TO, '25')).toBe(existing);
      expect(again.prisma.$transaction).not.toHaveBeenCalled();
    });

    it('opens the payout under the treasury lock, counting the last day, and attempts it', async () => {
      const { service, prisma, relayer } = build({ sent: [{ valueRaw: '100000000' }] });
      prisma.treasuryPayout.findUnique.mockResolvedValue(null);

      await service.payOrderToWallet('o1', TO.toLowerCase(), '25');

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.treasuryPayout.create.mock.invocationCallOrder[0],
      );
      const sent = prisma.treasuryPayout.findMany.mock.calls[0][0];
      expect(sent.where).toMatchObject({
        treasuryId: 't1',
        status: { in: ['signing', 'submitted', 'mined', 'failed'] },
      });
      expect(prisma.treasuryPayout.create).toHaveBeenCalledWith({
        data: { treasuryId: 't1', orderId: 'o1', to: TO, valueRaw: '25000000', status: 'signing' },
      });
      expect(relayer).toHaveBeenCalledTimes(1);
    });

    it('holds a payout over one transfer, or over the day with what was sent, and does not attempt it', async () => {
      const big = build();
      await big.service.payOrderToWallet('o1', TO, '501');
      expect(big.prisma.treasuryPayout.create.mock.calls[0][0].data).toMatchObject({
        status: 'held',
        error: 'Over the treasury limit; an admin sends it by hand',
      });
      expect(big.relayer).not.toHaveBeenCalled();

      const day = build({ sent: [{ valueRaw: '990000000' }] });
      await day.service.payOrderToWallet('o1', TO, '25');
      expect(day.prisma.treasuryPayout.create.mock.calls[0][0].data.status).toBe('held');
      expect(day.relayer).not.toHaveBeenCalled();
    });

    it('a payout another run opened at the same moment is not opened or attempted twice', async () => {
      const { service, prisma, relayer } = build();
      prisma.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('unique'), { code: 'P2002' }),
      );

      await service.payOrderToWallet('o1', TO, '25');

      expect(relayer).not.toHaveBeenCalled();
      expect(prisma.treasuryPayout.findUnique).toHaveBeenLastCalledWith({
        where: { orderId: 'o1' },
      });

      const other = build();
      other.prisma.$transaction.mockRejectedValueOnce(new Error('connection lost'));
      await expect(other.service.payOrderToWallet('o1', TO, '25')).rejects.toThrow(
        'connection lost',
      );
    });
  });

  it('an attempt that was sent but not confirmed stays submitted: it is not marked failed', async () => {
    const { service, prisma, relayer, warn } = build();
    const settlements = (service as any).settlements;
    relayer.mockResolvedValue({ verify: jest.fn(async () => undefined) });
    jest.spyOn(settlements, 'claim').mockResolvedValue({ claimed: true, row: { id: 'c1' } });
    jest.spyOn(settlements, 'submit').mockResolvedValue('0xhash');
    jest.spyOn(settlements, 'confirm').mockRejectedValue(new Error('receipt timeout'));
    const sign = jest
      .spyOn((service as any).turnkey, 'submitWithKey')
      .mockResolvedValue({ signRawPayloadResult: { r: '11', s: '22', v: '00' } });

    await service.payOrderToWallet('o1', TO, '25');

    // The nonce and expiry are saved before signing.
    expect(prisma.treasuryPayout.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 'po-new', status: 'signing', nonce: null },
      data: { attempts: { increment: 1 } },
    });
    expect(prisma.treasuryPayout.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      sign.mock.invocationCallOrder[0],
    );
    const [path, body, key] = sign.mock.calls[0] as [string, string, unknown];
    expect(path).toBe('/public/v1/submit/sign_raw_payload');
    const request = JSON.parse(body);
    expect(Object.keys(request)).toEqual(['type', 'timestampMs', 'organizationId', 'parameters']);
    expect(Object.keys(request.parameters)).toEqual([
      'signWith',
      'payload',
      'encoding',
      'hashFunction',
    ]);
    expect(request).toMatchObject({
      type: 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
      organizationId: 'sub-t',
      parameters: {
        signWith: TREASURY,
        encoding: 'PAYLOAD_ENCODING_EIP712',
        hashFunction: 'HASH_FUNCTION_NO_OP',
      },
    });
    expect(key).toEqual({ publicKey: 'pub', privateKey: 'priv' });
    expect(settlements.claim.mock.calls[0][1]).toEqual({
      orderId: 'o1',
      invoiceId: 'treasury:po1:1',
    });
    expect(prisma.treasuryPayout.update.mock.calls.map((c: any[]) => c[0].data)).toEqual([
      { status: 'submitted', txHash: '0xhash', error: null },
    ]);
    expect(warn).toHaveBeenCalledWith(
      'Top-up payout po-new sent (0xhash), not confirmed yet: receipt timeout',
    );
  });
});
