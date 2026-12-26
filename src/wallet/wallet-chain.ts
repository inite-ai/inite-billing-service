import type { PublicClient } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { USDC_ABI, baseClient } from '../adapters/crypto/x402/relayer';
import { X402_CHAIN, usdcAddress } from '../adapters/crypto/x402/protocol';

/**
 * What the wallet services read from Base: USDC balances and whether a
 * transfer authorization was used. Each read loads the RPC the admin
 * configured and asks it; nothing is cached and nothing is written.
 */

/** A client on the configured Base RPC. */
export async function walletChainClient(prisma: PrismaService): Promise<PublicClient> {
  const settings = await loadCryptoSettings(prisma);
  return baseClient(settings?.rpcUrls[X402_CHAIN]);
}

/** The USDC an address holds, in base units. */
export async function usdcBalanceOf(
  prisma: PrismaService,
  address: `0x${string}`,
): Promise<bigint> {
  const settings = await loadCryptoSettings(prisma);
  return baseClient(settings?.rpcUrls[X402_CHAIN]).readContract({
    address: usdcAddress(),
    abi: USDC_ABI,
    functionName: 'balanceOf',
    args: [address],
  });
}

/** Whether the chain has used an authorization, and the chain's own time. */
export async function authorizationState(
  prisma: PrismaService,
  from: `0x${string}`,
  nonce: `0x${string}`,
): Promise<{ used: boolean; now: Date }> {
  const settings = await loadCryptoSettings(prisma);
  const client = baseClient(settings?.rpcUrls[X402_CHAIN]);
  // One block for both answers: unused in it, and its time.
  const block = await client.getBlock({ blockTag: 'latest' });
  const used = await client.readContract({
    address: usdcAddress(),
    abi: USDC_ABI,
    functionName: 'authorizationState',
    args: [from, nonce],
    blockNumber: block.number,
  });
  return { used, now: new Date(Number(block.timestamp) * 1000) };
}
