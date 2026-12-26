jest.mock('../src/adapters/crypto/x402/relayer', () => ({
  ...jest.requireActual('../src/adapters/crypto/x402/relayer'),
  baseClient: jest.fn(() => ({ getBalance: jest.fn(async () => 1_500_000_000_000_000n) })),
}));

import { CryptoAdminService } from '../src/crypto/crypto-admin.service';

/**
 * The admin side of the crypto rail, as it behaves today: what the settings
 * page is shown (secrets masked), what an update may store and what it is
 * refused for, and the two lists. Written before the service was split into
 * parts, so the split can be held to it.
 */
const WALLET = '0x1111111111111111111111111111111111111111';
const RELAYER = '0x2222222222222222222222222222222222222222';
const CALLS = '0x3333333333333333333333333333333333333333';

function build(provider: any) {
  let row = provider;
  const prisma: any = {
    paymentProvider: {
      findUnique: jest.fn(async () => row),
      update: jest.fn(async ({ data }: any) => {
        row = { ...row, ...data };
        return row;
      }),
      create: jest.fn(async ({ data }: any) => {
        row = { id: 'p-new', ...data };
        return row;
      }),
    },
    cryptoInvoice: { count: jest.fn(async () => 3), findMany: jest.fn(async () => []) },
    cryptoTransfer: { count: jest.fn(async () => 2), findMany: jest.fn(async () => []) },
    paymentIntent: { findMany: jest.fn(async () => []) },
    price: { findMany: jest.fn(async () => [{ currency: 'rub' }, { currency: 'USD' }]) },
    fxRate: { findUnique: jest.fn(async () => ({ fetchedAt: new Date('2026-12-01T00:00:00Z') })) },
    wallet: { count: jest.fn(async () => 7) },
    // No Turnkey key has been made yet.
    x402RelayerKey: { findFirst: jest.fn(async () => null) },
  };
  const fx = {
    quote: jest.fn(async (currency: string) => {
      if (currency === 'BRL') throw new Error('no rate');
      return { perUsd: { toString: () => '92.5' }, source: 'cbr', publishedAt: 'yesterday' };
    }),
    refresh: jest.fn(),
  };
  const orchestrator: any = { getAdapter: jest.fn(() => ({ fx })) };
  const watcher: any = {
    lastStatus: jest.fn(() => [{ chain: 'BASE', ok: true }]),
    poll: jest.fn(),
  };
  const service = new CryptoAdminService(prisma, orchestrator, watcher);
  return { service, prisma, fx, row: () => row };
}

