'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import QRCode from 'qrcode'
import { AlertTriangle, Check, Copy, ExternalLink, Loader2, RefreshCw, Wallet } from 'lucide-react'
import { CryptoAssetIcon } from './CryptoAssetIcon'
import { PayFromWallet } from './PayFromWallet'

export interface CryptoPayment {
  type: 'crypto'
  invoiceStatus: 'awaiting' | 'confirming' | 'paid' | 'expired' | 'cancelled'
  intentStatus?: string
  chain: string
  chainName: string
  network: string
  token: string
  address: string
  amount: string
  amountRaw: string
  baseAmount: string
  expiresAt: string
  paymentUri: string
  confirmations: number
  requiredConfirmations: number
  txHash: string | null
  txUrl: string | null
  /** The price as the shop set it. */
  price?: { amount: string; currency: string } | null
  /** Present when the price was converted from another currency. */
  fx?: { perUsd: string; source: string; publishedAt: string | null; markupPercent: number; usd: string } | null
}

function formatNumber(value: string, maxFraction = 2): string {
  const n = Number(value)
  return Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: maxFraction }) : value
}

/**
 * Milliseconds left until the deadline, or null before the first tick — the
 * clock is read only in the browser, so a server render and the first client
 * render agree.
 */
function useCountdown(deadline: string): number | null {
  const target = useMemo(() => new Date(deadline).getTime(), [deadline])
  const [left, setLeft] = useState<number | null>(null)
  useEffect(() => {
    const tick = () => setLeft(Math.max(0, target - Date.now()))
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [target])
  return left
}

function formatLeft(ms: number): string {
  const total = Math.ceil(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(h ? 2 : 1, '0')
  return h ? `${h}:${mm}:${String(s).padStart(2, '0')}` : `${mm}:${String(s).padStart(2, '0')}`
}

export function CopyField({
  label,
  value,
  display,
  mono = true,
  large = false,
}: {
  label: string
  value: string
  display?: React.ReactNode
  mono?: boolean
  large?: boolean
}) {
  const t = useTranslations('checkout.crypto')
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard can be refused (insecure context, permissions); the value
      // is on screen and selectable, so there is nothing else to do.
    }
  }
  return (
    <div>
      <p className="eyebrow mb-2">{label}</p>
      <button
        type="button"
        onClick={copy}
        className="group flex w-full items-center justify-between gap-3 rounded-xl border border-[color:var(--line)] bg-white/[0.03] px-4 py-3 text-left transition-colors hover:border-[color:rgba(204,255,0,0.4)]"
        aria-label={`${t('copy')}: ${label}`}
      >
        <span
          className={`min-w-0 break-all text-[color:var(--ink)] ${mono ? 'mono' : ''} ${large ? 'text-2xl font-semibold tracking-tight' : 'text-sm'}`}
        >
          {display ?? value}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-xs text-[color:var(--dim)] group-hover:text-[color:var(--accent)]">
          {copied ? <Check className="h-4 w-4 text-[color:var(--accent)]" /> : <Copy className="h-4 w-4" />}
          <span className="hidden sm:inline">{copied ? t('copied') : t('copy')}</span>
        </span>
      </button>
    </div>
  )
}

/**
 * The crypto invoice on the checkout page.
 *
 * The one thing a customer must get right is the amount: the last digits are
 * what identifies their payment, so it is the largest thing on the screen, the
 * identifying digits are set apart, and copying it is one tap. The second is
 * the network — the same token on another chain is money nobody can recover —
 * so it is named in the warning, not just in a badge.
 */
