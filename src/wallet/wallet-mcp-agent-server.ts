import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AgentContext } from './wallet-agents.service';
import { AgentPaymentsService, PaymentRefused } from './agent-payments.service';
import { SelfAgentWalletService } from './self-agent-wallet.service';
import { annotated, cardResult, purchaseKey, registerWidget, text } from './wallet-mcp-tools';
import { addressQr, walletWidgetMeta } from './wallet-widget';

export interface AgentWalletDeps {
  payments: AgentPaymentsService;
  agentWallets: SelfAgentWalletService;
}

const INSTRUCTIONS =
  'The INITE wallet of the person you act for: their own USDC on Base. ' +
  'Use `pay` to fetch a URL that may cost money: if the site answers 402 (x402), the wallet pays it ' +
  'within maxAmount and the limits the person set, and you get the site’s answer. ' +
  '`wallet_balance` shows the balance and what is left of the limits. ' +
  'If the agent is not approved yet, tell the person to approve it in their INITE account.';

export function agentWalletServer(deps: AgentWalletDeps, context: AgentContext): McpServer {
  const server = new McpServer(
    { name: 'inite-wallet', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );
  const register = annotated(server);
  const runCard = (fn: () => Promise<Record<string, unknown>>) => cardResult(fn);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return text(await fn());
    } catch (error: any) {
      const body =
        error instanceof PaymentRefused
          ? { paid: null, reason: error.reason, message: error.message, ...error.extra }
          : { paid: null, message: error?.response?.message ?? error?.message ?? 'Failed' };
      return { ...text(body), isError: true };
    }
  };

  registerWidget(server);
  const card = async () => {
    const b: any = await deps.payments.balance(context);
    const history = await deps.payments.history(context).catch(() => []);
    return {
      ...b,
      qrSvg: await addressQr(b.address),
      // The person tops up in their INITE ID account, or on the public page.
      fundUrl: b.address ? deps.agentWallets.fundUrl(b.address) : null,
      limits: b.limits
        ? `Limits: ${b.limits.perPayment} a payment · ${b.limits.daily} a day · ${b.limits.monthly} a month`
        : null,
      payments: history.map((p: any) => ({ ...p, currency: 'USDC' })),
    };
  };
  register(
    'wallet_balance',
    {
      title: 'Wallet balance and limits',
      description:
        'USDC balance of the person’s INITE wallet, this agent’s limits, and how much of today’s and this month’s limit is left.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: walletWidgetMeta,
    },
    () => runCard(card),
  );
  register(
    'wallet_address',
    {
      title: 'Wallet address',
      description:
        'The wallet’s address on Base, for the person to top it up with USDC. Only USDC on Base can be sent there.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: walletWidgetMeta,
    },
    () => runCard(card),
  );
  register(
    'pay',
    {
      title: 'Fetch a URL, paying with x402 if asked',
      description:
        'Request a URL. If the site answers 402 with x402 terms (USDC on Base), pay at most maxAmount from the wallet, within this agent’s limits, and return the site’s answer. Without a 402 nothing is paid. Pass operationKey so that a repeat of the same request does not pay again.',
      inputSchema: {
        url: z.string().url().describe('https URL of the paid resource'),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
        headers: z.record(z.string(), z.string()).optional().describe('Extra request headers'),
        body: z.string().max(100_000).optional().describe('Request body, e.g. JSON text'),
        maxAmount: z.string().describe('The most you agree to pay, in USDC, e.g. "1.50"'),
        operationKey: purchaseKey,
        payeeDid: z
          .string()
          .max(500)
          .optional()
          .describe(
            'When you are paying another agent: its DID (did:web:…). Nothing is paid unless the address the site asks for is one that DID published.',
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (args) => run(() => deps.payments.pay(context, args as any)),
  );
  register(
    'sign_tool_payment',
    {
      title: 'Sign the payment for an MCP tool call',
      description:
        'For a paid tool on another MCP server. Call the tool first; if it is refused with x402 payment terms (a result with isError whose structuredContent has x402Version and accepts, or an error -32402 whose data.accepts has an x402 entry), pass those terms here. The wallet checks them against this agent’s limits and signs. You get `meta`: merge it into the tool call’s params._meta and send the call again yourself. Nothing is paid until that server settles it.',
      inputSchema: {
        server: z.string().url().describe('The MCP server’s https URL'),
        tool: z.string().max(200).describe('The tool’s name'),
        arguments: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('The arguments you will call the tool with, exactly'),
        paymentRequired: z
          .record(z.string(), z.unknown())
          .describe('The payment terms the server answered with'),
        maxAmount: z.string().describe('The most you agree to pay, in USDC, e.g. "0.05"'),
        operationKey: z
          .string()
          .min(16)
          .max(128)
          .describe(
            'A new key for this call: 16 to 128 letters, digits, hyphens or underscores, e.g. a UUID. The same key with the same call signs the same payment again.',
          ),
        payeeDid: z
          .string()
          .max(500)
          .optional()
          .describe(
            'When the tool is another agent’s: its DID. Nothing is signed unless the address in the terms is one that DID published.',
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) => run(() => deps.payments.signToolPayment(context, args as any)),
  );
  register(
    'payments',
    {
      title: 'Payments made',
      description: 'This agent’s recent payments from the wallet.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () => run(() => deps.payments.history(context)),
  );
  return server;
}
