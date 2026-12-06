/**
 * Paying from a wallet the person already has in their browser (MetaMask,
 * Rabby, Coinbase Wallet, any extension), without copying an address.
 *
 * Wallets are found the way EIP-6963 defines: each extension announces itself
 * in answer to one event, so there is no fight over `window.ethereum` and no
 * relay service in between. Everything after that is the wallet's own
 * EIP-1193 `request`. No library: the two things sent are one typed-data
 * signature and one ERC-20 transfer, and both fit here.
 *
 * Only USDC on Base, which is what an invoice has to be for either way to
 * work:
 *  - signed: the wallet signs a USDC `TransferWithAuthorization` for exactly
 *    the invoice, and billing puts it on chain (x402). The person pays no
 *    network fee and needs no ETH.
 *  - sent: the wallet sends the transfer itself. Used when the signed way is
 *    not offered for the order.
 */
export const BASE_CHAIN_ID = 8453
export const BASE_CHAIN_HEX = '0x2105'
/** USDC on Base. Checked against what the server asks for, never taken from it. */
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const BASE_NETWORK = `eip155:${BASE_CHAIN_ID}`

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>
}
export interface FoundWallet {
  uuid: string
  name: string
  icon: string
  rdns: string
  provider: Eip1193
}

/** A failure the page can name. `rejected`: the person said no in the wallet. */
export class WalletError extends Error {
  constructor(
    readonly kind: 'rejected' | 'wrong_terms' | 'refused' | 'unavailable' | 'failed',
    message: string,
    /** Billing's machine-readable reason for a refusal, when it gave one. */
    readonly reason?: string,
  ) {
    super(message)
  }
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const isAddress = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)

/** The wallets that answer within `waitMs`. Each extension once, in the order they announced. */
export function discoverWallets(target: EventTarget, waitMs = 300): Promise<FoundWallet[]> {
  return new Promise((resolve) => {
    const found = new Map<string, FoundWallet>()
    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent).detail as { info?: Partial<FoundWallet>; provider?: Eip1193 } | undefined
      const info = detail?.info
      if (!info?.uuid || !info.name || typeof detail?.provider?.request !== 'function') return
      // An icon is shown as an image: only a data: URI, as the standard asks, never a link to fetch.
      const icon = typeof info.icon === 'string' && info.icon.startsWith('data:image/') ? info.icon : ''
      if (!found.has(info.uuid)) found.set(info.uuid, { uuid: info.uuid, name: info.name, rdns: info.rdns ?? '', icon, provider: detail.provider })
    }
    target.addEventListener('eip6963:announceProvider', onAnnounce)
    target.dispatchEvent(new Event('eip6963:requestProvider'))
    setTimeout(() => {
      target.removeEventListener('eip6963:announceProvider', onAnnounce)
      resolve([...found.values()])
    }, waitMs)
  })
}

async function ask<T>(provider: Eip1193, method: string, params?: unknown[]): Promise<T> {
  try {
    return (await provider.request({ method, params })) as T
  } catch (e) {
    const code = (e as { code?: number })?.code
    // 4001: the person declined. ACTION_REJECTED is how some wallets spell it.
    if (code === 4001 || (e as { code?: string })?.code === 'ACTION_REJECTED') throw new WalletError('rejected', 'Declined in the wallet')
    throw Object.assign(new WalletError('failed', (e as Error)?.message ?? 'The wallet refused the request'), { code })
  }
}

/** The account the person picks in the wallet. */
export async function connect(provider: Eip1193): Promise<string> {
  const accounts = await ask<string[]>(provider, 'eth_requestAccounts')
  if (!isAddress(accounts?.[0])) throw new WalletError('failed', 'The wallet returned no account')
  return accounts[0]
}

/** Puts the wallet on Base, adding the network if the wallet does not know it. */
export async function ensureBase(provider: Eip1193): Promise<void> {
  const current = await ask<string>(provider, 'eth_chainId')
  if (Number.parseInt(current, 16) === BASE_CHAIN_ID) return
  try {
    await ask(provider, 'wallet_switchEthereumChain', [{ chainId: BASE_CHAIN_HEX }])
  } catch (e) {
    // 4902: the wallet has never heard of the chain.
    if ((e as { code?: number }).code !== 4902) throw e
    await ask(provider, 'wallet_addEthereumChain', [
      {
        chainId: BASE_CHAIN_HEX,
        chainName: 'Base',
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: ['https://mainnet.base.org'],
        blockExplorerUrls: ['https://basescan.org'],
      },
    ])
  }
  const now = await ask<string>(provider, 'eth_chainId')
  if (Number.parseInt(now, 16) !== BASE_CHAIN_ID) throw new WalletError('failed', 'The wallet did not switch to Base')
}

/** A decimal amount in USDC's smallest unit (six places), exactly. Null if it is not such an amount. */
export function usdcUnits(amount: string): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(amount.trim())
  if (!m) return null
  return BigInt(m[1]) * BigInt(1_000_000) + BigInt((m[2] ?? '').padEnd(6, '0'))
}

/** Calldata of ERC-20 `transfer(to, amount)`. */
export function transferData(to: string, units: bigint): string {
  if (!isAddress(to)) throw new WalletError('failed', 'Not an address')
  if (units <= BigInt(0) || units >= BigInt(2) ** BigInt(256)) throw new WalletError('failed', 'Not an amount')
  return '0xa9059cbb' + to.slice(2).toLowerCase().padStart(64, '0') + units.toString(16).padStart(64, '0')
}

