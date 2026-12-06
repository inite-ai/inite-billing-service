import { describe, expect, it, vi } from 'vitest'
import {
  BASE_USDC,
  WalletError,
  acceptFor,
  canSendInstead,
  connect,
  discoverWallets,
  ensureBase,
  payBySignature,
  sendUsdc,
  transferData,
  typedData,
  usdcUnits,
  type Eip1193,
} from '@/lib/own-wallet'

/**
 * Paying from a browser wallet. What matters is what the wallet is asked to
 * sign or send: exactly the invoice on the screen, on Base, in USDC, and
 * nothing the server could swap for something else.
 */
const PAYER = '0x1111111111111111111111111111111111111111'
const SHOP = '0x2222222222222222222222222222222222222222'
const invoice = { address: SHOP, amountRaw: '25000137' }
const accept = { scheme: 'exact', network: 'eip155:8453', amount: '25000137', asset: BASE_USDC, payTo: SHOP, maxTimeoutSeconds: 900, extra: { name: 'USD Coin', version: '2' } }
const b64 = (v: unknown) => btoa(JSON.stringify(v))

/* eslint-disable @typescript-eslint/no-explicit-any -- a wallet's requests and a fetch stub carry whatever the test puts in them */
function wallet(over: Record<string, (params?: any) => unknown> = {}, chain = '0x2105') {
  const calls: { method: string; params?: any }[] = []
  let current = chain
  const provider: Eip1193 = {
    request: async ({ method, params }) => {
      calls.push({ method, params })
      if (over[method]) return over[method](params)
      if (method === 'eth_requestAccounts') return [PAYER]
      if (method === 'eth_chainId') return current
      if (method === 'wallet_switchEthereumChain') return void (current = (params as any)[0].chainId)
      if (method === 'eth_signTypedData_v4') return '0xsigned'
      if (method === 'eth_sendTransaction') return '0xhash'
      throw new Error('unexpected ' + method)
    },
  }
  return { provider, calls }
}

describe('finding wallets (EIP-6963)', () => {
  it('lists each extension that announces itself, once', async () => {
    const target = new EventTarget()
    const announce = (uuid: string, name: string, icon = 'data:image/svg+xml;base64,AA==') =>
      target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid, name, icon, rdns: 'x.' + name }, provider: { request: async () => null } } }))
    target.addEventListener('eip6963:requestProvider', () => {
      announce('a', 'Rabby')
      announce('b', 'MetaMask')
      announce('a', 'Rabby')
    })
    const found = await discoverWallets(target, 10)
    expect(found.map((w) => w.name)).toEqual(['Rabby', 'MetaMask'])
  })

  it('ignores an announcement without a provider, and never keeps an icon that is a link', async () => {
    const target = new EventTarget()
    target.addEventListener('eip6963:requestProvider', () => {
      target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'x', name: 'Broken' } } }))
      target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: 'y', name: 'Tracker', icon: 'https://evil.test/pixel.png' }, provider: { request: async () => null } } }))
    })
    const found = await discoverWallets(target, 10)
    expect(found.map((w) => [w.name, w.icon])).toEqual([['Tracker', '']])
  })

  it('finds nothing when no extension answers', async () => {
    expect(await discoverWallets(new EventTarget(), 10)).toEqual([])
  })
})

describe('amounts and calldata', () => {
  it('reads a decimal amount exactly, without floating point', () => {
    expect(usdcUnits('25.000137')).toBe(25000137n)
    expect(usdcUnits('0.1')).toBe(100000n)
    expect(usdcUnits('1000000')).toBe(1000000000000n)
    for (const bad of ['', '1.0000001', '-1', '1e3', '1,5', 'abc', '.5']) expect(usdcUnits(bad)).toBeNull()
  })

  it('encodes transfer(to, amount)', () => {
    expect(transferData(SHOP, 25000137n)).toBe('0xa9059cbb' + '0'.repeat(24) + '2'.repeat(40) + (25000137).toString(16).padStart(64, '0'))
    expect(() => transferData('0x123', 1n)).toThrow(WalletError)
    expect(() => transferData(SHOP, 0n)).toThrow(WalletError)
  })
})

