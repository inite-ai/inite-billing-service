/**
 * Source of truth for the docs sidebar, landing index, and prev/next pager.
 *
 * Adding a docs page:
 * 1. Add an entry here (slug = the route segment under `/docs/`).
 * 2. Drop a `frontend/app/docs/<slug>/page.mdx`.
 * 3. Sidebar, landing cards, pager, and sitemap pick it up.
 */
export interface DocPage {
  slug: string
  title: string
  /** Short description shown on the docs landing card. */
  description: string
}

export interface DocGroup {
  heading: string
  pages: DocPage[]
}

export const DOCS_GROUPS: DocGroup[] = [
  {
    heading: 'Start here',
    pages: [
      {
        slug: 'concepts',
        title: 'Core concepts',
        description:
          'The mental model — services, products, prices, orders, entitlements, credits, and the orchestrator.',
      },
      {
        slug: 'getting-started',
        title: 'Getting started',
        description: 'Local setup, environment variables, migrations, and running the test suite.',
      },
    ],
  },
  {
    heading: 'Guides',
    pages: [
      {
        slug: 'quickstart',
        title: 'Sell your first subscription',
        description: 'End-to-end: from a product and price to a paid subscription and a live entitlement.',
      },
      {
        slug: 'metering-credits',
        title: 'Meter AI usage with credits',
        description: 'Charge per token/request with model-tier rates and quotas, from your module.',
      },
      {
        slug: 'crypto',
        title: 'Accept stablecoins',
        description: 'USDT/USDC on TRON, TON, Ethereum and Solana, straight to your wallets — recognised by amount.',
      },
      {
        slug: 'entitlements',
        title: 'Gate access with entitlements',
        description: 'Grant on payment, check from your module, and revoke on refund or expiry.',
      },
      {
        slug: 'webhooks',
        title: 'Receive billing events',
        description: 'Subscribe to billing.* events — payloads, delivery guarantees, and idempotency.',
      },
      {
        slug: 'going-live',
        title: 'Go to production',
        description: 'Configure a payment provider, set your webhook URL, flip feature flags, and test.',
      },
    ],
  },
  {
    heading: 'Reference',
    pages: [
      {
        slug: 'architecture',
        title: 'Architecture',
        description: 'Module map, the payment state machine, event flows, and the data model.',
      },
      {
        slug: 'api',
        title: 'API reference',
        description: 'REST surface, auth (JWT / service API keys), webhooks, and examples.',
      },
      {
        slug: 'problems',
        title: 'Errors: problem details',
        description: 'Every error is an RFC 9457 problem document: the members, the codes, what is left as it was.',
      },
    ],
  },
  {
    heading: 'AI',
    pages: [
      {
        slug: 'ai-features',
        title: 'AI features',
        description: 'The assistant, confirm-gated action layer, outreach, metering, search and insights.',
      },
      {
        slug: 'mcp',
        title: 'Billing tools for agents (MCP)',
        description: 'Check entitlements, charge credits and open a checkout from inside an agent, over MCP.',
      },
      {
        slug: 'wallet',
        title: 'Agents pay: x402 and the INITE wallet',
        description: 'Get paid by AI agents over x402, and let people’s agents pay from their own wallet within limits.',
      },
      {
        slug: 'mcp-gateway',
        title: 'Charge for your MCP server',
        description: 'Put your MCP server behind the billing gateway: per-call pricing, checkout on refusal, a call log.',
      },
    ],
  },
  {
    heading: 'Operate',
    pages: [
      {
        slug: 'operations',
        title: 'Operations',
        description: 'Deploy pipeline, feature-flag rollout order, runbook notes, and adding a payment rail.',
      },
    ],
  },
]

/** Flattened ordered list — used by the prev/next pager and the sitemap. */
export const DOCS_PAGES: DocPage[] = DOCS_GROUPS.flatMap((g) => g.pages)

export function adjacentDocs(currentSlug: string): { prev: DocPage | null; next: DocPage | null } {
  const idx = DOCS_PAGES.findIndex((p) => p.slug === currentSlug)
  if (idx === -1) return { prev: null, next: null }
  return {
    prev: idx > 0 ? DOCS_PAGES[idx - 1] : null,
    next: idx < DOCS_PAGES.length - 1 ? DOCS_PAGES[idx + 1] : null,
  }
}
