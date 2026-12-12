import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import type { PromotionOrderData } from '@/lib/promotion-order/format-pure'

const { refresh, push, breadcrumb } = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: ({ priority: _p, ...rest }: Record<string, unknown>) => <img {...(rest as object)} alt={String(rest.alt ?? '')} />,
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

import PromotionOrderPreview, {
  PromotionOrderLoadFailed,
  DATE_COMMIT_DEBOUNCE_MS,
  DATE_SAVE_FAILED_TEXT,
} from '@/lib/promotion-order/PromotionOrderPreview'

const ROW = { employee_id: 'e1', name: 'Cruz, Juan', label: 'DC', allowance_raw: null, start_date: null }
const base: PromotionOrderData = {
  detachmentName: 'Test Site',
  siteNames: ['Test Site'],
  location: 'Test City',
  date: 'August 16, 2025',
  dateRaw: '2025-08-16',
  asOfDate: '2025-08-16',
  rows: [ROW],
  permanentOutCount: 0,
  signatories: [],
  referenceNumber: 'PO-TEST',
  generatedAt: '2025-08-16 03:30 PHT',
}
const PATH = '/dashboard/admin/clients/detachments/d1/promotion-order'

let imagesComplete = true
Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => imagesComplete })

let printSpy: ReturnType<typeof vi.fn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  vi.mocked(toast.error).mockClear()
  printSpy = vi.fn()
  vi.stubGlobal('print', printSpy)
  window.history.replaceState(null, '', PATH)
  imagesComplete = true
  refresh.mockClear()
  push.mockClear()
  breadcrumb.mockClear()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Persist = (d: string) => Promise<{ ok: true } | { error: string }>
const okPersist = () => vi.fn<Persist>(async () => ({ ok: true }))
const dateInput = () => screen.getByLabelText(/Order date/) as HTMLInputElement
const type = (v: string) => fireEvent.change(dateInput(), { target: { value: v } })
const downloadDisabled = () => screen.getByText('Download PDF').getAttribute('aria-disabled') === 'true'

function renderPersist(persist: Persist, data: Partial<PromotionOrderData> = {}) {
  return render(
    <PromotionOrderPreview
      data={{ ...base, ...data }}
      downloadHref={`${PATH}/download`}
      dateControl={{ value: '2025-08-16', persist }}
    />,
  )
}

