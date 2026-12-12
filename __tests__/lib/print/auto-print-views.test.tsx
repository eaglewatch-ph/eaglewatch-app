import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, type RenderResult } from '@testing-library/react'
import type { ReactElement } from 'react'
import type { DdoPageData } from '@/lib/ddo/types'
import type { PayrollGrid } from '@/lib/sa-payroll/grid-builder'
import { printProps } from '@/app/dashboard/admin/deployment/guard-movement/[id]/print/__tests__/print-fixture'

// Every HTML print view that auto-opens the print dialog must wait for its letterhead / signature images (a fixed
// timer printed them blank), print exactly once, honour its own "don't auto-print" switch, and let a manual Print
// click stand in for the pending auto-print. One contract, run against each view.

const h = vi.hoisted(() => ({ view: null as string | null }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(h.view ? `view=${h.view}` : ''),
}))
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: ({ priority: _p, ...rest }: Record<string, unknown>) => <img {...(rest as object)} alt={String(rest.alt ?? '')} />,
}))

import PrintView from '@/app/dashboard/admin/deployment/guard-movement/[id]/print/PrintView'
import RecordPrintView from '@/app/dashboard/admin/deployment/guard-movement/[id]/record-print/RecordPrintView'
import BulkDdoPrintView from '@/app/dashboard/admin/clients/detachments/[id]/ddo/print/BulkDdoPrintView'
import CombinedDdoPrintView from '@/app/dashboard/admin/materials/duty-detail-order/print/CombinedDdoPrintView'
import PayrollPrintView from '@/app/dashboard/reports/securityassistant/payroll/print/PayrollPrintView'

// jsdom never loads images, so `complete` is stubbed: false = still loading, true = already cached.
let imagesComplete = false
Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => imagesComplete })

const ddoPage: DdoPageData = {
  agencyEmail: 'a@b.c', ddoNo: 'DDO-1', dateLong: 'October 09, 2026', durationLabel: 'Oct 9 to Oct 10',
  place: 'Store One', shiftLabel: 'Day Shift',
  signatories: {
    presidentName: 'Pres', presidentTitle: 'President', presidentSignatureUrl: '',
    opsManagerName: 'Ops', opsManagerTitle: 'Ops Manager', opsManagerSignatureUrl: '',
    custodianName: 'Cus', custodianTitle: 'Custodian', custodianSignatureUrl: '',
    adminOfficerName: 'Adm', adminOfficerTitle: 'Admin Officer', adminOfficerSignatureUrl: '',
  },
  rows: [{ name: 'Dela Cruz, Juan', designation: 'SG', firearm: { kind: '—', makeCal: '—', serial: '—', validity: '—' } }],
}

const emptyGrid = {
  startDate: '2026-10-01', endDate: '2026-10-07', dates: [], hours: [], cells: {}, shading: {}, dailyLedger: {},
  ledger: {
    totals: {
      workedMins: 0, regularMins: 0, otMins: 0, dayOffWorkMins: 0, idleMins: 0, dayOffCount: 0, coverupCount: 0,
      coverupMins: 0, bucketMins: { mcdo: 0, operation: 0, admin: 0 },
    },
  },
} as unknown as PayrollGrid

type View = { name: string; ui: () => ReactElement; hasViewParam: boolean }
const imageViews: View[] = [
  { name: 'single AO PrintView', hasViewParam: true, ui: () => <PrintView {...printProps()} signatureImages={{}} /> },
  {
    name: 'RecordPrintView', hasViewParam: true,
    ui: () => (
      <RecordPrintView
        movementLabel="Transfer" statusLabel="Approved" guard={{ full_name: 'Dela Cruz, Juan', guard_code: 'G-100', position: 'SG' }}
        detachment="Store One" effectiveDate="2026-10-09" expectedReturn="" reason="" remarks="" submittedBy="Sup"
        submittedAt="2026-10-08" reference="GM-1" timeline={[]}
      />
    ),
  },
  { name: 'BulkDdoPrintView', hasViewParam: true, ui: () => <BulkDdoPrintView pages={[ddoPage]} signatureImages={{}} voidLabel={null} /> },
  {
    name: 'CombinedDdoPrintView', hasViewParam: true,
    ui: () => <CombinedDdoPrintView groups={[{ pages: [ddoPage], voidLabel: null }]} signatureImages={{}} />,
  },
]

let printSpy: ReturnType<typeof vi.fn>
const mount = (v: View): RenderResult => render(v.ui())
const loadAllImages = (c: HTMLElement) => c.querySelectorAll('img').forEach((img) => fireEvent.load(img))

beforeEach(() => {
  h.view = null
  imagesComplete = false
  printSpy = vi.fn()
  vi.stubGlobal('print', printSpy)
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each(imageViews)('$name auto-print', (view) => {
  it('renders at least one image to wait for', () => {
    const { container } = mount(view)
    expect(container.querySelectorAll('img').length).toBeGreaterThan(0)
  })

  it('does not print while an image is still loading, then prints exactly once after it loads', () => {
    const { container } = mount(view)
    vi.advanceTimersByTime(2000) // the old 250-300 ms timer would have fired long ago
    expect(printSpy).not.toHaveBeenCalled()
    loadAllImages(container)
    expect(printSpy).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(20_000)
    loadAllImages(container)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('prints straight away when every image is already cached', () => {
    imagesComplete = true
    mount(view)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('a manual Print click during the wait gives one dialog in total', () => {
    const { container } = mount(view)
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
    loadAllImages(container)
    vi.advanceTimersByTime(20_000)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('unmounting before the images settle never opens the dialog', () => {
    const { container, unmount } = mount(view)
    const imgs = Array.from(container.querySelectorAll('img'))
    unmount()
    imgs.forEach((img) => img.dispatchEvent(new Event('load')))
    vi.advanceTimersByTime(20_000)
    expect(printSpy).not.toHaveBeenCalled()
  })

  it('?view=1 never auto-prints, but the Print button still works', () => {
    h.view = '1'
    const { container } = mount(view)
    loadAllImages(container)
    vi.advanceTimersByTime(20_000)
    expect(printSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
  })
})

describe('PayrollPrintView auto-print (no images on the page)', () => {
  const ui = () => (
    <PayrollPrintView
      grid={emptyGrid} saName="Sa Name" periodCode="2026-10-A" startDate="2026-10-01" endDate="2026-10-07"
      reviewStatus="approved" submittedAt={null}
    />
  )

  it('has no image to wait for and prints once on mount', () => {
    const { container } = render(ui())
    expect(container.querySelectorAll('img')).toHaveLength(0)
    expect(printSpy).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(20_000)
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  it('the Print button prints again on demand (the auto-print is already spent)', () => {
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: 'Print' }))
    expect(printSpy).toHaveBeenCalledTimes(2)
  })
})
