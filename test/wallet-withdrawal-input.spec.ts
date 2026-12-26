import { BadRequestException } from '@nestjs/common';
import { getAddress } from 'viem';
import { WalletService, joinSignature } from '../src/wallet/wallet.service';
import { usdcAddress } from '../src/adapters/crypto/x402/protocol';

/**
 * What a withdrawal is refused for before anything is written or signed: the
 * recipient, the amount, the balance, the day's count, the passkey stamp. And
 * the two things other code depends on byte for byte: the Turnkey request the
 * person's passkey stamps, and the signature put together from its answer.
 */
describe('INITE wallet: what a withdrawal takes in', () => {
  const OWNER = 'did:key:z6MkPerson';
  const WALLET = getAddress('0x1111111111111111111111111111111111111111');
  const TO = getAddress('0x2222222222222222222222222222222222222222');
  const wallet: any = {
    id: 'w1',
    ownerDid: OWNER,
    address: WALLET,
    subOrganizationId: 'sub-1',
    credentialId: 'cred-1',
    ownerKey: null,
  };

  const build = (over: { today?: number; withdrawal?: any } = {}) => {
    const prisma: any = {
      wallet: { findUnique: jest.fn(async () => wallet) },
      walletWithdrawal: {
        count: jest.fn(async () => over.today ?? 0),
        updateMany: jest.fn(async () => ({ count: 1 })),
        create: jest.fn(async ({ data }: any) => ({
          id: 'wd1',
          status: 'prepared',
          txHash: null,
          createdAt: new Date(),
          ...data,
        })),
        findFirst: jest.fn(async () => over.withdrawal ?? null),
        update: jest.fn(async ({ where, data }: any) => ({ ...where, ...data })),
      },
    };
    const service = new WalletService(prisma, {} as any);
    jest.spyOn((service as any).settlements, 'relayer').mockResolvedValue({});
    jest.spyOn(service as any, 'balance').mockImplementation(async () => 5_000_000n);
    return { service, prisma };
  };
  const refusal = async (work: Promise<unknown>): Promise<string> => {
    const error = await work.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    return error.message;
  };

  it('refuses a recipient that is not an address, would lose the money, or is the wallet itself', async () => {
    const { service, prisma } = build();
    const to = (value: string) =>
      refusal(service.prepareWithdrawal(OWNER, { to: value, amount: '1' }));

    expect(await to('somebody')).toBe('The recipient is not a Base address (0x…)');
    expect(await to(`0x${'00'.repeat(20)}`)).toBe('USDC sent to this address would be lost');
    expect(await to(usdcAddress().toLowerCase())).toBe('USDC sent to this address would be lost');
    expect(await to(` ${WALLET.toLowerCase()} `)).toBe('This is the wallet’s own address');
    expect(prisma.walletWithdrawal.create).not.toHaveBeenCalled();
  });

  it('refuses an amount that is not USDC to six decimals, or under a cent', async () => {
    const { service, prisma } = build();
    const amount = (value: string) =>
      refusal(service.prepareWithdrawal(OWNER, { to: TO, amount: value }));

    for (const bad of ['', 'ten', '-1', '1.0000001', '1e3', '1234567890']) {
      expect(await amount(bad)).toBe('The amount is in USDC, up to six decimals');
    }
    expect(await amount('0.009')).toBe('The least to withdraw is 0.01 USDC');
    expect(prisma.walletWithdrawal.create).not.toHaveBeenCalled();
  });

  it('refuses more than the wallet holds and an eleventh withdrawal in a day', async () => {
    const poor = build();
    expect(await refusal(poor.service.prepareWithdrawal(OWNER, { to: TO, amount: '5.01' }))).toBe(
      'The wallet does not hold that much USDC',
    );
    expect(poor.prisma.walletWithdrawal.count).not.toHaveBeenCalled();

    const busy = build({ today: 10 });
    expect(await refusal(busy.service.prepareWithdrawal(OWNER, { to: TO, amount: '1' }))).toBe(
      'At most 10 withdrawals a day',
    );
    expect(busy.prisma.walletWithdrawal.updateMany).not.toHaveBeenCalled();
    expect(busy.prisma.walletWithdrawal.create).not.toHaveBeenCalled();
  });

  it('prepares the request the passkey stamps: the one waiting is expired first', async () => {
    const { service, prisma } = build();

    const result: any = await service.prepareWithdrawal(OWNER, {
      to: TO.toLowerCase(),
      amount: ' 1.5 ',
    });

    expect(prisma.walletWithdrawal.updateMany).toHaveBeenCalledWith({
      where: { walletId: 'w1', status: 'prepared' },
      data: { status: 'expired' },
    });
    expect(prisma.walletWithdrawal.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.walletWithdrawal.create.mock.invocationCallOrder[0],
    );
    const data = prisma.walletWithdrawal.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ walletId: 'w1', to: TO, valueRaw: '1500000' });
    expect(data.validAfter).toEqual(new Date(0));
    const request = JSON.parse(data.request);
    expect(Object.keys(request)).toEqual(['type', 'timestampMs', 'organizationId', 'parameters']);
    expect(Object.keys(request.parameters)).toEqual([
      'signWith',
      'payload',
      'encoding',
      'hashFunction',
    ]);
    expect(request).toMatchObject({
      type: 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
      organizationId: 'sub-1',
      parameters: {
        signWith: WALLET,
        encoding: 'PAYLOAD_ENCODING_EIP712',
        hashFunction: 'HASH_FUNCTION_NO_OP',
      },
    });
    expect(JSON.parse(request.parameters.payload).message).toMatchObject({
      from: WALLET,
      to: TO,
      value: '1500000',
      nonce: data.nonce,
    });
    expect(result).toMatchObject({
      kind: 'withdrawal',
      id: 'wd1',
      to: TO,
      amount: '1.5',
      currency: 'USDC',
      status: 'prepared',
      request: data.request,
      credentialId: 'cred-1',
    });
  });

  it('refuses a confirmation without a passkey stamp before the withdrawal is taken', async () => {
    const { service, prisma } = build({
      withdrawal: {
        id: 'wd1',
        status: 'prepared',
        validBefore: new Date(Date.now() + 600_000),
      },
    });
    const partial = JSON.stringify({ credentialId: 'c', authenticatorData: 'a', signature: 's' });

    for (const stamp of ['', 'not json', partial, 'x'.repeat(9_000)]) {
      expect(await refusal(service.confirmWithdrawal(OWNER, 'wd1', stamp))).toBe(
        'A passkey stamp is required',
      );
    }
    expect(prisma.walletWithdrawal.updateMany).not.toHaveBeenCalled();
  });

  it('joins r, s and the parity Turnkey returns into one 65-byte signature', () => {
    const r = 'ab'.repeat(32);
    const s = 'cd'.repeat(31);
    expect(joinSignature({ r, s, v: '00' })).toBe(`0x${r}00${s}1b`);
    expect(joinSignature({ r: `0x${r}`, s, v: '1b' })).toBe(`0x${r}00${s}1b`);
    expect(joinSignature({ r, s, v: '01' })).toBe(`0x${r}00${s}1c`);
    expect(() => joinSignature({ r, s })).toThrow('Turnkey returned no signature');
    expect(() => joinSignature(undefined)).toThrow('Turnkey returned no signature');
  });
});
