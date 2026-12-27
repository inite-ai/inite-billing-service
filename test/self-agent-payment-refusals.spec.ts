jest.mock('../src/wallet/x402-client', () => ({
  ...jest.requireActual('../src/wallet/x402-client'),
  checkSellerUrl: jest.fn(async (raw: string) => new URL(raw)),
  callSeller: jest.fn(),
  readTerms: jest.fn(),
}));
jest.mock('../src/wallet/payee-did', () => ({
  ...jest.requireActual('../src/wallet/payee-did'),
  isPayeeOf: jest.fn(async () => false),
}));
jest.mock('../src/wallet/upto-pay', () => ({
  ...jest.requireActual('../src/wallet/upto-pay'),
  planUpto: jest.fn(),
  uptoPayloads: jest.fn(),
  storePlan: jest.fn(() => ({ stored: true })),
  loadPlan: jest.fn(() => ({ loaded: true })),
  uptoHeader: jest.fn(() => ({ 'payment-signature': 'upto' })),
  walletUptoEnabled: () => true,
}));
jest.mock('../src/adapters/crypto/crypto-config', () => ({
  ...jest.requireActual('../src/adapters/crypto/crypto-config'),
  loadCryptoSettings: jest.fn(async () => ({ rpcUrls: { BASE: 'https://rpc.example' } })),
}));

import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getAddress } from 'viem';
import { SelfAgentWalletService } from '../src/wallet/self-agent-wallet.service';
import { TurnkeyRequestError } from '../src/wallet/turnkey-wallets';
import * as relayerModule from '../src/adapters/crypto/x402/relayer';
import { usdcAddress } from '../src/adapters/crypto/x402/protocol';
import { X402ClientError, callSeller, checkSellerUrl, readTerms } from '../src/wallet/x402-client';
import { loadPlan, planUpto, uptoHeader, uptoPayloads } from '../src/wallet/upto-pay';

/**
 * An agent's own wallet paying a seller: what is refused before a payment is
 * prepared, what a repeat under the same key finds, and how a confirmation
 * ends when the stamp, Turnkey or the seller fails. The end-to-end suite
 * (self-agent-wallet) pays for real against fakes; these are the endings it
 * does not reach.
 */