describe('order-date picker: only a complete, in-range date is committed', () => {
  it('never persists the partial years emitted while typing a year, nor an out-of-range one', async () => {
    vi.useFakeTimers()
    const persist = okPersist()
    renderPersist(persist)
    for (const v of ['0002-08-16', '0020-08-16', '0202-08-16', '1999-08-16', '2101-08-16']) {
      type(v)
      await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS * 3) })
      fireEvent.blur(dateInput())
    }
    expect(persist).not.toHaveBeenCalled()
  })

  it('clearing the input on blur clears the saved date, but a half-typed (bad-input) empty value does not', async () => {
    const persist = okPersist()
    renderPersist(persist)
    // Chrome reports value "" for both a cleared input and one mid-edit; `validity.badInput` tells them apart.
    Object.defineProperty(dateInput(), 'validity', { configurable: true, value: { badInput: true } })
    type('')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(persist).not.toHaveBeenCalled()
    Object.defineProperty(dateInput(), 'validity', { configurable: true, value: { badInput: false } })
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith('')
  })

  it('an undated order lets the user pin the date the picker shows (today) as the default', async () => {
    const persist = okPersist()
    renderPersist(persist, { dateRaw: null })
    type('2025-08-17')
    type('2025-08-16') // back to the displayed value: an explicit pick, nothing is saved yet
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith('2025-08-16')
  })

  it('focusing and leaving the picker without changing it never saves (an undated site is not pinned to today)', async () => {
    const persist = okPersist()
    renderPersist(persist, { dateRaw: null })
    fireEvent.focus(dateInput())
    await act(async () => { fireEvent.blur(dateInput()) })
    await act(async () => { fireEvent.keyDown(dateInput(), { key: 'Enter' }) })
    expect(persist).not.toHaveBeenCalled()
    expect(dateInput().value).toBe('2025-08-16')
  })

  it('commits a full valid date once after the debounce, and not again on blur', async () => {
    vi.useFakeTimers()
    const persist = okPersist()
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS - 1) })
    expect(persist).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(2) })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith('2026-03-05')
    fireEvent.blur(dateInput())
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS * 3) })
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('commits immediately on blur and on Enter, cancelling the debounce (still once)', async () => {
    vi.useFakeTimers()
    const persist = okPersist()
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(persist).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS * 3) })
    expect(persist).toHaveBeenCalledTimes(1)

    type('2027-01-02')
    await act(async () => { fireEvent.keyDown(dateInput(), { key: 'Enter' }) })
    expect(persist).toHaveBeenCalledTimes(2)
    expect(persist).toHaveBeenLastCalledWith('2027-01-02')
  })

  it('does not remount the input mid-typing (the element and its draft survive a server value change)', async () => {
    vi.useFakeTimers()
    const persist = okPersist()
    const { rerender } = renderPersist(persist)
    const el = dateInput()
    type('0002-08-16')
    rerender(
      <PromotionOrderPreview data={{ ...base, dateRaw: '2025-09-09' }} downloadHref={`${PATH}/download`} dateControl={{ value: '2025-09-09', persist }} />,
    )
    expect(dateInput()).toBe(el)
    expect(dateInput().value).toBe('0002-08-16') // the user's half-typed draft is not overwritten
  })

  it('adopts the server date when the user has not edited', () => {
    const persist = okPersist()
    const { rerender } = renderPersist(persist)
    rerender(
      <PromotionOrderPreview data={{ ...base, dateRaw: '2025-09-09' }} downloadHref={`${PATH}/download`} dateControl={{ value: '2025-09-09', persist }} />,
    )
    expect(dateInput().value).toBe('2025-09-09')
  })

  it('cluster mode: partial years never navigate; a full date navigates once with ?date=', async () => {
    vi.useFakeTimers()
    render(
      <PromotionOrderPreview
        data={base}
        downloadHref={`${PATH}/download`}
        dateControl={{ value: '2025-08-16', navBaseHref: `${PATH}?dets=a,b` }}
      />,
    )
    type('0002-08-16')
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS * 2) })
    fireEvent.blur(dateInput())
    expect(push).not.toHaveBeenCalled()
    type('2026-03-05')
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS + 1) })
    fireEvent.blur(dateInput())
    expect(push).toHaveBeenCalledTimes(1)
    expect(push).toHaveBeenCalledWith(`${PATH}?dets=a,b&date=2026-03-05`)
  })
})

