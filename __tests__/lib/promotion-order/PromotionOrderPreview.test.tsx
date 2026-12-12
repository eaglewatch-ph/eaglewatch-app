import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'
import type { PromotionOrderData } from '@/lib/promotion-order/format-pure'
import { AUTO_PRINT_IMAGE_WAIT_CAP_MS } from '@/lib/print/useAutoPrint'

// The preview reads `?print=1` through useSearchParams. Back the mock with the real jsdom URL so the test can watch the
// param being stripped by history.replaceState, and re-render to prove the stripped URL does not cancel/re-fire.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}))
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: ({ priority: _p, ...rest }: Record<string, unknown>) => <img {...(rest as object)} alt={String(rest.alt ?? '')} />,
}))

import PromotionOrderPreview from '@/lib/promotion-order/PromotionOrderPreview'

const data: PromotionOrderData = {
  detachmentName: 'Test Site',
  location: 'Test City',
  date: 'August 16, 2025',
  dateRaw: '2025-08-16',
  asOfDate: '2025-08-16',
  siteNames: ['Test Site'],
  // One person on the sheet: an order with nobody on it is deliberately not printable (see the hardening tests).
  rows: [{ employee_id: 'e1', name: 'Cruz, Juan', label: 'DC', allowance_raw: null, start_date: null }],
  permanentOutCount: 0,
  signatories: [],
  referenceNumber: 'PO-TEST',
  generatedAt: '2025-08-16 03:30 PHT',
}

const PATH = '/dashboard/admin/clients/detachments/d1/promotion-order'
const ui = () => <PromotionOrderPreview data={data} downloadHref={`${PATH}/download`} />

// jsdom never loads images, so `complete` is stubbed: tests flip it to model "still loading" vs "already cached".
let imagesComplete = false
Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => imagesComplete })

const withPrintParam = `${PATH}?dets=a,b&print=1&date=2025-08-16`

let printSpy: ReturnType<typeof vi.fn>
beforeEach(() => {
  printSpy = vi.fn()
  vi.stubGlobal('print', printSpy)
  window.history.replaceState(null, '', PATH)
  imagesComplete = false
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('PromotionOrderPreview print', () => {
  it('the Print button opens the print dialog', () => {
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('does not auto-print without ?print=1', async () => {
    vi.useFakeTimers()
    imagesComplete = true
    render(ui())
    fireEvent.load(document.querySelector('img')!)
    await act(async () => { vi.advanceTimersByTime(AUTO_PRINT_IMAGE_WAIT_CAP_MS + 1000) })
    expect(printSpy).not.toHaveBeenCalled()
  })

  it('with ?print=1 waits for the letterhead, prints exactly once, and strips only the print param', () => {
    window.history.replaceState(null, '', withPrintParam)
    const { rerender } = render(ui())
    expect(printSpy).not.toHaveBeenCalled() // image still loading
    expect(window.location.search).toContain('print=1')

    fireEvent.load(document.querySelector('img')!)
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe(PATH)
    const params = new URLSearchParams(window.location.search)
    expect(params.has('print')).toBe(false)
    expect(params.get('dets')).toBe('a,b')
    expect(params.get('date')).toBe('2025-08-16')

    // The stripped URL re-renders the component (useSearchParams changed): must not print again or throw.
    rerender(ui())
    fireEvent.load(document.querySelector('img')!)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('a manual Print click during ?print=1 consumes the auto-print: no second dialog after the image loads or the cap', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', withPrintParam)
    render(ui())
    expect(printSpy).not.toHaveBeenCalled() // letterhead still loading
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(new URLSearchParams(window.location.search).has('print')).toBe(false)
    fireEvent.load(document.querySelector('img')!)
    await act(async () => { vi.advanceTimersByTime(AUTO_PRINT_IMAGE_WAIT_CAP_MS + 1000) })
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('a native print (⌘P → beforeprint) during ?print=1 consumes the auto-print: the hook never opens a second dialog', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', withPrintParam)
    render(ui())
    window.dispatchEvent(new Event('beforeprint')) // what the browser fires when the user presses ⌘P
    expect(new URLSearchParams(window.location.search).has('print')).toBe(false)
    fireEvent.load(document.querySelector('img')!)
    await act(async () => { vi.advanceTimersByTime(AUTO_PRINT_IMAGE_WAIT_CAP_MS + 1000) })
    expect(printSpy).not.toHaveBeenCalled()
  })

  it('the normal auto-print strips the param exactly once, even though its own print fires beforeprint', () => {
    printSpy.mockImplementation(() => window.dispatchEvent(new Event('beforeprint')))
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    window.history.replaceState(null, '', withPrintParam)
    replaceSpy.mockClear()
    render(ui())
    fireEvent.load(document.querySelector('img')!)
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    replaceSpy.mockRestore()
  })

  it('the Print button without ?print=1 prints and leaves the URL alone', () => {
    window.history.replaceState(null, '', `${PATH}?dets=a,b`)
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(window.location.search).toBe('?dets=a,b')
  })

  it('prints immediately when the images are already loaded', () => {
    imagesComplete = true
    window.history.replaceState(null, '', withPrintParam)
    render(ui())
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('prints anyway once the wait cap passes with an image stuck', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', withPrintParam)
    render(ui())
    await act(async () => { vi.advanceTimersByTime(AUTO_PRINT_IMAGE_WAIT_CAP_MS - 1) })
    expect(printSpy).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(2) })
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('unmounting before the images settle cancels the print and leaves the URL alone', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', withPrintParam)
    const { unmount } = render(ui())
    const img = document.querySelector('img')!
    unmount()
    img.dispatchEvent(new Event('load'))
    await act(async () => { vi.advanceTimersByTime(AUTO_PRINT_IMAGE_WAIT_CAP_MS + 1000) })
    expect(printSpy).not.toHaveBeenCalled()
    expect(window.location.search).toContain('print=1')
  })
})
