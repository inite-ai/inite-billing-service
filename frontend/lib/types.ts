export interface Service {
  id: string
  code: string
  name: string
  apiKey: string
  isActive: boolean
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface Product {
  id: string
  code: string
  name: string
  serviceId?: string
  moduleScope: string
  type: 'subscription' | 'one_time' | 'usage' | 'open'
  isActive: boolean
  metadata?: Record<string, unknown>
  prices?: Price[]
  service?: Service
}

export interface Price {
  id: string
  productId: string
  code: string
  currency: string
  amount: string
  interval?: string
  trialDays?: number
  graceDays?: number
  isActive: boolean
  /** On the storefront: e.g. a credit pack's `credits`. */
  metadata?: Record<string, unknown>
  product?: Product
}

export interface Order {
  id: string
  userId: string
  priceId: string
  mode: 'PAYMENT' | 'SUBSCRIPTION'
  status: 'created' | 'open' | 'paid' | 'failed' | 'refunded' | 'expired'
  amount: string
  currency: string
  externalId?: string
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
  /** What was bought, frozen at purchase. Absent on orders placed before it was recorded. */
  snapshot?: Record<string, unknown>
  price?: Price
  paymentIntents?: PaymentIntent[]
  /** Included by the admin detail endpoint only. */
  invoices?: Array<{ id: string; status: string; amount: string; currency: string }>
  /** Included by the admin detail endpoint only. */
  affiliateCommissions?: Array<{
    id: string
    level: number
    amount: string
    commissionRate: string
    currency: string
    status: string
  }>
}

export interface PaymentIntent {
  id: string
  orderId: string
  rail: string
  status: string
  checkoutUrl?: string
  method?: string
  amount: string
  currency: string
  expiresAt?: string
  createdAt: string
}

export interface Subscription {
  id: string
  userId: string
  priceId: string
  status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'ended'
  currentPeriodStart: string
  currentPeriodEnd: string
  cancelAtPeriodEnd: boolean
  createdAt: string
  updatedAt: string
  // Flat product/service info
  productName: string | null
  productCode: string | null
  productType: string | null
  productDescription: string | null
  productFeatures: string[]
  creditsPerPeriod: number | null
  serviceName: string | null
  /** The service's customer-facing name (metadata.displayName), when set. */
  serviceDisplayName?: string | null
  serviceCode: string | null
  // Pricing
  amount: string | null
  currency: string | null
  interval: string | null
  trialDays: number | null
  /** A plan change waiting for the end of the period. */
  pendingPriceCode?: string | null
  pendingProductName?: string | null
  /** No provider renews it: billing sends a pay link before it ends (PIX, crypto, wallet). */
  renewsByLink?: boolean
  /** Whose plan: the signed-in person's own, or their organisation's (`org:<org_id>`). */
  heldBy?: 'self' | 'organization'
  /** Whether this person may change or cancel it: an organisation's only by its owner or admin. */
  canManage?: boolean
}

export interface Entitlement {
  id: string
  userId: string
  key: string
  status: 'active' | 'revoked' | 'expired'
  value?: Record<string, unknown>
  source: 'subscription' | 'order' | 'admin'
  startsAt?: string
  expiresAt?: string
  createdAt: string
}

export interface Affiliate {
  id: string
  userId: string
  referralCode: string
  status: 'active' | 'inactive' | 'suspended'
  commissionRate: string
  totalEarned: string
  totalPaid: string
  referralUrl: string
  createdAt: string
}

export interface Referral {
  id: string
  referredUserId: string
  firstOrderPaid: boolean
  firstOrderId?: string
  createdAt: string
}

export interface Commission {
  id: string
  orderId: string
  level: number
  amount: string
  commissionRate: string
  currency: string
  status: 'pending' | 'earned' | 'paid' | 'voided'
  earnedAt?: string
  createdAt: string
}

export interface Payout {
  id: string
  periodStart: string
  periodEnd: string
  totalAmount: string
  currency: string
  status: 'pending' | 'processing' | 'paid' | 'failed'
  payoutDate?: string
  createdAt: string
}

export interface AffiliateStats {
  totalReferrals: number
  totalCommissions: string
  pendingCommissions: string
  paidCommissions: string
  /** Per currency — the figures to show; the flat totals add currencies together. */
  balances?: { currency: string; pending: string; available: string; earned: string; paid: string }[]
  upcomingPayout?: Payout
}

export interface QualificationCriteria {
  minDirectReferrals?: number
  minActiveReferrals?: number
  minPersonalOrders?: number
  minDownlineOrders?: number
  minMonthlyVolume?: number
  personalPurchaseRequired?: boolean
}

export interface ReferralLevel {
  id: string
  serviceId: string
  level: number
  commissionRate: string
  name: string
  isActive: boolean
  qualificationCriteria?: QualificationCriteria
  service?: Service
}

export interface AffiliateTreeNode extends Affiliate {
  totalReferrals: number
  children: AffiliateTreeNode[]
}

export interface PromoCode {
  id: string
  code: string
  name: string
  description?: string
  discountType: 'percentage' | 'fixed_amount'
  discountValue: string
  serviceId?: string
  minPurchaseAmount?: string
  maxDiscountAmount?: string
  validFrom: string
  validUntil?: string
  isActive: boolean
  maxUsageCount?: number
  currentUsageCount: number
  maxUsagePerUser?: number
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  limit: number
  pages: number
}

export interface AdminStats {
  totalOrders: number
  paidOrders: number
  totalRevenue: string
  activeSubscriptions: number
  totalAffiliates: number
  totalCommissions: string
  /** Paid revenue per currency — the figure to show; `totalRevenue` adds currencies together. */
  revenueByCurrency?: { currency: string; amount: string }[]
  commissionsByCurrency?: { currency: string; amount: string }[]
}

export interface PaymentProvider {
  id: string
  code: string
  name: string
  isActive: boolean
  supportedModes: string[]
  currencies: string[]
  countries: string[]
  webhookUrl?: string
  /**
   * Which credentials are stored, never the credentials. The API used to send
   * the whole config — live secret keys — to this browser so the edit form
   * could merge into it; the merge happens on the server now.
   */
  configuredKeys?: string[]
  /** Last four characters per key, enough to tell one key from another. */
  configPreview?: Record<string, string>
  metadata?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface CreditBalance {
  id: string
  userId: string
  serviceId?: string
  /** Both buckets together. */
  balance: number
  /** The part of `balance` that expires with the period. */
  periodBalance?: number
  totalGranted: number
  totalUsed: number
  resetsAt?: string
  createdAt: string
  updatedAt: string
  service?: Service
}

export interface CreditUsage {
  id: string
  creditBalanceId: string
  userId: string
  amount: number
  // `reset`: what was left of a period when it turned over. `expired`: period
  // credits a hold was keeping at that turnover and did not use.
  type: 'grant' | 'consume' | 'reset' | 'expired' | 'refund' | 'admin_adjust'
  description?: string
  orderId?: string
  metadata?: Record<string, unknown>
  createdAt: string
}

export interface WebhookEvent {
  id: string
  rail: string
  webhookId: string
  eventType: string
  entityId: string
  payload: Record<string, unknown>
  receivedAt: string
  processedAt?: string
  status: string
  attempts: number
  lastError?: string
}

export type McpPricingMode = 'free' | 'per_call' | 'entitlement'
export type McpCallOutcome = 'ok' | 'free' | 'denied' | 'upstream_error' | 'unpaid'

/** A proxied MCP server. Upstream header values are never returned — only their names. */
export interface McpServer {
  id: string
  serviceId: string
  slug: string
  name: string
  description?: string | null
  upstreamUrl: string
  upstreamHeaderKeys: string[]
  isActive: boolean
  pricingMode: McpPricingMode
  creditsPerCall?: number | null
  featureCode?: string | null
  requiredEntitlement?: string | null
  priceCode?: string | null
  createdAt: string
  updatedAt: string
  service?: { id: string; code: string; name: string }
  calls?: Partial<Record<McpCallOutcome, number>>
  creditsCharged?: number
}

export interface McpCall {
  id: string
  userId: string
  method: string
  toolName?: string | null
  outcome: McpCallOutcome
  creditsCharged: number
  latencyMs?: number | null
  detail?: string | null
  createdAt: string
}

export interface McpServerUsage {
  slug: string
  since: string
  calls: Partial<Record<McpCallOutcome, number>>
  creditsCharged: number
  recent: McpCall[]
}
