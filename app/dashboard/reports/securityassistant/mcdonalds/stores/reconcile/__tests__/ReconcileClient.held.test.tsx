import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const link = vi.fn()
const bulk = vi.fn()
vi.mock('../actions', () => ({
  linkDetachmentToStore: (...a: unknown[]) => link(...a),
  undoLink: vi.fn(),
  unlinkStorePair: vi.fn(),
  classifyDetachment: vi.fn(),
  bulkConfirmHighConfidence: (...a: unknown[]) => bulk(...a),
}))
let search = ''
const replace = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace }),
  useSearchParams: () => new URLSearchParams(search),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile',
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../ReconcileMapPanel', () => ({ default: () => null }))

import ReconcileClient from '../ReconcileClient'
import { compareReconRows, type ReconRow } from '../types'

const store = (id: string) => ({ id, store_code: `C-${id}`, store_name: `Store ${id}`, region: null, pc: null, agency: null })
const row = (id: string, score: number, heldCount?: number, status = 'operational'): ReconRow => ({
  detachment: { id: `d-${id}`, name: `Det ${id}`, status, city: null, area: null, latitude: null, longitude: null, store_code: null },
  candidates: [{ store: store(id), score, band: 'medium' }],
  saName: null,
  coverage: { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null },
  heldCount,
})
const counts = { activeTotal: 10, activeLinked: 4, activeResolved: 4, activeFranchise: 0 }
const report = { classified: [], storesOursUnlinked: [], storesLinkedElsewhere: [] }
const closedStore = { ...store('x'), store_name: 'Closed Store', closed_at: '2026-11-12T16:00:00Z' } // closed 2026-11-13 PHT
const ui = (rows: ReconRow[], heldFailed = false, closedStores = [] as (typeof closedStore)[]) => (
  <ReconcileClient initialRows={rows} linkedRows={[]} unlinkedStores={[]} closedStores={closedStores} report={report} counts={counts} canEdit today="2026-11-13" asOf="2026-11-13T04:00:00Z" canOpenAdmin={false} heldFailed={heldFailed} />
)

