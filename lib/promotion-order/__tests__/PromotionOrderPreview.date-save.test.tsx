import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import type { PromotionOrderData } from '@/lib/promotion-order/format-pure'

// #2267: the picker's date save, rejected. A signed-out rejection shows the signed-out note and does NOT re-read the page
// (a session-less GET redirects to /login and would overwrite the note); any other rejection shows the fixed retry text
// and re-reads once through the safe refresh.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

// Spy on what the component asks the safe refresh for (the real helper still runs behind it).
const safeRefreshSpy = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui/safe-refresh', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ui/safe-refresh')>()
  return {
    ...real,
    useSafeRefresh: () => {
      const inner = real.useSafeRefresh()
      return (opts?: Parameters<typeof inner>[0]) => { safeRefreshSpy(opts); return inner(opts) }
    },
  }
})

import PromotionOrderPreview, { DATE_SAVE_FAILED_TEXT } from '@/lib/promotion-order/PromotionOrderPreview'

// An empty order keeps the sheet out of the way; the toolbar's date picker is what these tests drive.
const data: PromotionOrderData = {
  detachmentName: 'Site A', siteNames: ['Site A'], location: 'X', date: 'November 6, 2026', dateRaw: '2026-11-06', asOfDate: '2026-11-06',
  rows: [], permanentOutCount: 0, signatories: [], referenceNumber: 'PO-1', generatedAt: '2026-11-06 03:30 PHT',
}

const persist = vi.fn()
function renderPreview() {
  return render(
    <PromotionOrderPreview data={data} downloadHref="/dl" dateControl={{ value: '2026-11-06', persist }} />,
  )
}
async function pickDate(value: string) {
  const input = screen.getByLabelText(/Order date/) as HTMLInputElement
  await act(async () => {
    fireEvent.change(input, { target: { value } })
    fireEvent.blur(input) // blur commits at once, skipping the debounce
  })
}

beforeEach(() => {
  stubPing()
  refresh.mockReset()
  safeRefreshSpy.mockReset()
  persist.mockReset()
  for (const f of Object.values(toast)) f.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('PromotionOrderPreview date save rejection', () => {
  it('signed out: shows the signed-out note and does not re-read the page', async () => {
    persist.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderPreview()
    await pickDate('2026-11-20')
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(screen.queryByText(DATE_SAVE_FAILED_TEXT)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('ordinary rejection: shows the fixed retry text and re-reads once', async () => {
    persist.mockRejectedValue(new Error('network down'))
    renderPreview()
    await pickDate('2026-11-20')
    expect(await screen.findByText(DATE_SAVE_FAILED_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(/network down/)).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// setDetachmentPromotionOrderDate revalidates the page on ok, so the action response already carries the fresh sheet (h21): a second refresh would
// render the whole page twice. A returned error revalidated nothing: it refreshes only when an earlier rejected save left the recovery refresh owed.
describe('PromotionOrderPreview date save, returned result', () => {
  it('ok: no refresh of its own (the action revalidated)', async () => {
    persist.mockResolvedValue({ ok: true })
    renderPreview()
    await pickDate('2026-11-20')
    expect(await screen.findByText('Saved as default ✓')).toBeInTheDocument()
    await settleProbes()
    expect(safeRefreshSpy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error, nothing owed: shows the error, no refresh', async () => {
    persist.mockResolvedValue({ error: 'Could not save the order date.' })
    renderPreview()
    await pickDate('2026-11-20')
    expect(await screen.findByText('Could not save the order date.')).toBeInTheDocument()
    await settleProbes()
    expect(safeRefreshSpy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error after an earlier unreachable rejection: the owed refresh runs once', async () => {
    const ping = stubPing({ reachable: false })
    persist.mockRejectedValueOnce(new Error('network down'))
    renderPreview()
    await pickDate('2026-11-20')
    expect(await screen.findByText(DATE_SAVE_FAILED_TEXT)).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    safeRefreshSpy.mockClear()

    ping.setReachable(true)
    persist.mockResolvedValueOnce({ error: 'Could not save the order date.' })
    await pickDate('2026-11-21')
    expect(await screen.findByText('Could not save the order date.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(safeRefreshSpy).toHaveBeenCalledTimes(1)
  })
})
