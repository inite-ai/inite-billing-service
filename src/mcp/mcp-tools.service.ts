import { Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import { CreditsService } from '../credits/credits.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { CatalogService } from '../catalog/catalog.service';
import { CheckoutService } from '../checkout/checkout.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { MAX_PREPARED_CHARGES, PreparedCharges } from './prepared-charges';

/**
 * Who is calling a tool.
 *
 * The same two identities the REST API already knows: a person holding a JWT,
 * or a product module holding its service key.
 */
export interface McpCaller {
  userId: string;
  isService: boolean;
  serviceId?: string;
  roles: string[];
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  /** Read-only tools are safe to retry and safe to call speculatively. */
  readOnly: boolean;
  /**
   * Offered to service keys only. Charging a customer's credits is the
   * product module's step after doing paid work; a person's own client
   * (Claude, say) has no work to charge for, and a directory connector
   * that moves value is not accepted.
   */
  serviceOnly?: boolean;
  handler: (args: Record<string, any>, caller: McpCaller) => Promise<unknown>;
}

/**
 * A user id is the caller's own unless the caller is a service.
 *
 * The same rule the REST controllers follow: a person acts for themselves
 * whatever the arguments say, and a module has to name the customer it is
 * acting for. An agent is very willing to pass a `user_id` it read somewhere,
 * so this is the boundary that matters most here.
 */
function resolveUserId(caller: McpCaller, requested?: string): string {
  if (!caller.isService) return caller.userId;
  if (!requested) {
    throw new Error('user_id is required when calling with a service key');
  }
  return requested;
}

/**
 * The tools this billing service offers an agent.
 *
 * Defined once, here. Both transports — the HTTP endpoint this service serves
 * and the stdio bridge that ships as a package — read this list, so there is no
 * second copy to drift.
 *
 * The set is chosen around one loop an agent actually runs: *may I do this
 * work* → do it → *charge for it*; and when the answer is no, *where does the
 * customer pay*. Everything else is catalogue and reporting around that.
 */
@Injectable()
export class McpToolsService {
  private readonly logger = new Logger(McpToolsService.name);

  constructor(
    private readonly credits: CreditsService,
    private readonly entitlements: EntitlementsService,
    private readonly catalog: CatalogService,
    private readonly checkout: CheckoutService,
    private readonly subscriptions: SubscriptionsService,
    @Optional() private readonly prepared?: PreparedCharges,
  ) {}

  /** The tools this caller is offered: everything for a service key, all but the service-only ones for a person. */
  listFor(caller: McpCaller): McpToolDefinition[] {
    return this.list().filter((tool) => caller.isService || !tool.serviceOnly);
  }

  list(): McpToolDefinition[] {
    return [...this.core(), ...(this.prepared?.enabled() ? this.preparedCharges() : [])];
  }

  /**
   * Charging several times as one decision: try the list, then commit it by
   * its hash (see prepared-charges.ts). Service keys only, like the single
   * charge, and only with MCP_PREPARED_CHARGES_ENABLED on.
   */
  private preparedCharges(): McpToolDefinition[] {
    const charges = z
      .array(
        z.object({
          user_id: z.string().describe('Customer id.'),
          amount: z.number().int().positive().optional().describe('Flat number of credits.'),
          feature_code: z
            .string()
            .optional()
            .describe('Metered feature to charge against, instead of a flat amount.'),
          units: z.number().positive().optional().describe('Units of the metered feature.'),
          description: z.string().optional().describe('What the customer is being charged for.'),
        }),
      )
      .min(1)
      .max(MAX_PREPARED_CHARGES);
    const serviceOf = (caller: McpCaller) => {
      if (!caller.isService) throw new Error('Charging is for service keys');
      return caller.serviceId;
    };
    return [
      {
        name: 'prepare_charges',
        title: 'Try a list of charges',
        description:
          'Runs a list of credit charges without making them and returns what each would do: whether it passes, what it costs, the balance it would leave. Charges for the same customer see the ones before them. When every charge passes, the answer has a hash; commit_charges with that hash makes them, all or none. Nothing is charged by this call.',
        readOnly: true,
        serviceOnly: true,
        inputSchema: {
          charges: charges.describe(
            `Up to ${MAX_PREPARED_CHARGES} charges, in the order they are to be made.`,
          ),
        },
        handler: async (args, caller) => this.prepared!.prepare(args.charges, serviceOf(caller)),
      },
      {
        name: 'commit_charges',
        title: 'Make the charges that were tried',
        description:
          'Makes the charges prepare_charges tried, in one transaction: every charge, or none. Send the same charges and the hash it returned. Refused as stale, with nothing charged, if a balance changed since or the charges differ. Repeating a committed list charges nothing and answers the same.',
        readOnly: false,
        serviceOnly: true,
        inputSchema: {
          charges: charges.describe(
            'The same charges, in the same order, as were sent to prepare_charges.',
          ),
          hash: z.string().describe('The hash prepare_charges returned.'),
        },
        handler: async (args, caller) =>
          this.prepared!.commit(args.charges, args.hash, serviceOf(caller)),
      },
    ];
  }

  private core(): McpToolDefinition[] {
    return [
      {
        name: 'check_entitlement',
        title: 'Check an entitlement',
        description:
          'Whether a customer currently holds a named entitlement. Returns granted=false rather than an error when they do not.',
        readOnly: true,
        inputSchema: {
          key: z.string().describe('Entitlement key, e.g. "access.pro"'),
          user_id: z
            .string()
            .optional()
            .describe('Customer id. Required with a service key; ignored for a user token.'),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          const held = await this.entitlements.getUserEntitlementsByUserId(
            userId,
            caller.isService ? caller.serviceId : undefined,
          );
          const match = held.find((e) => e.key === args.key && e.status === 'active');
          return {
            granted: Boolean(match),
            key: args.key,
            user_id: userId,
            expires_at: match?.expiresAt ?? null,
            source: match?.source ?? null,
          };
        },
      },
      {
        name: 'list_entitlements',
        title: 'List entitlements',
        description: 'Everything a customer is currently entitled to.',
        readOnly: true,
        inputSchema: {
          user_id: z.string().optional().describe('Customer id. Required with a service key.'),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          const held = await this.entitlements.getUserEntitlementsByUserId(
            userId,
            caller.isService ? caller.serviceId : undefined,
          );
          return { user_id: userId, entitlements: held };
        },
      },
      {
        name: 'get_credit_balance',
        title: 'Get credit balance',
        description:
          'How many credits a customer has left. Balances are per currency of account — one per service, plus the platform-wide one.',
        readOnly: true,
        inputSchema: {
          user_id: z.string().optional().describe('Customer id. Required with a service key.'),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          if (caller.isService && caller.serviceId) {
            const balance = await this.credits.getBalance(userId, caller.serviceId);
            return {
              user_id: userId,
              balance: balance.balance,
              total_granted: balance.totalGranted,
              total_used: balance.totalUsed,
            };
          }
          const balances = await this.credits.getUserBalances(userId);
          return {
            user_id: userId,
            balances: balances.map((b) => ({
              service_id: b.serviceId,
              balance: b.balance,
              total_granted: b.totalGranted,
              total_used: b.totalUsed,
            })),
          };
        },
      },
      {
        name: 'consume_credits',
        title: 'Charge credits',
        description:
          'Debits a customer for work done. The idempotency_key makes a retried call charge once. Returns success=false with the remaining balance when there are not enough credits, rather than failing the call.',
        readOnly: false,
        serviceOnly: true,
        inputSchema: {
          user_id: z.string().optional().describe('Customer id. Required with a service key.'),
          amount: z.number().int().positive().optional().describe('Flat number of credits.'),
          feature_code: z
            .string()
            .optional()
            .describe('Metered feature to charge against, instead of a flat amount.'),
          units: z.number().positive().optional().describe('Units of the metered feature.'),
          description: z.string().optional().describe('What the customer is being charged for.'),
          idempotency_key: z
            .string()
            .min(1)
            .max(180)
            .optional()
            .describe(
              'Repeat this on a retry, with the same charge, and the charge happens once. Up to 180 characters.',
            ),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          const serviceId = caller.isService ? caller.serviceId : undefined;
          const result = await this.credits.consume({
            userId,
            serviceId,
            amount: args.amount,
            featureCode: args.feature_code,
            units: args.units,
            description: args.description,
            idempotencyKey: args.idempotency_key
              ? await this.toolKey(userId, serviceId, args.idempotency_key)
              : undefined,
            metadata: { via: 'mcp' },
          });
          return {
            user_id: userId,
            success: result.success,
            remaining_balance: result.remainingBalance,
            error: result.error ?? null,
          };
        },
      },
      {
        name: 'list_catalog',
        title: 'List what is for sale',
        description:
          'Products and their prices. A service key sees its own catalogue; a user token sees everything on offer.',
        readOnly: true,
        inputSchema: {
          product_code: z.string().optional().describe('Narrow to one product.'),
        },
        handler: async (args, caller) => {
          const serviceId = caller.isService ? caller.serviceId : undefined;
          const [products, prices] = await Promise.all([
            this.catalog.getProducts(serviceId),
            this.catalog.getPrices(args.product_code, serviceId),
          ]);
          return { products, prices };
        },
      },
      {
        name: 'create_checkout_session',
        title: 'Open a checkout',
        description:
          'Starts a purchase and returns the URL of the hosted checkout page, where the customer reviews and pays. This call charges nothing.',
        readOnly: false,
        inputSchema: {
          price_code: z.string().describe('Which price to sell.'),
          mode: z.enum(['PAYMENT', 'SUBSCRIPTION']).describe('One-off or recurring.'),
          user_id: z.string().optional().describe('Customer id. Required with a service key.'),
          success_url: z.string().optional(),
          error_url: z.string().optional(),
          idempotency_key: z
            .string()
            .optional()
            .describe('Repeat this on a retry and one session is created, not two.'),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          return this.checkout.createSession(
            userId,
            {
              priceCode: args.price_code,
              mode: args.mode,
              successUrl: args.success_url,
              errorUrl: args.error_url,
            } as any,
            args.idempotency_key,
            undefined,
            caller.isService ? caller.serviceId : undefined,
          );
        },
      },
      {
        name: 'list_subscriptions',
        title: 'List subscriptions',
        description: 'A customer’s subscriptions and where each one is in its lifecycle.',
        readOnly: true,
        inputSchema: {
          user_id: z.string().optional().describe('Customer id. Required with a service key.'),
        },
        handler: async (args, caller) => {
          const userId = resolveUserId(caller, args.user_id);
          const subs = await this.subscriptions.getUserSubscriptions(
            userId,
            caller.isService ? caller.serviceId : undefined,
          );
          return { user_id: userId, subscriptions: subs };
        },
      },
    ];
  }

  /**
   * Run a tool and shape the result the way MCP expects.
   *
   * A failure comes back as tool content with `isError`, not as a protocol
   * error: the model is supposed to read it and decide what to do — open a
   * checkout, ask the user, give up — and a JSON-RPC error would just abort the
   * turn. Unexpected failures are logged here and reported without their
   * internals.
   */
  async call(name: string, args: Record<string, any>, caller: McpCaller) {
    // listFor, not list: a service-only tool is as absent for a person
    // calling it by name as it is from their tool list.
    const tool = this.listFor(caller).find((t) => t.name === name);
    if (!tool) {
      return this.errorResult(`No such tool: ${name}`);
    }

    try {
      const result = await tool.handler(args ?? {}, caller);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result as Record<string, unknown>,
      };
    } catch (error: any) {
      const message = error?.response?.message ?? error?.message ?? 'Tool failed';
      this.logger.warn(`MCP tool ${name} failed for ${caller.userId}: ${message}`);
      return this.errorResult(message);
    }
  }

  /**
   * The ledger key for a key a tool caller chose. A key is the caller's own:
   * it is kept apart per service (and from a person's own calls), so the same
   * words sent by two services for one customer are two charges, not a replay
   * of each other. A charge made under the bare key before keys were kept
   * apart, on this same balance, still answers its retry.
   */
  private async toolKey(
    userId: string,
    serviceId: string | undefined,
    key: string,
  ): Promise<string> {
    const before = await this.credits.chargeByKey(userId, key, { serviceId });
    return before ? key : `tool:${serviceId ?? 'user'}:${key}`;
  }

  private errorResult(message: string) {
    return {
      content: [{ type: 'text' as const, text: message }],
      isError: true,
    };
  }
}