beforeEach(() => { search = ''; link.mockResolvedValue({ ok: true, data: { storeCode: 'x', saName: null } }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('held UIR counts on the reconcile screen', () => {
  it('shows "N approved UIRs held — not linked" only on rows that have held UIRs', () => {
    render(ui([row('a', 70, 3), row('b', 60, 1), row('c', 50, 0), row('d', 40)]))
    expect(screen.getByText('3 approved UIRs held — not linked')).toBeInTheDocument()
    expect(screen.getByText('1 approved UIR held — not linked')).toBeInTheDocument()
    expect(screen.getAllByText(/approved UIRs? held/)).toHaveLength(2)
  })

  it('"Has held UIRs" filter keeps only rows with a held count and writes ?held=1 shallow', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState')
    render(ui([row('a', 70, 3), row('c', 50, 0)]))
    const btn = screen.getByRole('button', { name: /Has held UIRs \(1\)/ })
    fireEvent.click(btn)
    expect(replaceState).toHaveBeenCalledWith(null, '', expect.stringContaining('held=1'))
    expect(replace).not.toHaveBeenCalled()
    replaceState.mockRestore()
  })

  it('?held=1 pre-applies the filter', () => {
    search = 'held=1'
    render(ui([row('a', 70, 3), row('c', 50, 0)]))
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.queryByText('Det c')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Has held UIRs/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('the button counts held rows in the current view (status filter applies), so pressing it shows that many', () => {
    search = 'held=1'
    render(ui([row('a', 70, 3), row('t', 60, 2, 'terminated'), row('c', 50, 0)]))
    // Default status on the queue is Active: the terminated detachment's held UIRs are not in this view.
    expect(screen.getByRole('button', { name: 'Has held UIRs (1)' })).toBeInTheDocument()
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.queryByText('Det t')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    expect(screen.getByRole('button', { name: 'Has held UIRs (2)' })).toBeInTheDocument()
    expect(screen.getByText('Det t')).toBeInTheDocument()
    expect(screen.queryByText('Det c')).not.toBeInTheDocument()
  })

  it('default order is held count desc, then match score desc', () => {
    const rows = [row('lo', 95, 0), row('few', 50, 1), row('many', 40, 5), row('mid', 99)]
    expect(rows.sort(compareReconRows).map((r) => r.detachment.id)).toEqual(['d-many', 'd-few', 'd-mid', 'd-lo'])
  })

  it('a failed count read shows the fixed retry text, disables the filter, and linking still works', async () => {
    search = 'held=1'
    render(ui([row('a', 70), row('c', 50)], true))
    expect(screen.getByText("Couldn't load held UIR counts — reload and try again.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Has held UIRs/ })).toBeDisabled()
    // ?held=1 is ignored while counts are unavailable: both rows stay.
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.getByText('Det c')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm' })[0])
    await waitFor(() => expect(link).toHaveBeenCalledWith({ detachmentId: 'd-a', storeId: 'a', expectUnclassified: true }))
  })

  it('heldFailed is a snapshot with the rows: fresh props alone do not flip it; the next resync adopts it', async () => {
    const high = (id: string, score: number, heldCount?: number): ReconRow => {
      const r = row(id, score, heldCount)
      return { ...r, candidates: [{ store: store(id), score, band: 'high' }] }
    }
    bulk.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const view = render(ui([high('a', 90), high('c', 91)], true))
    const retry = "Couldn't load held UIR counts — reload and try again."
    expect(screen.getByText(retry)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Has held UIRs/ })).toBeDisabled()
    // A revalidation lands with a healthy read, but nothing asked for a resync: the rows have no counts, so the line and the
    // disabled button must stay with them.
    view.rerender(ui([high('a', 90, 3), high('c', 91, 0)], false))
    expect(screen.getByText(retry)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Has held UIRs/ })).toBeDisabled()
    // A rejected bulk confirm asks for a resync; the next fresh props are adopted whole (rows AND the heldFailed flag).
    fireEvent.click(screen.getByRole('button', { name: /Confirm all High-confidence/ }))
    fireEvent.click(await dialogBtn('Link'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    view.rerender(ui([high('a', 90, 3), high('c', 91, 0)], false))
    await waitFor(() => expect(screen.queryByText(retry)).toBeNull())
    expect(screen.getByRole('button', { name: 'Has held UIRs (1)' })).toBeEnabled()
  })

  // Last on purpose: useUrlParams keeps a module-level optimistic copy of the URL it just wrote, which would leak into a later test.
  it('opening a summary tile clears ?held=1 from the URL (shallow), so the held filter does not leak into the new view', () => {
    search = 'held=1'
    const replaceState = vi.spyOn(window.history, 'replaceState')
    render(ui([row('a', 70, 3), row('c', 50, 0)]))
    fireEvent.click(screen.getByText('Intentionally unlinked'))
    expect(replaceState).toHaveBeenCalled()
    const url = String(replaceState.mock.calls.at(-1)?.[2])
    expect(url).not.toContain('held')
    expect(replace).not.toHaveBeenCalled()
    replaceState.mockRestore()
  })
})

describe('closed stores in the manual picker', () => {
  const search = (rows: ReconRow[]) => {
    render(ui(rows, false, [closedStore]))
    for (const input of screen.getAllByPlaceholderText(/Manual: search/)) fireEvent.change(input, { target: { value: 'Closed' } })
  }
  it('offers a closed store to a post whose latest unsent incident is on or before its closure day', () => {
    search([{ ...row('a', 70, 3), latestUnsentDay: '2026-11-13' }])
    expect(screen.getByRole('button', { name: /Closed Store/ })).toBeInTheDocument()
  })
  it('hides it when the latest unsent incident is after the closure day, or the post has none', () => {
    search([{ ...row('a', 70, 3), latestUnsentDay: '2026-11-14' }, row('b', 60, 0)])
    expect(screen.queryByRole('button', { name: /Closed Store/ })).toBeNull()
  })
})