describe('crypto admin: reading the settings', () => {
  it('shows secrets by their last characters only, and the state of each network', async () => {
    const { service } = build({
      id: 'p1',
      isActive: true,
      config: {
        wallets: { EVM: WALLET },
        etherscanApiKey: 'ABCDEFGH1234',
        trongridApiKey: 'abc',
        webhookSecret: '',
        fixedRates: { BRL: '5.4' },
        x402: { relayerAddress: RELAYER, organizationId: 'org-1' },
      },
    });

    const settings = await service.getSettings();

    expect(settings.provider).toEqual({ id: 'p1', isActive: true, exists: true });
    expect(settings.secrets).toEqual({
      etherscanApiKey: '••••1234',
      trongridApiKey: '••••',
      toncenterApiKey: null,
      webhookSecret: null,
    });
    expect(JSON.stringify(settings)).not.toContain('ABCDEFGH');
    expect(settings.evmWallet).toBe(WALLET);
    const base = settings.chains.find((c) => c.chain === 'BASE')!;
    expect(base).toMatchObject({
      evm: true,
      effectiveWallet: WALLET,
      wallet: null,
      walletValid: null,
      watchable: true,
      payable: true,
      poll: { chain: 'BASE', ok: true },
    });
    const tron = settings.chains.find((c) => c.chain === 'TRON')!;
    expect(tron).toMatchObject({ evm: false, effectiveWallet: null, payable: false, poll: null });
    expect(settings.liveInvoices).toBe(3);
    expect(settings.unmatchedTransfers).toBe(2);
  });

  it('lists the rate of every priced or pinned currency that is not a dollar', async () => {
    const { service } = build({
      id: 'p1',
      isActive: true,
      config: { wallets: { EVM: WALLET }, fixedRates: { BRL: '5.4' }, fxMarkupPercent: 2 },
    });

    const { fx } = await service.getSettings();

    expect(fx.markupPercent).toBe(2);
    expect(fx.fixedRates).toEqual({ BRL: '5.4' });
    expect(fx.rates).toEqual([
      {
        currency: 'BRL',
        perUsd: null,
        source: null,
        publishedAt: null,
        fetchedAt: new Date('2026-12-01T00:00:00Z'),
        pinned: '5.4',
        available: false,
      },
      {
        currency: 'RUB',
        perUsd: '92.5',
        source: 'cbr',
        publishedAt: 'yesterday',
        fetchedAt: new Date('2026-12-01T00:00:00Z'),
        pinned: null,
        available: true,
      },
    ]);
  });

  it('describes x402: what is missing, the policies, the fee wallet balance', async () => {
    const { service } = build({
      id: 'p1',
      isActive: true,
      config: {
        wallets: { EVM: WALLET },
        x402: { relayerAddress: RELAYER, organizationId: 'org-1', turnkeyUserId: 'user-1' },
      },
    });

    const { x402 } = await service.getSettings();

    expect(x402).toMatchObject({
      organizationId: 'org-1',
      relayerAddress: RELAYER,
      turnkeyUserId: 'user-1',
      callsAddress: null,
      apiPublicKey: null,
      wallet: WALLET,
      ready: false,
      missing: ['key'],
      relayerBalanceWei: '1500000000000000',
      wallets: 7,
    });
    expect(JSON.parse(x402.policy!)).toBeDefined();
    expect(JSON.parse(x402.uptoPolicy!)).toBeDefined();
    expect(JSON.parse(x402.walletsPolicy)).toBeDefined();
  });

  it('with no provider row: nothing configured, everything missing, no policy to paste', async () => {
    const { service } = build(null);

    const settings = await service.getSettings();

    expect(settings.provider).toEqual({ id: null, isActive: false, exists: false });
    expect(settings.x402.missing).toEqual([
      'railOff',
      'wallet',
      'organizationId',
      'relayerAddress',
      'key',
    ]);
    expect(settings.x402.policy).toBeNull();
    expect(settings.x402.relayerBalanceWei).toBeNull();
  });
});

