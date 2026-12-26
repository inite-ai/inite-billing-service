import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SelfAgentWalletService } from './self-agent-wallet.service';
import { annotated, cardResult, purchaseKey, registerWidget, text } from './wallet-mcp-tools';
import { addressQr, walletWidgetMeta } from './wallet-widget';

export interface SelfAgentWalletDeps {
  agentWallets: SelfAgentWalletService;
}

const SELF_INSTRUCTIONS =
  'Your own INITE wallet: USDC on Base that belongs to you, the agent. ' +
  '`wallet` opens it if needed and shows the address, balance and a top-up link to give a person. ' +
  '`pay` fetches a URL and, if it answers 402 (x402), pays at most maxAmount from the wallet. ' +
  'If INITE keeps your key, that is the whole payment; if you hold your own key, `pay` returns a ' +
  'Turnkey request to stamp with it, and `pay_confirm` sends the stamp.';

/** The wallet MCP for an agent on its own: its own wallet, opened on first use. */
export function selfAgentWalletServer(deps: SelfAgentWalletDeps, did: string): McpServer {
  const server = new McpServer(
    { name: 'inite-wallet', version: '1.1.0' },
    { instructions: SELF_INSTRUCTIONS },
  );
  const register = annotated(server);
  registerWidget(server);
  const fail = (error: any) => ({
    ...text({ message: error?.response?.message ?? error?.message ?? 'Failed' }),
    isError: true,
  });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return text(await fn());
    } catch (error) {
      return fail(error);
    }
  };
  const card = async () => {
    let o: any = await deps.agentWallets.overview(did);
    if (!o.wallet) o = await deps.agentWallets.open(did);
    return {
      address: o.wallet.address,
      balance: o.wallet.balance,
      custody: o.wallet.custody,
      network: o.wallet.network,
      asset: 'USDC',
      fundUrl: o.fundUrl,
      fund: o.fund,
      qrSvg: await addressQr(o.wallet.address),
      payments: o.payments,
    };
  };

  register(
    'wallet',
    {
      title: 'My wallet',
      description:
        'Your own INITE wallet (opened on first call): address on Base, USDC balance, who keeps the key, a top-up link for a person (QR, PIX), recent payments.',
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: walletWidgetMeta,
    },
    () => cardResult(card),
  );
  register(
    'pay',
    {
      title: 'Fetch a URL, paying with x402 if asked',
      description:
        'Request a URL. If the site answers 402 with x402 terms (USDC on Base), pay at most maxAmount from your wallet and return the site’s answer. With your own key, returns the request to stamp; then call pay_confirm.',
      inputSchema: {
        url: z.string().url().describe('https URL of the paid resource, e.g. a checkout’s x402Url'),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().max(100_000).optional(),
        operationKey: purchaseKey,
        maxAmount: z.string().describe('The most you agree to pay, in USDC, e.g. "15"'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) => run(() => deps.agentWallets.pay(did, args as any)),
  );
  register(
    'pay_confirm',
    {
      title: 'Send a payment you stamped',
      description:
        'For a wallet you own by your key: send the X-Stamp you made over the request `pay` returned.',
      inputSchema: {
        paymentId: z.string().uuid(),
        stamp: z
          .string()
          .max(4096)
          .describe('Turnkey X-Stamp value (ApiKeyStamper) over the exact request'),
        permitStamp: z
          .string()
          .max(4096)
          .optional()
          .describe('The X-Stamp over `permitRequest`, when `pay` returned one'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) =>
      run(() => deps.agentWallets.confirm(did, args.paymentId, args.stamp, args.permitStamp)),
  );
  register(
    'withdraw',
    {
      title: 'Send USDC out',
      description:
        'Send USDC from your wallet to a Base address. With an INITE-kept key it is sent at once; with your own key you get the request to stamp.',
      inputSchema: {
        to: z.string().describe('Base address, 0x…'),
        amount: z.string().describe('USDC, e.g. "5"'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) => run(() => deps.agentWallets.withdraw(did, args as any)),
  );
  return server;
}