/** The wallet sends USDC on Base itself. Resolves to the transaction hash. */
export async function sendUsdc(provider: Eip1193, from: string, to: string, units: bigint): Promise<string> {
  await ensureBase(provider)
  return ask<string>(provider, 'eth_sendTransaction', [{ from, to: BASE_USDC, data: transferData(to, units), value: '0x0' }])
}

export interface Accept {
  scheme: string
  network: string
  amount: string
  asset: string
  payTo: string
  maxTimeoutSeconds: number
  extra?: { name?: string; version?: string }
}
export interface Authorization {
  from: string
  to: string
  value: string
  validAfter: string
  validBefore: string
  nonce: string
}

/**
 * The terms the server sent, if they are the invoice on the screen: USDC on
 * Base, to the address shown, for the amount shown. Anything else is refused
 * before the wallet is asked to sign: the page is what the person agreed to.
 */
export function acceptFor(required: unknown, invoice: { address: string; amountRaw: string }): Accept {
  const accepts = (required as { accepts?: Accept[] })?.accepts
  const a = Array.isArray(accepts) ? accepts.find((x) => x?.scheme === 'exact' && x?.network === BASE_NETWORK) : undefined
  if (!a) throw new WalletError('unavailable', 'This order cannot be paid by signature')
  if (!isAddress(a.asset) || !sameAddress(a.asset, BASE_USDC)) throw new WalletError('wrong_terms', 'The server asked for another token')
  if (!isAddress(a.payTo) || !sameAddress(a.payTo, invoice.address)) throw new WalletError('wrong_terms', 'The server asked to pay another address')
  if (String(a.amount) !== invoice.amountRaw) throw new WalletError('wrong_terms', 'The server asked for another amount')
  return a
}

/**
 * A refusal after which the wallet may send the transfer itself: billing sent
 * nothing, and the reason is about the signature or the relayer, not about the
 * person's money. A contract wallet that is not deployed yet signs in a form
 * the token cannot check; such a wallet can still send.
 */
export function canSendInstead(error: unknown): boolean {
  if (!(error instanceof WalletError)) return false
  if (error.kind === 'unavailable') return true
  return error.kind === 'refused' && ['invalid_signature', 'settlement_would_fail', 'fee_budget_exhausted'].includes(error.reason ?? '')
}

/** What the wallet shows and signs: USDC's own `TransferWithAuthorization`, EIP-712. */
export function typedData(accept: Accept, authorization: Authorization) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization',
    domain: { name: accept.extra?.name ?? 'USD Coin', version: accept.extra?.version ?? '2', chainId: BASE_CHAIN_ID, verifyingContract: BASE_USDC },
    message: authorization,
  }
}

const base64 = {
  decode: (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0))),
  encode: (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text))),
}

/**
 * Pays the order's invoice with a signature: asks the server for its terms,
 * checks them against the invoice on the screen, has the wallet sign exactly
 * that, and hands the signature back. Billing sends the transfer and pays the
 * network fee.
 *
 * `unavailable` means this order is not offered that way (no link token, the
 * relayer is off): the caller falls back to {@link sendUsdc}. So does a
 * refusal that {@link canSendInstead}.
 */
export async function payBySignature(options: {
  provider: Eip1193
  from: string
  url: string
  linkHeaders: Record<string, string>
  invoice: { address: string; amountRaw: string }
  fetcher?: typeof fetch
  now?: () => number
  randomNonce?: () => string
}): Promise<{ status: string }> {
  const fetcher = options.fetcher ?? fetch
  const first = await fetcher(options.url, { headers: options.linkHeaders, cache: 'no-store' })
  if (first.status === 200) return (await first.json()) as { status: string }
  const header = first.headers.get('PAYMENT-REQUIRED')
  if (first.status !== 402 || !header) throw new WalletError('unavailable', 'This order cannot be paid by signature')
  let required: unknown
  try {
    required = JSON.parse(base64.decode(header))
  } catch {
    throw new WalletError('unavailable', 'This order cannot be paid by signature')
  }
  const accept = acceptFor(required, options.invoice)

  await ensureBase(options.provider)
  const seconds = Math.floor((options.now?.() ?? Date.now()) / 1000)
  const nonce =
    options.randomNonce?.() ??
    '0x' + Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')
  const authorization: Authorization = {
    from: options.from,
    to: accept.payTo,
    value: accept.amount,
    validAfter: '0',
    // No longer than the invoice lives, and never more than ten minutes: a signature that outlives its purpose is a risk.
    validBefore: String(seconds + Math.max(60, Math.min(accept.maxTimeoutSeconds, 600))),
    nonce,
  }
  const signature = await ask<string>(options.provider, 'eth_signTypedData_v4', [options.from, JSON.stringify(typedData(accept, authorization))])

  const paid = await fetcher(options.url, {
    headers: { ...options.linkHeaders, 'PAYMENT-SIGNATURE': base64.encode(JSON.stringify({ x402Version: 2, accepted: accept, payload: { signature, authorization } })) },
    cache: 'no-store',
  })
  const body = (await paid.json().catch(() => ({}))) as { status?: string; error?: string; errorReason?: string }
  if (paid.status !== 200) {
    // A refusal is the terms again, with the reason in them.
    let why = body.error
    try {
      why = (JSON.parse(base64.decode(paid.headers.get('PAYMENT-REQUIRED') ?? '')) as { error?: string }).error ?? why
    } catch {
      // No terms in the answer: the body's own message stands.
    }
    // Only a 402 says for certain that nothing was sent; any other answer may have been.
    throw new WalletError('refused', why ?? 'The payment was not accepted', paid.status === 402 ? body.errorReason : undefined)
  }
  return { status: body.status ?? 'confirming' }
}