describe('crypto admin: writing the settings', () => {
  const stored = () => ({
    id: 'p1',
    isActive: true,
    config: {
      wallets: { EVM: WALLET },
      etherscanApiKey: 'old-key',
      fixedRates: { BRL: '5.4', bad: '1' },
      x402: { organizationId: 'org-1' },
    },
  });

  const refused = async (update: any, message: string | RegExp, provider: any = stored()) => {
    const { service, prisma } = build(provider);
    await expect(service.updateSettings(update)).rejects.toThrow(message);
    expect(prisma.paymentProvider.update).not.toHaveBeenCalled();
    expect(prisma.paymentProvider.create).not.toHaveBeenCalled();
  };

  it('merges an update over what is stored and writes the result', async () => {
    const { service, prisma } = build(stored());
    jest.spyOn(service, 'getSettings').mockResolvedValue('shown' as any);

    const result = await service.updateSettings({
      isActive: false,
      expiryMinutes: 30,
      lateGraceHours: 48,
      etherscanApiKey: '  new-key  ',
      trongridApiKey: null,
      webhookSecret: 'whsec',
      fxMarkupPercent: 1.5,
      fixedRates: { rub: '92,5', BRL: null, ars: 1200 },
      x402: {
        organizationId: null,
        relayerAddress: ` ${RELAYER} `,
        turnkeyUserId: 'user-1',
        callsAddress: CALLS,
      },
    });

    expect(result).toBe('shown');
    expect(prisma.paymentProvider.update).toHaveBeenCalledTimes(1);
    expect(prisma.paymentProvider.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: {
        isActive: false,
        config: {
          wallets: { EVM: WALLET },
          etherscanApiKey: 'new-key',
          webhookSecret: 'whsec',
          expiryMinutes: 30,
          lateGraceHours: 48,
          fxMarkupPercent: 1.5,
          fixedRates: { RUB: '92.5', ARS: '1200' },
          x402: { relayerAddress: RELAYER, turnkeyUserId: 'user-1', callsAddress: CALLS },
        },
      },
    });
  });

  it('a field left out keeps its value, and isActive is not written unless given', async () => {
    const { service, prisma } = build(stored());
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);

    await service.updateSettings({ expiryMinutes: 15 });

    expect(prisma.paymentProvider.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { config: { ...stored().config, expiryMinutes: 15 } },
    });
  });

  it('creates the provider, switched off, when there is none yet', async () => {
    const { service, prisma } = build(null);
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);

    await service.updateSettings({ wallets: { EVM: WALLET } as any });

    expect(prisma.paymentProvider.create).toHaveBeenCalledWith({
      data: {
        code: 'CRYPTO',
        name: 'Crypto (stablecoins)',
        isActive: false,
        supportedModes: ['PAYMENT'],
        currencies: ['USD'],
        countries: ['GLOBAL'],
        config: { expiryMinutes: 60, lateGraceHours: 24, wallets: { EVM: WALLET } },
      },
    });
  });

  it('removes a wallet given as null or empty, and refuses a bad address or network', async () => {
    const { service, prisma } = build({ ...stored(), isActive: false });
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);
    await service.updateSettings({ wallets: { EVM: null } as any });
    expect(prisma.paymentProvider.update.mock.calls[0][0].data.config.wallets).toEqual({});

    await refused(
      { wallets: { EVM: 'not-an-address' } as any },
      'not-an-address is not a valid EVM (0x…) address',
    );
    await refused({ wallets: { TRON: WALLET } }, /is not a valid .* address/);
    await refused({ wallets: { DOGE: WALLET } as any }, 'Unknown network: DOGE');
  });

  it.each([
    [{ expiryMinutes: 5 }, 'The payment window must be between 10 minutes and 24 hours'],
    [{ expiryMinutes: 30.5 }, 'The payment window must be between 10 minutes and 24 hours'],
    [{ expiryMinutes: 24 * 60 + 1 }, 'The payment window must be between 10 minutes and 24 hours'],
    [{ lateGraceHours: 0 }, 'The grace period for late payments must be between 1 hour and 7 days'],
    [
      { lateGraceHours: 169 },
      'The grace period for late payments must be between 1 hour and 7 days',
    ],
    [{ fxMarkupPercent: -1 }, 'The markup must be between 0 and 20%'],
    [{ fxMarkupPercent: 21 }, 'The markup must be between 0 and 20%'],
    [{ fxMarkupPercent: 'x' as any }, 'The markup must be between 0 and 20%'],
    [{ fixedRates: { RUBLE: '90' } }, 'RUBLE is not a currency code'],
    [{ fixedRates: { usd: '1' } }, 'USD is already a dollar; it needs no rate'],
    [{ fixedRates: { USDT: '1' } }, 'USDT is not a currency code'],
    [
      { fixedRates: { RUB: '0' } },
      'The rate for RUB must be a positive number of RUB per US dollar',
    ],
    [
      { fixedRates: { RUB: '-3' } },
      'The rate for RUB must be a positive number of RUB per US dollar',
    ],
    [
      { fixedRates: { RUB: 'ninety' } },
      'The rate for RUB must be a positive number of RUB per US dollar',
    ],
    [{ x402: { relayerAddress: '0x123' } }, '0x123 is not a valid 0x address'],
    [{ x402: { callsAddress: 'nope' } }, 'nope is not a valid 0x address'],
    [{ x402: { organizationId: 'has spaces' } }, 'The Turnkey organization id looks wrong'],
    [{ x402: { turnkeyUserId: 'a/b' } }, 'The Turnkey user id looks wrong'],
    [
      { x402: { callsAddress: WALLET } },
      'The address for MCP tool calls must not be a wallet invoices are paid to',
    ],
    [
      { rpcAllowedHosts: 'node.example.com' as any },
      'The allowed node hosts must be a list of at most 50 host names',
    ],
    [{ rpcAllowedHosts: ['not a host'] }, /is not a host name/],
  ])('refuses %j', async (update, message) => {
    await refused(update as any, message);
  });

  it('refuses to turn the rail on with no wallet it can watch', async () => {
    const empty = { id: 'p1', isActive: false, config: {} };
    await refused(
      { isActive: true },
      'Add at least one wallet the rail can watch before turning crypto payments on ',
      empty,
    );
    // Staying on counts too: removing the last wallet of an active rail is refused.
    await refused(
      { wallets: { EVM: null } as any },
      'Add at least one wallet the rail can watch before turning crypto payments on ',
    );
  });

  it('drops stored pinned rates whose key is not a currency code', async () => {
    const { service, prisma } = build(stored());
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);

    await service.updateSettings({ fixedRates: {} });

    expect(prisma.paymentProvider.update.mock.calls[0][0].data.config.fixedRates).toEqual({
      BRL: '5.4',
    });
  });

  it('clears the Solana node with null and stores an allowed one', async () => {
    const { service, prisma } = build({
      ...stored(),
      config: { ...stored().config, solanaRpcUrl: 'https://old.example.com' },
    });
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);

    await service.updateSettings({ solanaRpcUrl: null });
    expect(prisma.paymentProvider.update.mock.calls[0][0].data.config.solanaRpcUrl).toBeUndefined();

    await service.updateSettings({
      rpcAllowedHosts: ['Node.Example.com', 'node.example.com'],
      solanaRpcUrl: 'https://node.example.com/sol',
    });
    const config = prisma.paymentProvider.update.mock.calls[1][0].data.config;
    expect(config.rpcAllowedHosts).toEqual(['node.example.com']);
    expect(config.solanaRpcUrl).toBe('https://node.example.com/sol');

    await service.updateSettings({ rpcAllowedHosts: null });
    expect(
      prisma.paymentProvider.update.mock.calls[2][0].data.config.rpcAllowedHosts,
    ).toBeUndefined();
  });
});

