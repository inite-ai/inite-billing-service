/**
 * Agent payments as billing recorded them, against Base: counts by ledger,
 * status and verdict, and the rows that disagree.
 *
 * READ-ONLY. It opens one database connection and sets it read-only before
 * the first query, so a write would be refused by Postgres; on chain it only
 * calls view functions. It changes no row and raises no operator item: the
 * scheduled check (src/wallet/agent-payments.sweeper.ts) does that, a batch
 * a minute. Run this to see everything at once, for example before and after
 * that check has gone through the rows recorded before it existed.
 *
 *   DATABASE_URL=postgresql://…  npm run wallet:chain-report
 *   … npm run wallet:chain-report -- --since 2026-10-01 > report.json
 *
 * The RPC is the one configured in the crypto rail's settings (admin), or
 * BASE_RPC_URL when set for this run. The output is JSON: ids, nonces,
 * addresses and amounts. No keys, no DIDs, no URLs.
 */
import { PrismaClient } from '@prisma/client';
import { loadCryptoSettings } from '../src/adapters/crypto/crypto-config';
import { X402_CHAIN, usdcAddress } from '../src/adapters/crypto/x402/protocol';
import { USDC_ABI, baseClient } from '../src/adapters/crypto/x402/relayer';
import { ReportRow, chainReport } from '../src/wallet/agent-payment-chain-report';
import { uptoNonceUsed } from '../src/wallet/upto-pay';

const PAGE = 500;

async function main() {
  const at = process.argv.indexOf('--since');
  const since = at > 0 ? new Date(process.argv[at + 1] ?? '') : new Date(0);
  if (Number.isNaN(since.getTime())) throw new Error('--since takes a date, e.g. 2026-10-01');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('connection_limit', '1');
  const prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  try {
    await prisma.$executeRawUnsafe('SET default_transaction_read_only = on');
    const settings = await loadCryptoSettings(prisma as any);
    const client = baseClient(process.env.BASE_RPC_URL || settings?.rpcUrls[X402_CHAIN]);

    // One block for the whole run: every answer is of the same moment.
    const block = await client.getBlock({ blockTag: 'latest' });
    const now = new Date(Number(block.timestamp) * 1000);
    const nonceState = async (row: ReportRow) => {
      const [exact, upto] = await Promise.all([
        client.readContract({
          address: usdcAddress(),
          abi: USDC_ABI,
          functionName: 'authorizationState',
          args: [row.payer as `0x${string}`, row.nonce as `0x${string}`],
          blockNumber: block.number,
        }),
        uptoNonceUsed(client, row.payer as `0x${string}`, row.nonce as `0x${string}`, block.number),
      ]);
      return { used: exact || upto, at: now };
    };

    async function* rows(): AsyncGenerator<ReportRow> {
      for (let cursor: string | undefined; ;) {
        const page = await prisma.walletAgentPayment.findMany({
          where: { createdAt: { gte: since }, agent: { kind: 'agent' } },
          orderBy: { id: 'asc' },
          take: PAGE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include: { agent: { select: { wallet: { select: { address: true } } } } },
        });
        for (const p of page) {
          yield { ...p, ledger: 'wallet_agent_payments', payer: p.agent.wallet.address };
        }
        if (page.length < PAGE) break;
        cursor = page[page.length - 1]!.id;
      }
      for (let cursor: string | undefined; ;) {
        const page = await prisma.walletPayment.findMany({
          where: { createdAt: { gte: since } },
          orderBy: { id: 'asc' },
          take: PAGE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include: { wallet: { select: { address: true } } },
        });
        for (const p of page) yield { ...p, ledger: 'wallet_payments', payer: p.wallet.address };
        if (page.length < PAGE) break;
        cursor = page[page.length - 1]!.id;
      }
    }

    const report = await chainReport(rows(), nonceState);
    // Only the fields of the report: a row's url, agent and wallet stay out.
    const mismatches = report.mismatches.map((m) => ({
      ledger: m.ledger,
      id: m.id,
      status: m.status,
      verdict: m.verdict,
      nonce: m.nonce,
      payer: m.payer,
      payTo: m.payTo,
      valueRaw: m.valueRaw,
      txHash: m.txHash,
    }));
    process.stdout.write(
      JSON.stringify({ ...report, block: block.number.toString(), since, mismatches }, null, 2) +
        '\n',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  process.stderr.write(`agent-payments-chain-report: ${error?.message ?? error}\n`);
  process.exit(1);
});
