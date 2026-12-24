import { CryptoAdminService } from '../src/crypto/crypto-admin.service';
import {
  DEFAULT_RPC_ALLOWED_HOSTS,
  parseCryptoSettings,
  rpcUrlAllowed,
} from '../src/adapters/crypto/crypto-config';
import { CHAINS, EVM_CHAIN_IDS } from '../src/adapters/crypto/chains';

/**
 * A node address is not free text.
 *
 * Billing believes what the configured node says about the chain (that a
 * transfer reached the wallet, a balance, a settlement) and calls it every
 * 30 seconds from inside the deployment. The settings took any `https://`
 * URL, so whoever could write them could point a network at a server of
 * their own: one that answers "paid", and that receives billing's requests.
 * A node address must now be on a list of node hosts, on write and on read.
 */

const WALLET = '0x1111111111111111111111111111111111111111';
const TUNNEL = 'https://0123456789abcdef-203-0-113-7.tunnel.example';

describe('rpcUrlAllowed', () => {
  const hosts = DEFAULT_RPC_ALLOWED_HOSTS;

  it('allows every built-in node, and a provider’s hosts under its suffix', () => {
    for (const chain of EVM_CHAIN_IDS) {
      expect(rpcUrlAllowed(CHAINS[chain].evm!.rpcUrl, hosts)).toBe(true);
    }
    expect(rpcUrlAllowed('https://api.mainnet-beta.solana.com', hosts)).toBe(true);
    expect(rpcUrlAllowed('https://base-mainnet.g.alchemy.com/v2/abc', hosts)).toBe(true);
    expect(rpcUrlAllowed('https://BASE-RPC.publicnode.com', hosts)).toBe(true);
  });

  it('refuses everything else', () => {
    for (const url of [
      TUNNEL,
      'https://publicnode.com.attacker.example',
      'https://attackerpublicnode.com',
      'https://alchemy.com.',
      'https://127.0.0.1',
      'https://[::1]',
      'https://169.254.169.254/latest',
      'https://localhost',
      'https://base-rpc.publicnode.com:8443',
      'https://user:pass@base-rpc.publicnode.com',
      'https://base-rpc.publicnode.com@attacker.example',
      'http://base-rpc.publicnode.com',
      'https://',
      'base-rpc.publicnode.com',
      '',
      null,
      undefined,
      42,
    ]) {
      expect({ url, allowed: rpcUrlAllowed(url, hosts) }).toEqual({ url, allowed: false });
    }
  });

  it('matches an exact entry exactly and a suffix entry only below it', () => {
    expect(rpcUrlAllowed('https://rpc.example.com', ['rpc.example.com'])).toBe(true);
    expect(rpcUrlAllowed('https://a.rpc.example.com', ['rpc.example.com'])).toBe(false);
    expect(rpcUrlAllowed('https://a.example.com', ['.example.com'])).toBe(true);
    expect(rpcUrlAllowed('https://example.com', ['.example.com'])).toBe(false);
    expect(rpcUrlAllowed('https://rpc.example.com', [])).toBe(false);
  });
});

describe('reading the settings', () => {
  it('does not use a stored node address that is off the list', () => {
    const settings = parseCryptoSettings({
      isActive: true,
      config: {
        wallets: { EVM: WALLET },
        rpcUrls: { ETH: TUNNEL, BASE: 'https://base-mainnet.g.alchemy.com/v2/k' },
        solanaRpcUrl: TUNNEL,
      },
    })!;
    expect(settings.rpcUrls).toEqual({ BASE: 'https://base-mainnet.g.alchemy.com/v2/k' });
    expect(settings.solanaRpcUrl).toBeUndefined();
    expect(settings.rpcAllowedHosts).toEqual([...DEFAULT_RPC_ALLOWED_HOSTS]);
  });

  it('uses the stored list in place of the default, and the default when it is not a list', () => {
    const own = parseCryptoSettings({
      isActive: true,
      config: {
        rpcAllowedHosts: ['Node.Example.com', 'not a host', '10.0.0.1', 7],
        rpcUrls: { ETH: 'https://node.example.com/eth', BASE: CHAINS.BASE.evm!.rpcUrl },
      },
    })!;
    expect(own.rpcAllowedHosts).toEqual(['node.example.com']);
    expect(own.rpcUrls).toEqual({ ETH: 'https://node.example.com/eth' });

    const broken = parseCryptoSettings({
      isActive: true,
      config: { rpcAllowedHosts: '*', rpcUrls: { ETH: TUNNEL } },
    })!;
    expect(broken.rpcAllowedHosts).toEqual([...DEFAULT_RPC_ALLOWED_HOSTS]);
    expect(broken.rpcUrls).toEqual({});
  });
});

describe('writing the settings', () => {
  let stored: Record<string, any>;
  let update: jest.Mock;
  let service: CryptoAdminService;

  beforeEach(() => {
    stored = { wallets: { EVM: WALLET }, rpcUrls: {} };
    update = jest.fn(async ({ data }: any) => {
      stored = data.config;
    });
    const prisma = {
      paymentProvider: {
        findUnique: jest.fn(async () => ({ id: 'p1', isActive: true, config: stored })),
        update,
      },
    };
    service = new CryptoAdminService(prisma as any, {} as any, {} as any);
    jest.spyOn(service, 'getSettings').mockResolvedValue({} as any);
  });

  it('refuses a node address off the list and stores nothing', async () => {
    for (const body of [
      { rpcUrls: { ETH: TUNNEL } },
      { rpcUrls: { BASE: TUNNEL } },
      { rpcUrls: { BASE: 'https://127.0.0.1' } },
      { solanaRpcUrl: TUNNEL },
    ]) {
      await expect(service.updateSettings(body as any)).rejects.toThrow(/allowed node host/);
    }
    expect(update).not.toHaveBeenCalled();
  });

  it('stores one that is on it, and removes it with null', async () => {
    await service.updateSettings({ rpcUrls: { BASE: 'https://base-mainnet.g.alchemy.com/v2/k' } });
    expect(stored.rpcUrls).toEqual({ BASE: 'https://base-mainnet.g.alchemy.com/v2/k' });
    await service.updateSettings({ rpcUrls: { BASE: null } });
    expect(stored.rpcUrls).toEqual({});
  });

  it('checks the address against the list sent with it', async () => {
    await service.updateSettings({
      rpcAllowedHosts: ['Node.Example.com'],
      rpcUrls: { ETH: 'https://node.example.com/eth' },
    });
    expect(stored.rpcAllowedHosts).toEqual(['node.example.com']);
    expect(stored.rpcUrls).toEqual({ ETH: 'https://node.example.com/eth' });

    // Narrowing the list drops a stored address it no longer covers.
    await service.updateSettings({ rpcAllowedHosts: null });
    expect(stored).not.toHaveProperty('rpcAllowedHosts');
    expect(stored.rpcUrls).toEqual({});
  });

  it('refuses a list entry that is not a host name', async () => {
    for (const entry of ['*', '10.0.0.1', 'localhost', 'https://node.example.com', '.com', '']) {
      await expect(service.updateSettings({ rpcAllowedHosts: [entry] })).rejects.toThrow(
        /not a host name/,
      );
    }
    await expect(
      service.updateSettings({ rpcAllowedHosts: Array(51).fill('node.example.com') }),
    ).rejects.toThrow(/at most 50/);
    expect(update).not.toHaveBeenCalled();
  });
});