describe('crypto admin: the lists', () => {
  const at = new Date('2026-12-20T10:00:00Z');

  it('invoices carry their intent and order, amounts in token units', async () => {
    const { service, prisma } = build({ id: 'p1', isActive: true, config: {} });
    prisma.cryptoInvoice.findMany.mockResolvedValue([
      {
        id: 'row-1',
        invoiceId: 'inv-1',
        chain: 'BASE',
        token: 'USDC',
        receiverAddress: WALLET,
        amountRaw: '20000123',
        baseAmountRaw: '20000000',
        decimals: 6,
        status: 'paid',
        expiresAt: at,
        txHash: '0xabc',
        confirmations: 12,
        paidAt: at,
        createdAt: at,
      },
      {
        id: 'row-2',
        invoiceId: 'inv-2',
        chain: 'TRON',
        token: 'USDT',
        receiverAddress: 'T-addr',
        amountRaw: '5000000',
        baseAmountRaw: '5000000',
        decimals: 6,
        status: 'awaiting',
        expiresAt: at,
        txHash: null,
        confirmations: 0,
        paidAt: null,
        createdAt: at,
      },
    ]);
    prisma.paymentIntent.findMany.mockResolvedValue([
      {
        id: 'pi-1',
        providerIntentId: 'inv-1',
        status: 'paid',
        order: {
          id: 'o-1',
          status: 'paid',
          userId: 'u-1',
          amount: '20.0000',
          currency: 'USD',
          price: { product: { name: 'Pro' } },
        },
      },
    ]);

    const list = await service.listInvoices({ status: 'paid', limit: 5000 });

    expect(prisma.cryptoInvoice.findMany).toHaveBeenCalledWith({
      where: { status: 'paid' },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    expect(prisma.paymentIntent.findMany).toHaveBeenCalledWith({
      where: { providerIntentId: { in: ['inv-1', 'inv-2'] }, rail: 'CRYPTO' },
      include: { order: { include: { price: { include: { product: true } } } } },
    });
    expect(list[0]).toMatchObject({
      id: 'row-1',
      invoiceId: 'inv-1',
      amount: '20.000123',
      baseAmount: '20',
      status: 'paid',
      txHash: '0xabc',
      confirmations: 12,
      intent: { id: 'pi-1', status: 'paid' },
      order: {
        id: 'o-1',
        status: 'paid',
        userId: 'u-1',
        amount: '20.0000',
        currency: 'USD',
        product: 'Pro',
      },
    });
    expect(list[0].txUrl).toContain('0xabc');
    expect(list[0].requiredConfirmations).toBeGreaterThan(0);
    expect(list[1]).toMatchObject({ txUrl: null, intent: null, order: null, amount: '5' });
  });

  it('invoices: every status and fifty rows unless asked, at least one row', async () => {
    const { service, prisma } = build({ id: 'p1', isActive: true, config: {} });

    await service.listInvoices({});
    await service.listInvoices({ limit: 0 });

    expect(prisma.cryptoInvoice.findMany.mock.calls[0][0]).toMatchObject({ where: {}, take: 50 });
    expect(prisma.cryptoInvoice.findMany.mock.calls[1][0]).toMatchObject({ take: 1 });
  });

  it('transfers default to the unmatched ones and carry the suggested invoice', async () => {
    const { service, prisma } = build({ id: 'p1', isActive: true, config: {} });
    prisma.cryptoTransfer.findMany.mockResolvedValue([
      {
        id: 't-1',
        chain: 'BASE',
        token: 'USDC',
        txHash: '0xdef',
        fromAddress: RELAYER,
        toAddress: WALLET,
        amountRaw: '1500000',
        decimals: 6,
        confirmations: 3,
        isFinal: true,
        source: 'watcher',
        status: 'unmatched',
        note: null,
        resolvedBy: null,
        blockTime: at,
        createdAt: at,
        invoice: null,
        suggestedInvoiceId: 'row-9',
      },
      {
        id: 't-2',
        chain: 'BASE',
        token: 'USDC',
        txHash: '0x123',
        fromAddress: RELAYER,
        toAddress: WALLET,
        amountRaw: '2000000',
        decimals: 6,
        confirmations: 3,
        isFinal: false,
        source: 'webhook',
        status: 'unmatched',
        note: 'n',
        resolvedBy: 'admin-1',
        blockTime: null,
        createdAt: at,
        invoice: { id: 'row-3', invoiceId: 'inv-3', status: 'paid', amountRaw: '1' },
        suggestedInvoiceId: null,
      },
    ]);
    prisma.cryptoInvoice.findMany.mockResolvedValue([
      {
        id: 'row-9',
        invoiceId: 'inv-9',
        amountRaw: '1500001',
        decimals: 6,
        status: 'awaiting',
        createdAt: at,
      },
    ]);

    const list = await service.listTransfers({});

    expect(prisma.cryptoTransfer.findMany).toHaveBeenCalledWith({
      where: { status: 'unmatched' },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { invoice: true },
    });
    expect(prisma.cryptoInvoice.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-9'] } },
    });
    expect(list[0]).toMatchObject({
      id: 't-1',
      from: RELAYER,
      to: WALLET,
      amount: '1.5',
      isFinal: true,
      source: 'watcher',
      invoice: null,
      suggestion: {
        id: 'row-9',
        invoiceId: 'inv-9',
        amount: '1.500001',
        status: 'awaiting',
        createdAt: at,
      },
    });
    expect(list[0].txUrl).toContain('0xdef');
    expect(list[1]).toMatchObject({
      note: 'n',
      resolvedBy: 'admin-1',
      invoice: { id: 'row-3', invoiceId: 'inv-3', status: 'paid' },
      suggestion: null,
    });
    expect(list[1].invoice).toEqual({ id: 'row-3', invoiceId: 'inv-3', status: 'paid' });

    await service.listTransfers({ status: 'ignored', limit: 999 });
    expect(prisma.cryptoTransfer.findMany.mock.calls[1][0]).toMatchObject({
      where: { status: 'ignored' },
      take: 200,
    });
  });
});
