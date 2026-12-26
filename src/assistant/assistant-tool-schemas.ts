import Anthropic from '@anthropic-ai/sdk';

/**
 * The read tools the assistant offers the model: every person's, and an
 * admin's after them. Data only; what a tool does is in
 * `assistant-read-tools.ts`, and the action tools come from the action
 * registry. A new list is built on each call.
 */
export function readToolSchemas(roles: string[]): Anthropic.Tool[] {
  const isAdmin = roles.includes('admin');

  const userTools: Anthropic.Tool[] = [
    {
      name: 'get_my_orders',
      description:
        'Get the current user orders with product details. Returns up to 20 recent orders.',
      input_schema: {
        type: 'object' as const,
        properties: {
          status: {
            type: 'string',
            description:
              'Optional filter by order status (created, paid, completed, refunded, cancelled)',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_my_subscriptions',
      description: 'Get the current user active subscriptions with product and price details.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
    {
      name: 'get_my_entitlements',
      description: 'Get the current user active entitlements (what they have access to).',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
    {
      name: 'get_catalog',
      description:
        'Get available products and prices in the catalog. Useful when user asks about what they can buy.',
      input_schema: {
        type: 'object' as const,
        properties: {
          serviceId: {
            type: 'string',
            description: 'Optional filter by service ID',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_my_referral_stats',
      description:
        'Get the current user referral/affiliate statistics, including referral count and commissions.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
    {
      name: 'recommend_products',
      description:
        'Get personalized next-best-offer recommendations for the current user based on their purchases, subscriptions and funnel activity. Each offer carries a structured reason (upgrade, cross_sell, abandoned, popular_with, top_seller) — write your own narrative from those reasons.',
      input_schema: {
        type: 'object' as const,
        properties: {
          limit: { type: 'number', description: 'Max offers (default 3)' },
        },
        required: [],
      },
    },
    {
      name: 'search_catalog',
      description:
        'Semantic search over the product catalog. Use when the user describes a need in their own words, e.g. "which plan fits me if I mostly need X".',
      input_schema: {
        type: 'object' as const,
        properties: {
          query: {
            type: 'string',
            description: 'Free-text description of what the user needs',
          },
          limit: {
            type: 'number',
            description: 'Max results (default 5)',
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'validate_promo_code',
      description:
        'Validate a promo code against a specific price: checks validity window, usage limits and computes the discount. Read-only — does not apply the code (promo codes are applied during checkout).',
      input_schema: {
        type: 'object' as const,
        properties: {
          code: { type: 'string', description: 'Promo code to validate' },
          priceId: {
            type: 'string',
            description: 'Price ID the code would apply to',
          },
        },
        required: ['code', 'priceId'],
      },
    },
  ];

  const adminTools: Anthropic.Tool[] = [
    {
      name: 'get_admin_stats',
      description:
        'Get admin dashboard statistics: total orders, revenue, active subscriptions, affiliates.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
    {
      name: 'search_orders',
      description:
        'Search and filter orders as admin. Supports exact filters (status, userId) and fuzzy free-text search via query.',
      input_schema: {
        type: 'object' as const,
        properties: {
          query: {
            type: 'string',
            description:
              'Optional fuzzy free-text search across user IDs, external IDs and product names',
          },
          status: {
            type: 'string',
            description: 'Filter by order status',
          },
          userId: {
            type: 'string',
            description: 'Filter by user ID',
          },
          page: {
            type: 'number',
            description: 'Page number (default 1)',
          },
          limit: {
            type: 'number',
            description: 'Items per page (default 20)',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_funnel_metrics',
      description:
        'Get conversion funnel metrics: stage counts, conversion rates, abandoned checkouts.',
      input_schema: {
        type: 'object' as const,
        properties: {
          serviceId: {
            type: 'string',
            description: 'Optional filter by service ID',
          },
          days: {
            type: 'number',
            description: 'Number of days to look back (default: all time)',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_abandoned_checkouts',
      description: 'Get list of abandoned checkout orders with details for follow-up.',
      input_schema: {
        type: 'object' as const,
        properties: {
          page: {
            type: 'number',
            description: 'Page number (default 1)',
          },
          limit: {
            type: 'number',
            description: 'Items per page (default 20)',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_services',
      description: 'Get all registered services.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
    {
      name: 'get_promo_codes',
      description: 'Get all promo codes with their usage details.',
      input_schema: {
        type: 'object' as const,
        properties: {},
        required: [],
      },
    },
  ];

  const baseTools = isAdmin ? [...userTools, ...adminTools] : userTools;
  return baseTools;
}