export function CryptoInvoice({
  payment,
  onRenew,
  onChangeNetwork,
  renewing,
  signed,
  onWalletSent,
}: {
  payment: CryptoPayment
  /** Where this order can be paid by a wallet's signature (x402), when it was opened by a checkout link. */
  signed?: { url: string; linkHeaders: Record<string, string> }
  /** The wallet sent or signed the payment: look at the order again. */
  onWalletSent?: () => void
  onRenew: () => void
  onChangeNetwork: () => void
  renewing: boolean
}) {
  const t = useTranslations('checkout.crypto')
  const left = useCountdown(payment.expiresAt)
  const [qr, setQr] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    QRCode.toDataURL(payment.paymentUri, { margin: 1, width: 360, errorCorrectionLevel: 'M' })
      .then((url) => !cancelled && setQr(url))
      .catch(() => !cancelled && setQr(null))
    return () => {
      cancelled = true
    }
  }, [payment.paymentUri])

  const confirming = payment.invoiceStatus === 'confirming' || (payment.txHash && payment.invoiceStatus !== 'paid')
  const paid = payment.invoiceStatus === 'paid' || payment.intentStatus === 'paid'
  const timedOut = left === 0 && !confirming && !paid
  const networkLabel =
    payment.chainName === payment.network ? payment.network : `${payment.chainName} · ${payment.network}`

  // Split the amount so the identifying tail reads as part of the price but
  // cannot be mistaken for rounding noise to leave off.
  const [whole, fraction = ''] = payment.amount.split('.')
  const baseFraction = payment.baseAmount.split('.')[1] ?? ''
  const amountDisplay = (
    <>
      {whole}
      {fraction && (
        <>
          .{fraction.slice(0, Math.max(2, baseFraction.length))}
          <span className="text-[color:var(--accent)]">{fraction.slice(Math.max(2, baseFraction.length))}</span>
        </>
      )}{' '}
      <span className="text-base font-medium text-[color:var(--dim)]">{payment.token}</span>
    </>
  )

  if (paid) {
    return (
      <div className="py-6 text-center" role="status">
        <div className="badge-ic ok">
          <Check className="h-6 w-6" />
        </div>
        <h2 className="text-[26px]">{t('paidTitle')}</h2>
        <p className="mt-1 text-sm text-[color:var(--dim)]">{t('paidHint')}</p>
        {payment.txUrl && (
          <a
            href={payment.txUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex items-center gap-1.5 text-sm text-[color:var(--accent)] "
          >
            {t('viewTransaction')} <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>
    )
  }

  if (confirming) {
    const done = Math.min(payment.confirmations, payment.requiredConfirmations)
    const pct = Math.round((done / Math.max(1, payment.requiredConfirmations)) * 100)
    return (
      <div className="py-4" role="status" aria-live="polite">
        <div className="mb-5 flex items-center gap-3">
          <Loader2 className="h-5 w-5 animate-spin text-[color:var(--accent)]" />
          <div>
            <h2 className="text-lg font-semibold text-[color:var(--ink)]">{t('confirmingTitle')}</h2>
            <p className="text-sm text-[color:var(--dim)]">{t('confirmingHint', { network: payment.chainName })}</p>
          </div>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full rounded-full bg-[color:var(--accent)] transition-all duration-700" style={{ width: `${Math.max(pct, 8)}%` }} />
        </div>
        <p className="mt-2 text-xs tabular-nums text-[color:var(--dim)]">
          {t('confirmations', { done, required: payment.requiredConfirmations })}
        </p>
        {payment.txUrl && (
          <a
            href={payment.txUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex items-center gap-1.5 text-sm text-[color:var(--accent)] "
          >
            {t('viewTransaction')} <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <CryptoAssetIcon token={payment.token} chain={payment.chain} size={40} />
          <div>
          <h2 className="text-lg font-semibold text-[color:var(--ink)]">{t('sendTitle', { token: payment.token })}</h2>
          <p className="mt-0.5 text-sm text-[color:var(--dim)]">
            {t('network')}: <span className="font-medium text-[color:var(--ink)]">{networkLabel}</span>
          </p>
          </div>
        </div>
        <div
          className={`shrink-0 rounded-lg px-2.5 py-1 mono text-sm tabular-nums ${
            timedOut ? 'bg-amber-500/15 text-amber-300' : 'bg-white/[0.06] text-[color:#c7c7c1]'
          }`}
          aria-label={t('timeLeft')}
        >
          {timedOut ? t('timeUp') : left === null ? '–:––' : formatLeft(left)}
        </div>
      </div>

      <CopyField label={t('exactAmount')} value={payment.amount} display={amountDisplay} large />
      <p className="-mt-3 text-xs text-[color:var(--dim)]">{t('exactAmountHint')}</p>
      {payment.fx && payment.price && (
        <p className="-mt-2 text-xs text-[color:var(--dim)]">
          {t(payment.fx.markupPercent ? 'convertedWithMarkup' : 'converted', {
            price: `${formatNumber(payment.price.amount)} ${payment.price.currency}`,
            rate: `${formatNumber(payment.fx.perUsd, 4)} ${payment.price.currency}`,
            markup: payment.fx.markupPercent,
          })}
        </p>
      )}

      <div className="grid gap-5 sm:grid-cols-[1fr_auto] sm:items-start">
        <CopyField label={t('address')} value={payment.address} />
        {qr && (
          <div className="mx-auto sm:mx-0">
            {/* eslint-disable-next-line @next/next/no-img-element -- a generated data: URL, not an asset to optimise */}
            <img
              src={qr}
              alt={t('qrAlt', { network: payment.chainName })}
              width={132}
              height={132}
              className="rounded-xl bg-white p-1.5"
            />
          </div>
        )}
      </div>

      <div className="note warn flex gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
        <p>
          {t('networkWarning', {
            token: payment.token,
            network: payment.chainName === payment.network ? payment.network : `${payment.chainName} (${payment.network})`,
          })}
        </p>
      </div>

      {/* A browser wallet can pay only what it can be asked for exactly: USDC on Base. */}
      {!timedOut && payment.chain === 'BASE' && payment.token === 'USDC' && (
        <PayFromWallet
          to={payment.address}
          amount={payment.amount}
          signed={signed ? { ...signed, amountRaw: payment.amountRaw } : undefined}
          onSent={onWalletSent}
        />
      )}

      {timedOut ? (
        <div className="space-y-3 rounded-xl border border-[color:var(--line)] bg-white/[0.03] p-4">
          <p className="text-sm text-[color:#c7c7c1]">{t('timeUpHint')}</p>
          <button
            type="button"
            onClick={onRenew}
            disabled={renewing}
            className="btn acc"
          >
            {renewing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t('newInvoice')}
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 text-sm text-[color:var(--dim)]" role="status" aria-live="polite">
          <Loader2 className="h-4 w-4 animate-spin text-[color:var(--accent)]" />
          {t('waiting')}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[color:var(--line-2)] pt-4">
        {payment.chain !== 'TRON' ? (
          <a
            href={payment.paymentUri}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-[color:var(--accent)] "
          >
            <Wallet className="h-4 w-4" /> {t('openWallet')}
          </a>
        ) : (
          <span />
        )}
        <button
          type="button"
          onClick={onChangeNetwork}
          className="text-sm text-[color:var(--dim)] underline-offset-4 hover:text-[color:var(--ink)] hover:underline"
        >
          {t('changeNetwork')}
        </button>
      </div>
    </div>
  )
}
