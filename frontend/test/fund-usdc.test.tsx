import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import FundPage from '@/app/fund/[address]/page'
import messages from '@/messages/en.json'

const address = '0x1111111111111111111111111111111111111111'
vi.mock('next/navigation', () => ({
  useParams: () => ({ address }),
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => '' } }))

function renderPage(status = 200) {
  const request = vi.fn(async () =>
    Response.json({ address, balance: '0', owner: 'agent', pix: true }, { status }),
  )
  vi.stubGlobal('fetch', request)
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <FundPage />
    </NextIntlClientProvider>,
  )
  return request
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getting USDC before a wallet top-up', () => {
  it('only offers the selected route and keeps the address and amount out of it', async () => {
    const request = renderPage()
    const source = await screen.findByRole('combobox', { name: messages.fund.needUsdc })
    const quote = () => screen.queryByRole('link', { name: /Bitpont/ })
    expect(quote()).toBeNull()
    fireEvent.change(screen.getByLabelText(messages.ownWallet.fundAmount), { target: { value: '12.3456' } })
    fireEvent.change(source, { target: { value: 'eth' } })
    expect(quote()).toHaveAttribute('href', 'https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace')
    expect(quote()).toHaveAttribute('target', '_blank')
    expect(quote()).toHaveAttribute('rel', 'noopener noreferrer')
    fireEvent.change(source, { target: { value: 'arbitrum' } })
    expect(quote()).toHaveAttribute('href', 'https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket')
    expect(quote()).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.getByText(messages.fund.quoteHint)).toBeVisible()
    expect(screen.getByLabelText(messages.ownWallet.fundAmount)).toHaveValue('12.3456')
    expect(request).toHaveBeenCalledTimes(1) // Only the wallet lookup.
    fireEvent.change(source, { target: { value: '' } })
    expect(quote()).toBeNull()
  })

  it('forgets the source when switching to PIX and back', async () => {
    renderPage()
    const source = await screen.findByRole('combobox')
    fireEvent.change(source, { target: { value: 'eth' } })
    fireEvent.click(screen.getByText(messages.fund.pixTitle))
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('link', { name: /Bitpont/ })).toBeNull()
    fireEvent.click(screen.getByText(messages.fund.usdcTitle))
    expect(screen.getByRole('combobox')).toHaveValue('')
  })

  it('does not offer a quote for a missing wallet', async () => {
    renderPage(404)
    expect(await screen.findByText(messages.fund.notFound)).toBeVisible()
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})
