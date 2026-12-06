'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2, Wallet } from 'lucide-react'
import {
  WalletError,
  canSendInstead,
  connect,
  discoverWallets,
  payBySignature,
  sendUsdc,
  usdcUnits,
  type FoundWallet,
} from '@/lib/own-wallet'

type Stage = 'idle' | 'looking' | 'choose' | 'none' | 'wallet' | 'sent'

/**
 * Pays in USDC on Base from a wallet extension in this browser.
 *
 * With `signed`, the wallet signs the invoice and billing sends the transfer:
 * no network fee for the person. Without it, or when the order is not offered
 * that way, the wallet sends the transfer itself. Either way the wallet shows
 * the person what they are approving; this component only chooses the request.
 */
export function PayFromWallet({
  to,
  amount,
  signed,
  onSent,
}: {
  /** The address the USDC goes to. */
  to: string
  /** A decimal USDC amount, or a function that reads one from the page when the person presses the button. */
  amount: string | (() => string)
  /** How to pay by signature: the order's x402 URL and the link token's headers. */
  signed?: { url: string; linkHeaders: Record<string, string>; amountRaw: string }
  onSent?: () => void
}) {
  const t = useTranslations('ownWallet')
  const [stage, setStage] = useState<Stage>('idle')
  const [wallets, setWallets] = useState<FoundWallet[]>([])
  const [error, setError] = useState<string | null>(null)

  const pay = async (wallet: FoundWallet) => {
    setStage('wallet')
    setError(null)
    try {
      const from = await connect(wallet.provider)
      let bySignature = false
      if (signed) {
        try {
          await payBySignature({ provider: wallet.provider, from, url: signed.url, linkHeaders: signed.linkHeaders, invoice: { address: to, amountRaw: signed.amountRaw } })
          bySignature = true
        } catch (e) {
          // Not offered for this order, or this wallet's signature cannot be used:
          // the wallet sends the transfer itself, and shows it before the person confirms.
          if (!canSendInstead(e)) throw e
        }
      }
      if (!bySignature) {
        const units = usdcUnits(typeof amount === 'function' ? amount() : amount)
        if (units === null || units <= BigInt(0)) throw new WalletError('failed', t('badAmount'))
        await sendUsdc(wallet.provider, from, to, units)
      }
      setStage('sent')
      onSent?.()
    } catch (e) {
      setStage('idle')
      if (e instanceof WalletError && e.kind === 'rejected') return
      setError(e instanceof WalletError && e.kind === 'wrong_terms' ? t('wrongTerms') : e instanceof Error && e.message ? e.message : t('failed'))
    }
  }

  const start = async () => {
    setError(null)
    setStage('looking')
    const found = await discoverWallets(window)
    setWallets(found)
    if (found.length === 0) setStage('none')
    else if (found.length === 1) void pay(found[0])
    else setStage('choose')
  }

  if (stage === 'sent') {
    return (
      <p className="flex items-center gap-2 text-sm text-[color:var(--dim)]" role="status">
        <Loader2 className="h-4 w-4 animate-spin text-[color:var(--accent)]" /> {t('sent')}
      </p>
    )
  }

  return (
    <div className="space-y-3">
      <button type="button" className="btn block" onClick={start} disabled={stage === 'looking' || stage === 'wallet'}>
        {stage === 'looking' || stage === 'wallet' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
        {stage === 'wallet' ? t('confirmInWallet') : t('button')}
      </button>
      {stage === 'choose' && (
        <div className="space-y-2" role="group" aria-label={t('choose')}>
          <p className="eyebrow">{t('choose')}</p>
          {wallets.map((w) => (
            <button
              key={w.uuid}
              type="button"
              onClick={() => pay(w)}
              className="flex w-full items-center gap-3 rounded-xl border border-[color:var(--line)] bg-white/[0.03] px-4 py-3 text-left text-sm text-[color:var(--ink)] transition-colors hover:border-[color:rgba(204,255,0,0.4)]"
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- the wallet's own data: icon, not an asset to optimise */}
              {w.icon ? <img src={w.icon} alt="" width={24} height={24} className="rounded-md" /> : <Wallet className="h-5 w-5" />}
              {w.name}
            </button>
          ))}
        </div>
      )}
      {stage === 'none' && <p className="text-xs text-[color:var(--dim)]">{t('none')}</p>}
      {error && (
        <p className="note warn text-xs" role="alert">
          {error}
        </p>
      )}
      <p className="text-xs text-[color:var(--dim)]">{signed ? t('hintSigned') : t('hintSent')}</p>
    </div>
  )
}