describe('while a date save / navigation is pending', () => {
  it('during the debounce window (typed, not yet committed) Print / Download are disabled and ?print=1 does not auto-print the old date', async () => {
    vi.useFakeTimers()
    imagesComplete = false // letterhead still loading
    window.history.replaceState(null, '', `${PATH}?print=1`)
    const persist = okPersist()
    renderPersist(persist)
    type('2026-03-05')
    expect(persist).not.toHaveBeenCalled() // still inside the debounce
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(downloadDisabled()).toBe(true)
    fireEvent.load(document.querySelector('img')!)
    expect(printSpy).not.toHaveBeenCalled()
    expect(window.location.search).toContain('print=1') // not stripped either
    await act(async () => { vi.advanceTimersByTime(DATE_COMMIT_DEBOUNCE_MS + 1) })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it('typing a partial year after a valid date ends the debounce window and re-enables Print', () => {
    vi.useFakeTimers()
    renderPersist(okPersist())
    type('2026-03-05')
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    type('0002-03-05')
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it('disables Print and Download PDF, and re-enables them when the save settles', async () => {
    let resolve!: (v: { ok: true }) => void
    const persist = vi.fn<Persist>(() => new Promise((r) => { resolve = r }))
    renderPersist(persist)
    const print = screen.getByRole('button', { name: 'Print' })
    expect(print).toBeEnabled()
    expect(downloadDisabled()).toBe(false)

    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(print).toBeDisabled()
    expect(downloadDisabled()).toBe(true)
    expect(screen.getByText('Download PDF').getAttribute('href')).toBeNull()

    await act(async () => { resolve({ ok: true }) })
    expect(print).toBeEnabled()
    expect(downloadDisabled()).toBe(false)
  })

  it('does not auto-print a pending ?print=1 while the save is in flight', async () => {
    imagesComplete = false // letterhead still loading when the user changes the date
    window.history.replaceState(null, '', `${PATH}?print=1`)
    let resolve!: (v: { ok: true }) => void
    const persist = vi.fn<Persist>(() => new Promise((r) => { resolve = r }))
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    fireEvent.load(document.querySelector('img')!)
    expect(printSpy).not.toHaveBeenCalled()
    // Settle it: React entangles async transitions, so a never-settling one would leak pending state into later tests.
    await act(async () => { resolve({ ok: true }) })
  })

  it('cluster navigation is wrapped in the same pending state', async () => {
    render(
      <PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} dateControl={{ value: '2025-08-16', navBaseHref: `${PATH}?dets=a,b` }} />,
    )
    // router.push (mocked) returns instantly, so the transition ends at once; assert it ran inside startTransition by
    // observing that the push happened and the controls are usable again afterwards.
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(push).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
    // Nothing clears a status set for the navigation once it lands, so none may be left behind.
    expect(screen.queryByText('Updating…')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a rejecting save shows fixed text (never the exception text), leaves a breadcrumb and refreshes once', async () => {
    const persist = vi.fn<Persist>(async () => { throw new Error('Failed to find Server Action "abc123"') })
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(screen.getByText(DATE_SAVE_FAILED_TEXT)).toBeInTheDocument()
    expect(DATE_SAVE_FAILED_TEXT).toBe("Couldn't save the date — try again.")
    expect(document.body.textContent).not.toContain('abc123')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'promotion-order:save-date')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Print' })).toBeEnabled()
  })

  it('a rejecting save with the server unreachable: fixed text stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    const persist = vi.fn<Persist>(async () => { throw new Error('Failed to find Server Action "abc123"') })
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByText(DATE_SAVE_FAILED_TEXT)).toBeInTheDocument()
    await waitFor(() => expect(dateInput()).toBeEnabled())
  })

  it('a rejected save can be retried (the same date commits again)', async () => {
    const persist = vi.fn<Persist>().mockRejectedValueOnce(new Error('x')).mockResolvedValue({ ok: true })
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(persist).toHaveBeenCalledTimes(2)
  })

  it('an { error } result shows its own actionable message', async () => {
    const persist = vi.fn<Persist>(async () => ({ error: 'Enter a valid order date (year 2000–2100).' }))
    renderPersist(persist)
    type('2026-03-05')
    await act(async () => { fireEvent.blur(dateInput()) })
    expect(screen.getByText('Enter a valid order date (year 2000–2100).')).toBeInTheDocument()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('an order with nobody on it', () => {
  it('never auto-prints with ?print=1, drops the param, and disables Print and Download PDF', () => {
    window.history.replaceState(null, '', `${PATH}?dets=a,b&print=1`)
    render(<PromotionOrderPreview data={{ ...base, rows: [] }} downloadHref={`${PATH}/download`} />)
    expect(printSpy).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(downloadDisabled()).toBe(true)
    const params = new URLSearchParams(window.location.search)
    expect(params.has('print')).toBe(false)
    expect(params.get('dets')).toBe('a,b')
  })

  it('says nobody is assigned when no assignment was dropped', () => {
    render(<PromotionOrderPreview data={{ ...base, rows: [], permanentOutCount: 0 }} downloadHref={`${PATH}/download`} />)
    expect(screen.getAllByText('No one is assigned to this site yet.').length).toBeGreaterThan(0)
    expect(screen.queryByText('Everyone assigned here is marked permanently out.')).toBeNull()
  })

  it('says everyone is permanently out when assignments were dropped for that reason', () => {
    render(<PromotionOrderPreview data={{ ...base, rows: [], permanentOutCount: 3 }} downloadHref={`${PATH}/download`} />)
    expect(screen.getAllByText('Everyone assigned here is marked permanently out.').length).toBeGreaterThan(0)
    expect(screen.queryByText('No one is assigned to this site yet.')).toBeNull()
  })

  it('a non-empty order still auto-prints (guard against the suppression leaking)', () => {
    window.history.replaceState(null, '', `${PATH}?print=1`)
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })
})

describe('Edit signatories', () => {
  const editLink = () => screen.getByRole('link', { name: 'Edit signatories' })
  const blurAway = () => window.dispatchEvent(new Event('focus'))

  it('refreshes the sheet once when the window regains focus after the click', async () => {
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    blurAway() // focus with no click: nothing to refresh
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    fireEvent.click(editLink())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // the click alone does not
    blurAway()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    blurAway()
    document.dispatchEvent(new Event('visibilitychange'))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1) // once per click
  })

  it('arms again on the next click', async () => {
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    fireEvent.click(editLink())
    blurAway()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    fireEvent.click(editLink())
    blurAway()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('server unreachable on return: no refresh, no toast (silent), and it stays armed so the NEXT focus refreshes', async () => {
    ping.setReachable(false)
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    fireEvent.click(editLink())
    blurAway()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    ping.setReachable(true)
    blurAway()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('also refreshes when the tab becomes visible again, but not while it is hidden', async () => {
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    fireEvent.click(editLink())
    const vis = vi.spyOn(document, 'visibilityState', 'get')
    vis.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    vis.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    vis.mockRestore()
  })

  it('removes its listeners on unmount', async () => {
    const { unmount } = render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} />)
    fireEvent.click(editLink())
    unmount()
    blurAway()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('"Using today\'s date" hint', () => {
  const SITE_HINT = "Using today's date — not saved as this site's default."
  it('shows next to the picker only when the saved date is null', () => {
    renderPersist(okPersist(), { dateRaw: null })
    expect(screen.getByText(SITE_HINT)).toBeInTheDocument()
    cleanup()
    renderPersist(okPersist(), { dateRaw: '2025-08-16' })
    expect(screen.queryByText(SITE_HINT)).toBeNull()
  })

  it('employee entry point: shows the hint with a link to the profile only when undated', () => {
    const href = '/dashboard/admin/human-resources/employees/e1?tab=supervisor-profile'
    render(<PromotionOrderPreview data={{ ...base, dateRaw: null }} downloadHref={`${PATH}/download`} dateSourceHref={href} />)
    expect(document.body.textContent).toContain("Using today's date — set the Promotion Order date on the supervisor's profile.")
    expect(screen.getByRole('link', { name: "supervisor's profile" })).toHaveAttribute('href', href)
    cleanup()
    render(<PromotionOrderPreview data={base} downloadHref={`${PATH}/download`} dateSourceHref={href} />)
    expect(document.body.textContent).not.toContain("Using today's date")
  })

  it('employee hint link also refreshes the sheet when the user returns', async () => {
    render(<PromotionOrderPreview data={{ ...base, dateRaw: null }} downloadHref={`${PATH}/download`} dateSourceHref="/p" />)
    fireEvent.click(screen.getByRole('link', { name: "supervisor's profile" }))
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('PromotionOrderLoadFailed', () => {
  it('shows the failure text with no sheet, Print or Download, and Refresh retries', async () => {
    window.history.replaceState(null, '', `${PATH}?print=1`)
    render(<PromotionOrderLoadFailed />)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this promotion order — refresh to try again.")
    expect(screen.queryByRole('button', { name: 'Print' })).toBeNull()
    expect(screen.queryByText('Download PDF')).toBeNull()
    expect(document.querySelector('article')).toBeNull()
    expect(printSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('Refresh with the server unreachable: no refresh and the connection toast is shown', async () => {
    ping.setReachable(false)
    render(<PromotionOrderLoadFailed />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})