describe('the network', () => {
  it('leaves a wallet that is on Base alone', async () => {
    const w = wallet()
    await ensureBase(w.provider)
    expect(w.calls.map((c) => c.method)).toEqual(['eth_chainId'])
  })

  it('switches a wallet on another network to Base', async () => {
    const w = wallet({}, '0x1')
    await ensureBase(w.provider)
    expect(w.calls[1]).toEqual({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2105' }] })
  })

  it('adds Base to a wallet that does not know it', async () => {
    let chain = '0x1'
    const w = wallet({
      eth_chainId: () => chain,
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error('unknown chain'), { code: 4902 })
      },
      wallet_addEthereumChain: () => void (chain = '0x2105'),
    })
    await ensureBase(w.provider)
    expect(w.calls.some((c) => c.method === 'wallet_addEthereumChain' && c.params[0].chainId === '0x2105')).toBe(true)
  })

  it('stops when the wallet stays on another network', async () => {
    const w = wallet({ wallet_switchEthereumChain: () => null }, '0x1')
    await expect(ensureBase(w.provider)).rejects.toThrow('did not switch')
  })
})

describe('sending USDC from the wallet', () => {
  it('sends to the USDC contract on Base, with the recipient and amount in the data', async () => {
    const w = wallet()
    expect(await sendUsdc(w.provider, PAYER, SHOP, 25000137n)).toBe('0xhash')
    const tx = w.calls.find((c) => c.method === 'eth_sendTransaction')!.params[0]
    expect(tx).toEqual({ from: PAYER, to: BASE_USDC, data: transferData(SHOP, 25000137n), value: '0x0' })
  })

  it('names a refusal in the wallet as the person declining', async () => {
    const w = wallet({
      eth_requestAccounts: () => {
        throw Object.assign(new Error('User rejected'), { code: 4001 })
      },
    })
    await expect(connect(w.provider)).rejects.toMatchObject({ kind: 'rejected' })
  })
})

describe('the terms the server sends', () => {
  it('accepts the invoice on the screen', () => {
    expect(acceptFor({ accepts: [accept] }, invoice)).toBe(accept)
    expect(acceptFor({ accepts: [{ ...accept, payTo: SHOP.toUpperCase().replace('0X', '0x') }] }, invoice).amount).toBe('25000137')
  })

  it.each([
    ['another address', { payTo: '0x3333333333333333333333333333333333333333' }],
    ['another amount', { amount: '25000138' }],
    ['another token', { asset: '0x4444444444444444444444444444444444444444' }],
  ])('refuses %s before the wallet is asked', (_name, change) => {
    expect(() => acceptFor({ accepts: [{ ...accept, ...change }] }, invoice)).toThrow(expect.objectContaining({ kind: 'wrong_terms' }))
  })

  it('treats another network or scheme, or no terms at all, as not offered', () => {
    for (const required of [{ accepts: [{ ...accept, network: 'eip155:1' }] }, { accepts: [{ ...accept, scheme: 'upto' }] }, {}, null])
      expect(() => acceptFor(required, invoice)).toThrow(expect.objectContaining({ kind: 'unavailable' }))
  })
})

