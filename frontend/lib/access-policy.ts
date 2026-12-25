/**
 * Who may open what in this web app: the one statement. The menu, the
 * middleware, the pages and the route handlers read it; nothing else lists a
 * role (the INITE family's access model).
 *
 * This app is one installation of billing, not a set of companies, so there
 * is one tenant (`INSTALLATION`). Its callers are the ones the API's own
 * policy names (`src/common/access-policy.ts`):
 *
 *   - the installation's operator (`Operator()`: `platform_role: "superadmin"`,
 *     never a demo session), said as `caller.operator`, who opens every section;
 *   - `account`: any other signed-in person (`Session()`), who opens their own
 *     orders, subscriptions, wallet and referrals and nothing of the console.
 *     An organisation's owner, admin or member is an `account` here: billing
 *     gives an organisation role no power over the installation.
 *
 * A section, a role and a caller this file does not list are refused: there
 * is no default that admits. The API decides every read and write of billing
 * data for itself; this file decides which page the app serves and which
 * link it draws. Pure: the client shell and the tests import it.
 */

/** The one role: a signed-in person who is not said to be the operator. */
export const ACCOUNT = 'account'

/** The one tenant: this installation. */
export const INSTALLATION = 'billing'

/** The operator console, one section per page under /admin, in the menu's order. */
export const CONSOLE_PAGES = {
  overview: '/admin',
  funnel: '/admin/funnel',
  outreach: '/admin/outreach',
  risk: '/admin/risk',
  services: '/admin/services',
  products: '/admin/products',
  prices: '/admin/prices',
  promoCodes: '/admin/promo-codes',
  customers: '/admin/customers',
  orders: '/admin/orders',
  subscriptions: '/admin/subscriptions',
  affiliates: '/admin/affiliates',
  referralConfig: '/admin/referral-config',
  payouts: '/admin/payouts',
  paymentProviders: '/admin/payment-providers',
  crypto: '/admin/crypto',
  payoutProviders: '/admin/payout-providers',
  credits: '/admin/credits',
  metering: '/admin/metering',
  mcp: '/admin/mcp',
  entitlements: '/admin/entitlements',
  webhooks: '/admin/webhooks',
  access: '/admin/access',
} as const

export type ConsoleSection = keyof typeof CONSOLE_PAGES
export type Role = typeof ACCOUNT
export type Section = ConsoleSection | 'account'
/** A page and a GET read; everything else writes. */
export type Action = 'read' | 'write'

interface SectionRule {
  read: readonly Role[]
  /** Default: the same as `read`. */
  write?: readonly Role[]
}

/** No role opens a console section: the operator alone does. */
const operatorOnly: SectionRule = { read: [] }

export const policy: { roles: readonly Role[]; sections: Readonly<Record<Section, SectionRule>> } = {
  roles: [ACCOUNT],
  sections: {
    /** A person's own pages: /dashboard, /orders, /subscriptions, /referrals, /notifications. */
    account: { read: [ACCOUNT] },
    overview: operatorOnly,
    funnel: operatorOnly,
    outreach: operatorOnly,
    risk: operatorOnly,
    services: operatorOnly,
    products: operatorOnly,
    prices: operatorOnly,
    promoCodes: operatorOnly,
    customers: operatorOnly,
    orders: operatorOnly,
    subscriptions: operatorOnly,
    affiliates: operatorOnly,
    referralConfig: operatorOnly,
    payouts: operatorOnly,
    paymentProviders: operatorOnly,
    crypto: operatorOnly,
    payoutProviders: operatorOnly,
    credits: operatorOnly,
    metering: operatorOnly,
    mcp: operatorOnly,
    entitlements: operatorOnly,
    webhooks: operatorOnly,
    access: operatorOnly,
  },
}

export const SECTIONS = Object.keys(policy.sections) as Section[]

/** Who is asking. */
export interface Caller {
  /** null: signed in, with no role in this installation. */
  role: Role | null | undefined
  /** The installation's operator, never a role. */
  operator?: boolean
}

/**
 * May this caller do this to this section? False for nobody, for a section
 * the policy does not have and for a role it does not list.
 */
export function may(section: Section, caller: Caller | null | undefined, action: Action = 'read'): boolean {
  if (!caller || !Object.prototype.hasOwnProperty.call(policy.sections, section)) return false
  if (caller.operator === true) return true
  if (!caller.role || !policy.roles.includes(caller.role)) return false
  const rule = policy.sections[section]
  return (action === 'write' ? (rule.write ?? rule.read) : rule.read).includes(caller.role)
}

/** The sections a caller may open, in the policy's order: what the menu draws. */
export function sectionsFor(caller: Caller | null | undefined, action: Action = 'read'): Section[] {
  return SECTIONS.filter((section) => may(section, caller, action))
}

/** A person's own pages. */
export const ACCOUNT_PAGES = ['/dashboard', '/orders', '/subscriptions', '/referrals', '/notifications']

/** The section a path of this app belongs to; null for a path the policy does not hold. */
export function sectionOfPath(pathname: string): Section | null {
  const under = (root: string) => pathname === root || pathname.startsWith(`${root}/`)
  const consoleSection = (Object.keys(CONSOLE_PAGES) as ConsoleSection[])
    .filter((s) => s !== 'overview')
    .find((s) => under(CONSOLE_PAGES[s]))
  if (consoleSection) return consoleSection
  // An address under /admin with no page of its own is still the console's.
  if (under('/admin')) return 'overview'
  return ACCOUNT_PAGES.some(under) ? 'account' : null
}

export interface MatrixCase {
  /** A role; null for a signed-in person with no role here. */
  role: Role | null
  /** The installation's operator, with no role. */
  operator: boolean
  section: Section
  action: Action
  /** What the policy answers. */
  allowed: boolean
}

/** Every role, a person with no role and the operator, by every section by read and write. */
export function accessMatrix(): MatrixCase[] {
  const callers = [
    ...policy.roles.map((role) => ({ role, operator: false })),
    { role: null, operator: false },
    { role: null, operator: true },
  ]
  const out: MatrixCase[] = []
  for (const caller of callers) {
    for (const section of SECTIONS) {
      for (const action of ['read', 'write'] as const) {
        out.push({ ...caller, section, action, allowed: may(section, caller, action) })
      }
    }
  }
  return out
}

export function matrixTitle(c: MatrixCase): string {
  const who = c.operator ? 'the operator' : (c.role ?? 'a person with no role')
  return `${who} ${c.allowed ? 'may' : 'may not'} ${c.action} ${c.section}`
}