describe('agent wallet: preparing and confirming a payment', () => {
  const DID = 'did:web:auth.example:agents:1';
  const SHOP = getAddress('0x5555555555555555555555555555555555555555');
  const WALLET = getAddress('0x1111111111111111111111111111111111111111');
  const KEY = 'order-2026-12-25-article-1';
  const OWNER_KEY = `02${'ab'.repeat(32)}`;
  const stampOf = (publicKey = OWNER_KEY) =>
    Buffer.from(
      JSON.stringify({ publicKey, scheme: 'SIGNATURE_SCHEME_TK_API_P256', signature: 'aa' }),
    ).toString('base64url');
  const signed = { signRawPayloadResult: { r: '11', s: '22', v: '00' } };

  const wallet: any = {
    id: 'w1',
    ownerDid: DID,
    address: WALLET,
    subOrganizationId: 'sub-1',
    ownerKey: OWNER_KEY,
    ownerPrivateKey: null,
  };
  const terms = (over: Record<string, unknown> = {}) => ({
    version: 2,
    scheme: 'exact',
    amount: 1_000_000n,
    payTo: SHOP,
    maxTimeoutSeconds: 300,
    accepted: { scheme: 'exact' },
    ...over,
  });
  const prepared = (over: Record<string, unknown> = {}) => ({
    id: 'p1',
    walletId: 'w1',
    status: 'prepared',
    url: 'https://shop.example/article',
    call: { method: 'GET', headers: {} },
    terms: { version: 2, accepted: { scheme: 'exact' }, maxTimeoutSeconds: 300 },
    payTo: SHOP,
    valueRaw: '1000000',
    nonce: `0x${'aa'.repeat(32)}`,
    validAfter: new Date(Date.now() - 60_000),
    validBefore: new Date(Date.now() + 300_000),
    request: '{"the":"request"}',
    httpStatus: null,
    txHash: null,
    createdAt: new Date(),
    ...over,
  });

  const build = (over: { earlier?: any; payment?: any; otherTerms?: boolean } = {}) => {
    const prisma: any = {
      wallet: { findUnique: jest.fn(async () => wallet) },
      walletPayment: {
        // A repeat derives the same nonce, so the earlier row is found by it;
        // `otherTerms` keeps the row's own nonce: found by the key alone.
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.id) return over.payment ?? null;
          if (!over.earlier) return null;
          return over.otherTerms ? over.earlier : { ...over.earlier, nonce: where.OR[0].nonce };
        }),
        updateMany: jest.fn(async () => ({ count: 1 })),
        update: jest.fn(async ({ where, data }: any) => ({ ...prepared(), ...where, ...data })),
        create: jest.fn(async ({ data }: any) => ({ ...prepared(), id: 'p-new', ...data })),
      },
    };
    const config: any = { get: () => 'https://billing.example' };
    const service = new SelfAgentWalletService(prisma, config, {} as any);
    (service as any).balance = jest.fn(async () => 10_000_000n);
    const submit = jest.spyOn((service as any).turnkey, 'submitKeyStamped');
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    return { service, prisma, submit };
  };

  const input = (extra: Record<string, unknown> = {}) => ({
    url: 'https://shop.example/article',
    maxAmount: '2',
    operationKey: KEY,
    ...extra,
  });
  const thrown = async (work: Promise<unknown>): Promise<any> =>
    work.then(
      () => null,
      (e) => e,
    );

  beforeEach(() => {
    (callSeller as jest.Mock).mockReset();
    (callSeller as jest.Mock).mockResolvedValue({ status: 402, headers: {}, body: '' });
    (readTerms as jest.Mock).mockReset();
    (readTerms as jest.Mock).mockReturnValue(terms());
    (checkSellerUrl as jest.Mock).mockClear();
    (planUpto as jest.Mock).mockReset();
    (uptoPayloads as jest.Mock).mockReset();
    (uptoHeader as jest.Mock).mockClear();
    (loadPlan as jest.Mock).mockClear();
  });

  describe('prepare', () => {
    it('refuses a maxAmount that is not an amount and a key that is not a key, before asking the seller', async () => {
      const { service } = build();

      const amount = await thrown(service.prepare(DID, input({ maxAmount: 'a lot' })));
      expect(amount).toBeInstanceOf(BadRequestException);
      expect(amount.message).toBe('maxAmount is a USDC amount, e.g. "2.50"');

      const key = await thrown(service.prepare(DID, input({ operationKey: 'short' })));
      expect(key).toBeInstanceOf(BadRequestException);
      expect(key.message).toBe('operationKey is 16 to 128 characters, no spaces');
      expect(callSeller).not.toHaveBeenCalled();
    });

    it('refuses a URL the wallet may not call, and a site that does not answer', async () => {
      const { service } = build();
      (checkSellerUrl as jest.Mock).mockRejectedValueOnce(new Error('Not a public address'));
      const url = await thrown(service.prepare(DID, input()));
      expect(url).toBeInstanceOf(BadRequestException);
      expect(url.message).toBe('Not a public address');

      (callSeller as jest.Mock).mockRejectedValueOnce(new Error('timeout'));
      const silent = await thrown(service.prepare(DID, input()));
      expect(silent).toBeInstanceOf(BadRequestException);
      expect(silent.message).toBe('The site did not answer: timeout');
    });

    it('sends the request without the headers an agent may not set, and answers as is when nothing is asked', async () => {
      const { service, prisma } = build();
      (callSeller as jest.Mock).mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'free',
        truncated: true,
      });

      const result = await service.prepare(
        DID,
        input({
          method: 'post',
          body: '{}',
          headers: { Accept: 'text/plain', Cookie: 'a=b', 'X-Payment': 'x', Host: 'evil' },
        }),
      );

      expect((callSeller as jest.Mock).mock.calls[0][1]).toEqual({
        method: 'POST',
        headers: { Accept: 'text/plain' },
        body: '{}',
      });
      expect(result).toEqual({
        payment: null,
        response: { status: 200, contentType: 'text/plain', body: 'free', truncated: true },
      });
      expect(prisma.walletPayment.create).not.toHaveBeenCalled();
    });

    it('refuses terms it cannot pay, a payee the DID does not list, a price over the maximum, and a wallet that holds less', async () => {
      const { service, prisma } = build();

      (readTerms as jest.Mock).mockImplementationOnce(() => {
        throw new X402ClientError('Only USDC on Base is paid');
      });
      const unsupported = await thrown(service.prepare(DID, input()));
      expect(unsupported).toBeInstanceOf(BadRequestException);
      expect(unsupported.message).toBe('Only USDC on Base is paid');

      const payee = await thrown(service.prepare(DID, input({ payeeDid: 'did:web:shop.example' })));
      expect(payee).toBeInstanceOf(BadRequestException);
      expect(payee.message).toBe(
        `The site asks to pay ${SHOP}, which did:web:shop.example does not list among its payment addresses`,
      );

      const over = await thrown(service.prepare(DID, input({ maxAmount: '0.5' })));
      expect(over).toBeInstanceOf(BadRequestException);
      expect(over.message).toBe('The site asks 1 USDC, more than maxAmount');

      (service as any).balance = jest.fn(async () => 250_000n);
      const poor = await thrown(service.prepare(DID, input()));
      expect(poor).toBeInstanceOf(BadRequestException);
      expect(poor.message).toBe(
        `The wallet holds 0.25 USDC; the site asks 1. Fund ${WALLET} (USDC on Base).`,
      );
      expect(prisma.walletPayment.create).not.toHaveBeenCalled();
      expect(prisma.walletPayment.updateMany).not.toHaveBeenCalled();
    });

    it('a repeat of a payment already paid or being signed returns it and writes nothing', async () => {
      for (const status of ['paid', 'signing']) {
        const { service, prisma } = build({ earlier: prepared({ status, txHash: '0xabc' }) });

        const result: any = await service.prepare(DID, input());

        expect(result.payment).toMatchObject({ id: 'p1', status, replayed: true, amount: '1' });
        expect(result.payment.request).toBeUndefined();
        expect(prisma.walletPayment.updateMany).not.toHaveBeenCalled();
        expect(prisma.walletPayment.update).not.toHaveBeenCalled();
        expect(prisma.walletPayment.create).not.toHaveBeenCalled();
      }
    });

    it('a new payment expires the one waiting for a stamp, then is recorded with the request to stamp', async () => {
      const { service, prisma } = build();

      const result: any = await service.prepare(DID, input());

      expect(prisma.walletPayment.updateMany).toHaveBeenCalledWith({
        where: { walletId: 'w1', status: 'prepared' },
        data: { status: 'expired' },
      });
      expect(prisma.walletPayment.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.walletPayment.create.mock.invocationCallOrder[0],
      );
      const data = prisma.walletPayment.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        walletId: 'w1',
        url: 'https://shop.example/article',
        call: { method: 'GET', headers: {} },
        terms: { version: 2, accepted: { scheme: 'exact' }, maxTimeoutSeconds: 300 },
        payTo: SHOP,
        valueRaw: '1000000',
      });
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
      expect(result.payment.request).toBe(data.request);
      expect(result.payment.confirm).toBe(
        'POST /v1/agent-wallet/payments/p-new/confirm { "stamp": "<X-Stamp value>" }',
      );
    });

    it('the same key on other terms is 409 operation_conflict, whatever became of the first, and nothing is written', async () => {
      for (const status of ['paid', 'signing', 'refused', 'expired', 'prepared']) {
        const { service, prisma } = build({ earlier: prepared({ status }), otherTerms: true });

        const error: any = await service.prepare(DID, input()).then(
          () => null,
          (e) => e,
        );

        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toMatchObject({ code: 'operation_conflict' });
        expect(prisma.walletPayment.findFirst.mock.calls[0][0].where.OR[1]).toEqual({
          operationHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        expect(prisma.walletPayment.updateMany).not.toHaveBeenCalled();
        expect(prisma.walletPayment.update).not.toHaveBeenCalled();
        expect(prisma.walletPayment.create).not.toHaveBeenCalled();
      }
    });

    it('two requests under one key at once: the one the index refuses is 409 operation_conflict', async () => {
      const { service, prisma } = build();
      prisma.walletPayment.create.mockRejectedValueOnce(
        Object.assign(new Error('unique'), { code: 'P2002' }),
      );

      const error: any = await service.prepare(DID, input()).then(
        () => null,
        (e) => e,
      );

      expect(error.getResponse()).toMatchObject({ code: 'operation_conflict' });
    });

    it('a payment under the same key that was never made is prepared again in its own row', async () => {
      const { service, prisma } = build({
        earlier: prepared({ status: 'failed', error: 'x', httpStatus: 500 }),
      });

      await service.prepare(DID, input());

      expect(prisma.walletPayment.create).not.toHaveBeenCalled();
      const call = prisma.walletPayment.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'p1' });
      expect(call.data).toMatchObject({
        status: 'prepared',
        httpStatus: null,
        txHash: null,
        error: null,
        valueRaw: '1000000',
      });
    });

    it('a price that is a maximum is refused without leave for Permit2, and else carries a second request to stamp', async () => {
      (readTerms as jest.Mock).mockReturnValue(terms({ scheme: 'upto' }));
      const client = { the: 'client' };
      const baseClient = jest
        .spyOn(relayerModule, 'baseClient')
        .mockImplementation(() => client as any);
      const { service, prisma } = build();

      (planUpto as jest.Mock).mockRejectedValueOnce(new X402ClientError('Permit2 is not approved'));
      const refused = await thrown(service.prepare(DID, input()));
      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused.message).toBe('Permit2 is not approved');
      expect(prisma.walletPayment.create).not.toHaveBeenCalled();

      (planUpto as jest.Mock).mockResolvedValueOnce({ payment: {}, permit: {} });
      (uptoPayloads as jest.Mock).mockReturnValue({ payment: 'the payment', permit: 'the leave' });
      const result: any = await service.prepare(DID, input());

      expect(baseClient).toHaveBeenCalledWith('https://rpc.example');
      expect((planUpto as jest.Mock).mock.calls[1][0]).toBe(client);
      const data = prisma.walletPayment.create.mock.calls[0][0].data;
      expect(JSON.parse(data.request).parameters.payload).toBe('the payment');
      expect(JSON.parse(data.terms.permitRequest).parameters.payload).toBe('the leave');
      expect(data.terms.upto).toEqual({ stored: true });
      expect(result.payment.scheme).toBe('upto');
      expect(result.payment.permitRequest).toBe(data.terms.permitRequest);
      expect(result.payment.confirm).toBe(
        'POST /v1/agent-wallet/payments/p-new/confirm { "stamp": "<X-Stamp of request>", "permitStamp": "<X-Stamp of permitRequest>" }',
      );
      baseClient.mockRestore();
    });
  });

  describe('confirm', () => {
    it('a payment about to expire is marked expired and refused', async () => {
      const { service, prisma, submit } = build({
        payment: prepared({ validBefore: new Date(Date.now() + 5_000) }),
      });

      const error = await thrown(service.confirm(DID, 'p1', stampOf()));

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toBe('This payment expired; prepare it again');
      expect(prisma.walletPayment.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { status: 'expired' },
      });
      expect(submit).not.toHaveBeenCalled();
    });

    it('refuses a missing second stamp and a stamp by another key, before the payment is taken', async () => {
      const two = build({
        payment: prepared({
          terms: { version: 2, accepted: {}, maxTimeoutSeconds: 300, permitRequest: '{"p":1}' },
        }),
      });
      const missing = await thrown(two.service.confirm(DID, 'p1', stampOf()));
      expect(missing).toBeInstanceOf(BadRequestException);
      expect(missing.message).toBe(
        'This payment has two requests to stamp: send permitStamp, the stamp of permitRequest, with stamp',
      );

      const one = build({ payment: prepared() });
      const foreign = await thrown(one.service.confirm(DID, 'p1', stampOf(`03${'cd'.repeat(32)}`)));
      expect(foreign).toBeInstanceOf(BadRequestException);
      expect(one.prisma.walletPayment.updateMany).not.toHaveBeenCalled();
      expect(one.submit).not.toHaveBeenCalled();
    });

    it('a stamp Turnkey does not accept fails the payment as a bad request; Turnkey being down, as unavailable', async () => {
      const refusedBy = build({ payment: prepared() });
      refusedBy.submit.mockRejectedValueOnce(new TurnkeyRequestError('bad stamp', 403));
      const bad = await thrown(refusedBy.service.confirm(DID, 'p1', stampOf()));
      expect(bad).toBeInstanceOf(BadRequestException);
      expect(bad.message).toBe('Turnkey did not accept the stamp for this request');
      expect(refusedBy.prisma.walletPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'p1', status: 'prepared' },
        data: { status: 'signing' },
      });
      expect(refusedBy.prisma.walletPayment.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { status: 'failed', error: 'bad stamp' },
      });
      expect(callSeller).not.toHaveBeenCalled();

      const down = build({ payment: prepared() });
      down.submit.mockRejectedValueOnce(new TurnkeyRequestError('upstream', 502));
      const unavailable = await thrown(down.service.confirm(DID, 'p1', stampOf()));
      expect(unavailable).toBeInstanceOf(ServiceUnavailableException);
      expect(unavailable.message).toBe('The wallet could not sign; try again');
    });

    it('a seller that cannot be reached after signing leaves the payment refused, with the note', async () => {
      const { service, prisma, submit } = build({ payment: prepared() });
      submit.mockResolvedValueOnce(signed as any);
      (callSeller as jest.Mock).mockReset();
      (callSeller as jest.Mock).mockRejectedValueOnce(new Error('connection reset'));

      const result: any = await service.confirm(DID, 'p1', stampOf());

      expect(submit).toHaveBeenCalledWith(
        '/public/v1/submit/sign_raw_payload',
        '{"the":"request"}',
        stampOf(),
      );
      expect(prisma.walletPayment.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { status: 'refused', httpStatus: 0, txHash: null },
      });
      expect(result.note).toBe(
        'The site did not accept the payment. The signed authorization stays valid until it expires unless the site uses it.',
      );
      expect(result.response).toEqual({ status: 0, contentType: null, body: 'connection reset' });
    });

    it('a payment with a leave for Permit2 is signed twice, each request under its own stamp', async () => {
      const { service, submit } = build({
        payment: prepared({
          terms: {
            version: 2,
            accepted: {},
            maxTimeoutSeconds: 300,
            upto: { stored: true },
            permitRequest: '{"the":"leave"}',
          },
        }),
      });
      submit.mockResolvedValue(signed as any);
      (callSeller as jest.Mock).mockReset();
      (callSeller as jest.Mock).mockResolvedValueOnce({ status: 200, headers: {}, body: 'ok' });
      const second = stampOf();

      const result: any = await service.confirm(DID, 'p1', stampOf(), second);

      expect(submit.mock.calls).toEqual([
        ['/public/v1/submit/sign_raw_payload', '{"the":"request"}', stampOf()],
        ['/public/v1/submit/sign_raw_payload', '{"the":"leave"}', second],
      ]);
      expect(loadPlan).toHaveBeenCalledWith({ stored: true });
      expect((uptoHeader as jest.Mock).mock.calls[0][0]).toMatchObject({ scheme: 'upto' });
      expect((callSeller as jest.Mock).mock.calls[0][1].headers).toEqual({
        'payment-signature': 'upto',
      });
      expect(result.payment.status).toBe('paid');
      expect(result.note).toBeUndefined();
    });
  });

  it('the balance is USDC balanceOf on the configured RPC', async () => {
    const client = { readContract: jest.fn(async () => 3_000_000n) };
    const baseClient = jest
      .spyOn(relayerModule, 'baseClient')
      .mockImplementation(() => client as any);
    const service = new SelfAgentWalletService({} as any, {} as any, {} as any);

    expect(await service.balance(WALLET)).toBe(3_000_000n);
    expect(baseClient).toHaveBeenCalledWith('https://rpc.example');
    expect(client.readContract).toHaveBeenCalledWith({
      address: usdcAddress(),
      abi: relayerModule.USDC_ABI,
      functionName: 'balanceOf',
      args: [WALLET],
    });
    baseClient.mockRestore();
  });
});