describe('paying by signature', () => {
  const url = 'https://api.test/v1/x402/sessions/s1'
  const linkHeaders = { 'x-checkout-token': 'tok' }
  const server = (second: { status: number; body?: unknown; required?: unknown }) => {
    const seen: RequestInit[] = []
    const fetcher = vi.fn(async (_url: any, init: any) => {
      seen.push(init)
      if (seen.length === 1) return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, accepts: [accept] }) } })
      return new Response(JSON.stringify(second.body ?? {}), { status: second.status, headers: second.required ? { 'PAYMENT-REQUIRED': b64(second.required) } : {} })
    })
    return { fetcher: fetcher as unknown as typeof fetch, seen }
  }
  const run = (w: ReturnType<typeof wallet>, s: ReturnType<typeof server>, over: Partial<Parameters<typeof payBySignature>[0]> = {}) =>
    payBySignature({ provider: w.provider, from: PAYER, url, linkHeaders, invoice, fetcher: s.fetcher, now: () => 1_800_000_000_000, randomNonce: () => '0x' + 'ab'.repeat(32), ...over })

  it('has the wallet sign exactly the invoice, and sends the signature back', async () => {
    const w = wallet()
    const s = server({ status: 200, body: { status: 'confirming' } })

    expect(await run(w, s)).toEqual({ status: 'confirming' })

    const [from, json] = w.calls.find((c) => c.method === 'eth_signTypedData_v4')!.params
    const signed = JSON.parse(json)
    expect(from).toBe(PAYER)
    expect(signed.domain).toEqual({ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC })
    expect(signed.primaryType).toBe('TransferWithAuthorization')
    expect(signed.message).toEqual({ from: PAYER, to: SHOP, value: '25000137', validAfter: '0', validBefore: String(1_800_000_000 + 600), nonce: '0x' + 'ab'.repeat(32) })

    const sent = JSON.parse(atob((s.seen[1].headers as Record<string, string>)['PAYMENT-SIGNATURE']))
    expect(sent).toEqual({ x402Version: 2, accepted: accept, payload: { signature: '0xsigned', authorization: signed.message } })
    expect((s.seen[1].headers as Record<string, string>)['x-checkout-token']).toBe('tok')
  })

  it('never signs for longer than ten minutes, or than the invoice lives', async () => {
    expect(typedData(accept, {} as any).domain.chainId).toBe(8453)
    const w = wallet()
    const fetcher = vi.fn(async () => new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ accepts: [{ ...accept, maxTimeoutSeconds: 120 }] }) } }))
    await run(w, { fetcher: fetcher as any, seen: [] }).catch(() => null)
    const signed = JSON.parse(w.calls.find((c) => c.method === 'eth_signTypedData_v4')!.params[1])
    expect(signed.message.validBefore).toBe(String(1_800_000_000 + 120))
  })

  it('does not ask the wallet for anything when the terms are not the invoice', async () => {
    const w = wallet()
    const s = server({ status: 200 })
    await expect(run(w, s, { invoice: { address: SHOP, amountRaw: '1' } })).rejects.toMatchObject({ kind: 'wrong_terms' })
    expect(w.calls).toEqual([])
    expect(s.seen).toHaveLength(1)
  })

  it('says the order is not offered this way when the server sends no terms', async () => {
    const w = wallet()
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: 'x402 is off' }), { status: 404 }))
    await expect(run(w, { fetcher: fetcher as any, seen: [] })).rejects.toMatchObject({ kind: 'unavailable' })
    expect(w.calls).toEqual([])
  })

  it('reports the reason when the payment is refused', async () => {
    const w = wallet()
    const s = server({ status: 402, required: { error: 'The payer does not hold enough USDC', accepts: [accept] } })
    await expect(run(w, s)).rejects.toMatchObject({ kind: 'refused', message: 'The payer does not hold enough USDC' })
  })

  it('lets the wallet send instead only when billing sent nothing and the reason is not the person\'s money', async () => {
    const refusal = async (status: number, errorReason?: string) =>
      run(wallet(), server({ status, body: { errorReason } })).catch((e) => e)
    for (const reason of ['invalid_signature', 'settlement_would_fail', 'fee_budget_exhausted'])
      expect(canSendInstead(await refusal(402, reason))).toBe(true)
    expect(canSendInstead(await refusal(402, 'insufficient_funds'))).toBe(false)
    expect(canSendInstead(await refusal(402))).toBe(false)
    // 409 and 502: the payment may be on its way. Sending again could pay twice.
    expect(canSendInstead(await refusal(409, 'invalid_signature'))).toBe(false)
    expect(canSendInstead(await refusal(502, 'unexpected_settle_error'))).toBe(false)
    expect(canSendInstead(new WalletError('unavailable', 'x'))).toBe(true)
    expect(canSendInstead(new WalletError('rejected', 'x'))).toBe(false)
    expect(canSendInstead(new Error('x'))).toBe(false)
  })

  it('stops without a second request when the person declines to sign', async () => {
    const w = wallet({
      eth_signTypedData_v4: () => {
        throw Object.assign(new Error('User rejected'), { code: 4001 })
      },
    })
    const s = server({ status: 200 })
    await expect(run(w, s)).rejects.toMatchObject({ kind: 'rejected' })
    expect(s.seen).toHaveLength(1)
  })

  it('reports an order that is already paid without asking the wallet', async () => {
    const w = wallet()
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ status: 'paid' }), { status: 200 }))
    expect(await run(w, { fetcher: fetcher as any, seen: [] })).toEqual({ status: 'paid' })
    expect(w.calls).toEqual([])
  })
})
