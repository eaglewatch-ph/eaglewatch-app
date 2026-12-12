import { StrictMode } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const link = vi.fn()
const unlink = vi.fn()
const unlinkPair = vi.fn()
const change = vi.fn()
const editStore = vi.fn()
vi.mock('../actions', () => ({
  editRovingStore: (...a: unknown[]) => editStore(...a),
  linkDetachmentToStore: (...a: unknown[]) => link(...a),
  undoLink: (...a: unknown[]) => unlink(...a),
  unlinkStorePair: (...a: unknown[]) => unlinkPair(...a),
  classifyDetachment: vi.fn(),
  changeClassification: (...a: unknown[]) => change(...a),
  bulkConfirmHighConfidence: vi.fn(),
}))
const refresh = vi.fn()
const safeRefresh = vi.fn()
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => false }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile',
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../ReconcileMapPanel', () => ({ default: () => null }))

import ReconcileClient from '../ReconcileClient'
import type { ReconRow, LinkedRow, ClassifiedRow, StoreLite } from '../types'

const cov = (posted = 0, onShift = 0, lastSoundoffDate: string | null = null) => ({ posted, postedNames: [], onShift, lastSoundoffDate })
const UNAVAILABLE = { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null, unavailable: true }
const det = (id: string, status = 'operational', name = `Det ${id}`) =>
  ({ id, name, status, city: null, area: null, latitude: null, longitude: null, store_code: null })
const store = (id: string, closed_at: string | null = null) =>
  ({ id, store_code: `C-${id}`, store_name: `Store ${id}`, region: 'NCR', pc: 'PC1', agency: null, closed_at })
const qrow = (id: string, over: { status?: string; band?: 'high' | 'medium' | 'low'; closed?: boolean; coverage?: ReturnType<typeof cov> } = {}): ReconRow => ({
  detachment: det(id, over.status),
  candidates: [{ store: store(id, over.closed ? '2026-10-01T00:00:00Z' : null), score: over.band === 'high' ? 90 : 60, band: over.band ?? 'high' }],
  saName: null, coverage: over.coverage ?? cov(),
})
const lrow = (id: string, status: string, closed: boolean, coverage = cov()): LinkedRow => ({
  detachment: det(id, status), store: { ...store(id, closed ? '2026-10-01T00:00:00Z' : null), agency: 'Eaglewatch' }, saName: null, coverage,
})

const counts = { activeTotal: 10, activeLinked: 4, activeResolved: 4, activeFranchise: 0 }
const emptyReport = { classified: [] as ClassifiedRow[], storesOursUnlinked: [] as StoreLite[], storesLinkedElsewhere: [] as StoreLite[] }
const ui = (rows: ReconRow[], linked: LinkedRow[] = [], report = emptyReport, canEdit = true, canOpenAdmin = false) => (
  <ReconcileClient initialRows={rows} linkedRows={linked} unlinkedStores={[]} closedStores={[]} report={report} counts={counts} canEdit={canEdit} today="2026-11-13" asOf="2026-11-13T04:00:00Z" canOpenAdmin={canOpenAdmin} />
)
const tab = (name: RegExp) => screen.getByRole('tab', { name })

// mockReset on the action mocks: clearAllMocks keeps queued once-values, so a test that failed early would hand its unused answers to the next one.
afterEach(() => { cleanup(); vi.clearAllMocks(); for (const m of [link, unlink, unlinkPair, change, editStore]) m.mockReset() })
// The result of a transition action (toast, new row) paints before `pending` clears, and every card button is disabled while it is set: a click that
// lands in that gap is ignored. Wait for the button to be enabled again before the next click; the getter re-queries because the card re-renders.
const enabled = (get: () => HTMLElement) => waitFor(() => expect(get()).toBeEnabled())

describe('status + guards on every row', () => {
  it('shows a plain-words status pill and both guard figures with the "as of" time, and the last sound-off when nobody is on shift', () => {
    render(ui([
      qrow('a', { coverage: cov(3, 2) }),
      qrow('b', { coverage: cov(2, 0, '2026-11-10') }),
      qrow('c', { coverage: cov(0, 0) }),
    ]))
    const lines = screen.getAllByTestId('guards-line')
    expect(lines[0]).toHaveTextContent('3 posted')
    expect(lines[0]).toHaveTextContent(/2 on shift now \(as of 12:00 PM\)/i)
    expect(lines[0]).not.toHaveTextContent('Last sound-off')
    expect(lines[1]).toHaveTextContent('Last sound-off')
    expect(lines[2]).toHaveTextContent('No sound-off in 60 days')
    expect(screen.getAllByText('Active').length).toBeGreaterThanOrEqual(3)
    expect(screen.queryByText('operational')).toBeNull()
  })

  it('a failed guard read shows "Guards unavailable" on every row and the tile, never 0 or a posted flag', () => {
    render(ui([qrow('a', { coverage: UNAVAILABLE }), qrow('t', { status: 'terminated', coverage: UNAVAILABLE })], [lrow('l', 'operational', true, UNAVAILABLE)]))
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    const lines = screen.getAllByTestId('guards-line')
    expect(lines).toHaveLength(2)
    for (const l of lines) {
      expect(l).toHaveTextContent('Guards unavailable')
      expect(l).not.toHaveTextContent(/posted|on shift|\b0\b/)
    }
    expect(screen.getByRole('button', { name: /Terminated, guards still posted/ })).toHaveTextContent('unavailable')
    expect(screen.queryByText(/but \d+ guards? still posted/)).toBeNull()
    fireEvent.click(tab(/^Linked/))
    expect(screen.getByTestId('guards-line')).toHaveTextContent('Guards unavailable')
  })

  it('Status filter defaults to Active; Terminated / All reveal the terminated row, with the red guards flag', () => {
    render(ui([qrow('a'), qrow('t', { status: 'terminated', coverage: cov(2, 0) })]))
    expect(screen.queryByText('Det t')).toBeNull()
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'terminated' } })
    expect(screen.getByText('Det t')).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
    expect(screen.getByText('Terminated but 2 guards still posted')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    expect(screen.getByText('Det a')).toBeInTheDocument()
  })

  it('Guards filter narrows to has-posted / on shift now / none posted', () => {
    render(ui([qrow('a', { coverage: cov(2, 1) }), qrow('b', { coverage: cov(1, 0) }), qrow('c', { coverage: cov(0, 0) })]))
    const sel = screen.getByLabelText('Filter by guards')
    fireEvent.change(sel, { target: { value: 'on_shift' } })
    expect(screen.getByText('Det a')).toBeInTheDocument()
    expect(screen.queryByText('Det b')).toBeNull()
    fireEvent.change(sel, { target: { value: 'none' } })
    expect(screen.getByText('Det c')).toBeInTheDocument()
    expect(screen.queryByText('Det a')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByText('Det b')).toBeInTheDocument()
  })
})

describe('Linked tab', () => {
  const linked = [
    lrow('ok', 'operational', false),
    lrow('closed', 'operational', true, cov(0, 0)),
    lrow('severe', 'single_post', true, cov(2, 0)),
    lrow('term', 'terminated', false, cov(0, 0)),
  ]

  it('lists every pair, flagged ones first, with store status and the flag wording', () => {
    render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    // The toolbar defaults to Active; widen it so the terminated pair is listed too.
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    const rows = screen.getAllByTestId('linked-row')
    expect(rows.map((r) => r.querySelector('span.font-medium')?.textContent)).toEqual(['Det severe', 'Det closed', 'Det term', 'Det ok'])
    expect(rows[0]).toHaveTextContent('Store closed in ROG chart but detachment still active — 2 guards still posted')
    expect(rows[2]).toHaveTextContent('Detachment terminated but store open')
    expect(rows[3]).toHaveTextContent('Open in ROG chart')
    expect(rows[1]).toHaveTextContent('Not in ROG chart since')
  })

  it('problem rows link to where they are fixed: the detachment admin page (admins only) and the store on the Stores page', () => {
    const { unmount } = render(ui([], linked, emptyReport, true, true))
    fireEvent.click(tab(/^Linked/))
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    const rows = screen.getAllByTestId('linked-row') // severe, closed, term, ok
    const hrefs = (r: HTMLElement) => within(r).queryAllByRole('link').map((a) => a.getAttribute('href'))
    // store closed but detachment active: store lookup goes to the closed-stores view
    expect(hrefs(rows[1])).toEqual(['/dashboard/admin/clients/detachments/closed', '/dashboard/reports/securityassistant/mcdonalds/stores?q=C-closed&status=closed', '/dashboard/reports/securityassistant/mcdonalds/stores/import'])
    // detachment terminated, store open
    expect(hrefs(rows[2])).toEqual(['/dashboard/admin/clients/detachments/term', '/dashboard/reports/securityassistant/mcdonalds/stores?q=C-term'])
    expect(hrefs(rows[3])).toEqual([]) // no problem, no links
    unmount()
    render(ui([], linked, emptyReport, true, false))
    fireEvent.click(tab(/^Linked/))
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    expect(screen.queryByRole('link', { name: 'Open detachment' })).toBeNull()
    expect(screen.getAllByRole('link', { name: 'Find store in Stores' }).length).toBe(3)
  })

  it('opens on every status: a terminated detachment with an open store is listed first, and the tab count includes it', () => {
    render(ui([], linked))
    expect(tab(/^Linked/)).toHaveTextContent('Linked (4)')
    fireEvent.click(tab(/^Linked/))
    expect(screen.getByLabelText('Filter by status')).toHaveValue('all')
    const rows = screen.getAllByTestId('linked-row')
    expect(rows).toHaveLength(4)
    expect(rows[2]).toHaveTextContent('Det term')
    expect(rows[2]).toHaveTextContent('Detachment terminated but store open')
    // Clear filters is not offered for the tab's own default
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
  })

  it('the "terminated but store open" chip shows its pair even after Active was picked, and Clear filters returns to all statuses', () => {
    render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'active' } })
    expect(screen.queryByText('Det term')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Detachment terminated but store open/ }))
    expect(screen.getByLabelText('Filter by status')).toHaveValue('all')
    expect(screen.getAllByTestId('linked-row')).toHaveLength(1)
    expect(screen.getByText('Det term')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getAllByTestId('linked-row')).toHaveLength(4)
  })

  it('the To reconcile queue still defaults to Active (and keeps it after a visit to Linked)', () => {
    render(ui([qrow('a'), qrow('t', { status: 'terminated' })], linked))
    expect(screen.getByLabelText('Filter by status')).toHaveValue('active')
    expect(screen.queryByText('Det t')).toBeNull()
    fireEvent.click(tab(/^Linked/))
    fireEvent.click(tab(/^To reconcile/))
    expect(screen.getByLabelText('Filter by status')).toHaveValue('active')
    expect(screen.queryByText('Det t')).toBeNull()
  })

  it('flag chips and search narrow the list', () => {
    render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: 'all' } })
    fireEvent.click(screen.getByRole('button', { name: /Detachment terminated but store open/ }))
    expect(screen.getAllByTestId('linked-row')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /Detachment terminated but store open/ }))
    fireEvent.change(screen.getByLabelText('Search detachments'), { target: { value: 'c-ok' } })
    expect(screen.getAllByTestId('linked-row')).toHaveLength(1)
    expect(screen.getByText('Det ok')).toBeInTheDocument()
  })

  it('Unlink asks first, then calls unlinkStorePair with the pair shown and drops the row; a viewer gets no Unlink button', async () => {
    unlinkPair.mockResolvedValue({ ok: true })
    const { unmount } = render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Det ok' }))
    expect(unlink).not.toHaveBeenCalled()
    expect(await dialog()).toHaveTextContent('Unlink Det ok from Store ok?')
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(unlinkPair).toHaveBeenCalledWith({ detachmentId: 'ok', storeId: 'ok' }))
    expect(unlink).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText('Det ok')).toBeNull())
    unmount()
    render(ui([], linked, emptyReport, false))
    fireEvent.click(tab(/^Linked/))
    expect(screen.queryByRole('button', { name: /^Unlink/ })).toBeNull()
  })

  it('a refused unlink shows the server\'s error text in the toast and keeps the row', async () => {
    unlinkPair.mockResolvedValue({ error: 'That store is no longer linked to this detachment, so nothing was changed. Reload the page to see the current links.' })
    render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Det ok' }))
    fireEvent.click(await dialogBtn('Unlink'))
    expect(await screen.findByText(/no longer linked to this detachment, so nothing was changed/)).toBeInTheDocument()
    expect(screen.getByText('Det ok')).toBeInTheDocument()
  })

  it('after an unlink the next fresh props are adopted, so the detachment shows up in To reconcile', async () => {
    unlinkPair.mockResolvedValue({ ok: true })
    const view = render(ui([], linked))
    fireEvent.click(tab(/^Linked/))
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Det ok' }))
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(screen.queryByText('Det ok')).toBeNull())
    view.rerender(ui([qrow('ok')], linked.slice(1)))
    fireEvent.click(tab(/^To reconcile/))
    await waitFor(() => expect(screen.getByText('Det ok')).toBeInTheDocument())
  })
})

describe('closed stores in the queue', () => {
  it('badges a closed candidate, keeps it out of Confirm-all, and Enter does not confirm it', () => {
    render(ui([qrow('a', { band: 'high', closed: true }), qrow('b', { band: 'high' })]))
    expect(screen.getByText(/Not in ROG chart since/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Import history' })).toHaveAttribute('href', '/dashboard/reports/securityassistant/mcdonalds/stores/import')
    expect(screen.getByRole('button', { name: 'Confirm all High-confidence (1)' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('region', { name: 'Reconciliation queue' }), { key: 'Enter' })
    expect(link).not.toHaveBeenCalled()
  })
})

describe('summary tiles and tabs', () => {
  it('hides the side tabs when empty and shows them (with a tile) when there is something to list', () => {
    const { unmount } = render(ui([qrow('a')]))
    expect(screen.queryByRole('tab', { name: /Intentionally unlinked/ })).toBeNull()
    expect(screen.queryByRole('tab', { name: /Eaglewatch stores unlinked/ })).toBeNull()
    unmount()
    render(ui([qrow('a')], [], {
      classified: [{ detachment: det('r', 'operational', 'Roving North'), classification: 'roving', note: null, coverage: cov(1, 1) }],
      storesOursUnlinked: [{ id: 'u1', store_code: 'C-u1', store_name: 'Lonely Store', region: null, pc: null, agency: 'Eaglewatch' }],
      storesLinkedElsewhere: [],
    }))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    expect(screen.getByText('Roving North')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Eaglewatch stores unlinked/ }))
    expect(screen.getByText('Lonely Store')).toBeInTheDocument()
  })

  it('"Closed store, detachment still active" tile opens Linked filtered to that flag; "Terminated, guards still posted" opens the matching tab', () => {
    render(ui([], [lrow('c', 'operational', true), lrow('x', 'operational', false), lrow('t', 'terminated', false, cov(1, 0))]))
    fireEvent.click(screen.getByRole('button', { name: /Terminated, guards still posted/ }))
    expect(tab(/^Linked/)).toHaveAttribute('aria-selected', 'true')
    expect(screen.getAllByTestId('linked-row').map((r) => r.textContent)).toHaveLength(1)
    expect(screen.getByText('Det t')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Closed store, detachment still active/ }))
    expect(screen.getByText('Det c')).toBeInTheDocument()
    expect(screen.queryByText('Det x')).toBeNull()
  })
})

describe('changing a classification', () => {
  const report = {
    classified: [
      { detachment: det('f', 'operational', 'Franchise Post'), classification: 'franchise' as const, note: null, coverage: cov() },
      { detachment: det('r', 'operational', 'Roving Post'), classification: 'roving' as const, note: null, coverage: cov() },
    ] as ClassifiedRow[],
    storesOursUnlinked: [] as StoreLite[], storesLinkedElsewhere: [] as StoreLite[],
  }
  const franchiseCard = () => screen.getAllByTestId('classified-row').find((c) => c.textContent?.includes('Franchise Post'))!

  // Catches: a read-only classification (or an SA) being shown buttons whose server action would refuse; and franchise posts unreachable from Reconcile.
  it('classified cards offer Change and Return to queue only to editors', () => {
    const { unmount } = render(ui([], [], report, false))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    expect(screen.getAllByTestId('classified-row')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /Return .* to queue/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Mark Franchise Post/ })).toBeNull()
    unmount()
    render(ui([], [], report, true))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    expect(within(franchiseCard()).getByRole('button', { name: 'Return Franchise Post to queue' })).toBeInTheDocument()
    expect(within(franchiseCard()).getByRole('button', { name: 'Mark Franchise Post as Roving / multi-store' })).toBeInTheDocument()
    expect(within(franchiseCard()).queryByRole('button', { name: /as Franchise store/ })).toBeNull() // not its current value
  })

  it('the franchise tile lists only franchise posts', () => {
    render(ui([], [], report, true))
    fireEvent.click(screen.getByRole('button', { name: /Franchise posts/ }))
    expect(screen.getAllByTestId('classified-row')).toHaveLength(1)
    expect(screen.getByText('Franchise Post')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    expect(screen.getAllByTestId('classified-row')).toHaveLength(2)
  })

  it('Change sends the shown value as expected, and a changed card moves to its new class', async () => {
    change.mockResolvedValue({ ok: true })
    render(ui([], [], report, true))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    fireEvent.click(within(franchiseCard()).getByRole('button', { name: 'Mark Franchise Post as Roving / multi-store' }))
    await waitFor(() => expect(change).toHaveBeenCalledWith({ detachmentId: 'f', expected: 'franchise', to: 'roving' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Franchise posts/ })).toHaveTextContent('0'))
  })

  it('Return to queue removes the card and sends to: null; a refusal keeps the card and shows the message', async () => {
    change.mockResolvedValueOnce({ error: 'This post was changed by someone else. Reload the page and try again.', stale: true }).mockResolvedValueOnce({ ok: true })
    render(ui([], [], report, true))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    fireEvent.click(within(franchiseCard()).getByRole('button', { name: 'Return Franchise Post to queue' }))
    expect(await screen.findByText(/changed by someone else/)).toBeInTheDocument()
    expect(screen.getAllByTestId('classified-row')).toHaveLength(2)
    const returnBtn = () => within(franchiseCard()).getByRole('button', { name: 'Return Franchise Post to queue' })
    await enabled(returnBtn)
    fireEvent.click(returnBtn())
    await waitFor(() => expect(screen.getAllByTestId('classified-row')).toHaveLength(1))
    expect(change).toHaveBeenLastCalledWith({ detachmentId: 'f', expected: 'franchise', to: null })
  })

  // Catches: a thrown changeClassification (offline, deploy, lost response) escaping the transition to the error boundary, and a write that did land never being re-read.
  it('a rejected change shows the fixed sentence (never the caught text), keeps the card, and re-reads the page once', async () => {
    change.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(ui([], [], report, true))
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
    fireEvent.click(within(franchiseCard()).getByRole('button', { name: 'Return Franchise Post to queue' }))
    expect(await screen.findByText('Changing the class failed — check your connection and try again. It may already be changed.')).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(screen.getAllByTestId('classified-row')).toHaveLength(2)
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })
})

describe('pagination', () => {
  const many = Array.from({ length: 60 }, (_, i) => qrow(`r${String(i).padStart(2, '0')}`, { band: 'medium' }))

  it('pages 25 at a time with numbered pages at the top and the bottom, and a page-size selector', () => {
    render(ui(many))
    expect(screen.getAllByText(/^Det r/)).toHaveLength(25)
    expect(screen.getByTestId('recon-pager-top')).toBeInTheDocument()
    expect(screen.getByTestId('recon-pager-bottom')).toBeInTheDocument()
    fireEvent.click(within(screen.getByTestId('recon-pager-bottom')).getByRole('button', { name: 'Page 3' }))
    expect(screen.getAllByText(/^Det r/)).toHaveLength(10)
    expect(screen.getByText('Det r59')).toBeInTheDocument()
    fireEvent.change(within(screen.getByTestId('recon-pager-top')).getByRole('combobox'), { target: { value: '100' } })
    expect(screen.getAllByText(/^Det r/)).toHaveLength(60)
    expect(screen.queryByTestId('recon-pager-top')).toBeInTheDocument()
  })

  it('pages past 1,000 rows: 1,050 rows give 42 / 21 / 11 pages at 25 / 50 / 100 per page', () => {
    const big = Array.from({ length: 1050 }, (_, i) => qrow(`r${String(i).padStart(4, '0')}`, { band: 'medium' }))
    render(ui(big))
    const bottom = () => within(screen.getByTestId('recon-pager-bottom'))
    expect(screen.getByText('1050 in queue')).toBeInTheDocument()
    expect(bottom().queryByRole('button', { name: 'Page 43' })).toBeNull()
    fireEvent.click(bottom().getByRole('button', { name: 'Page 42' }))
    expect(screen.getAllByText(/^Det r/)).toHaveLength(25)
    expect(screen.getByText('Det r1049')).toBeInTheDocument()
    fireEvent.change(within(screen.getByTestId('recon-pager-top')).getByRole('combobox'), { target: { value: '50' } })
    expect(bottom().queryByRole('button', { name: 'Page 22' })).toBeNull()
    fireEvent.click(bottom().getByRole('button', { name: 'Page 21' }))
    expect(screen.getAllByText(/^Det r/)).toHaveLength(50)
    fireEvent.change(within(screen.getByTestId('recon-pager-top')).getByRole('combobox'), { target: { value: '100' } })
    expect(bottom().queryByRole('button', { name: 'Page 12' })).toBeNull()
    fireEvent.click(bottom().getByRole('button', { name: 'Page 11' }))
    expect(screen.getAllByText(/^Det r/)).toHaveLength(50)
  })

  it('j rolls onto the next page at the bottom edge and k rolls back', () => {
    render(ui(many))
    const region = screen.getByRole('region', { name: 'Reconciliation queue' })
    for (let i = 0; i < 25; i++) fireEvent.keyDown(region, { key: 'j' })
    expect(screen.getByText('Det r25')).toBeInTheDocument()
    expect(screen.queryByText('Det r00')).toBeNull()
    fireEvent.keyDown(region, { key: 'k' })
    expect(screen.getByText('Det r24')).toBeInTheDocument()
  })

  it('a search resets to page 1', () => {
    render(ui(many))
    fireEvent.click(within(screen.getByTestId('recon-pager-bottom')).getByRole('button', { name: 'Page 2' }))
    fireEvent.change(screen.getByLabelText('Search detachments'), { target: { value: 'r0' } })
    expect(screen.getByText('Det r00')).toBeInTheDocument()
  })
})

// #1980: a server-action response render skips the guard reads (coverageLoaded=false). The client keeps the last full
// load's figures per detachment and the time they were read at.
describe('guard figures across a response render that skipped the coverage read', () => {
  const T0 = '2026-11-13T04:00:00Z' // 12:00 PM PHT
  const T1 = '2026-11-13T05:30:00Z' // 1:30 PM PHT
  const SNAP = cov(4, 2)
  const full = (rows: ReconRow[], linked: LinkedRow[], asOf: string, coverageLoaded = true) => (
    <ReconcileClient initialRows={rows} linkedRows={linked} unlinkedStores={[]} closedStores={[]} report={emptyReport} counts={counts} coverageLoaded={coverageLoaded}
      canEdit today="2026-11-13" asOf={asOf} canOpenAdmin={false} />
  )
  const linked = [lrow('ok', 'operational', false, SNAP)]
  async function unlinkOk(view: ReturnType<typeof render>) {
    unlinkPair.mockResolvedValue({ ok: true })
    fireEvent.click(tab(/^Linked/))
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Det ok' }))
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(screen.queryByText('Det ok')).toBeNull())
    return view
  }

  it('an unlinked detachment back in the queue shows its snapshot figures (not 0 posted, not unavailable) and the old as-of time', async () => {
    const view = await unlinkOk(render(full([], linked, T0)))
    // the response render: placeholder coverage, a newer server clock
    view.rerender(full([qrow('ok', { coverage: UNAVAILABLE })], [], T1, false))
    fireEvent.click(tab(/^To reconcile/))
    const line = await screen.findByTestId('guards-line')
    expect(line).toHaveTextContent(/4 posted/)
    expect(line).toHaveTextContent(/2 on shift now \(as of 12:00 PM\)/)
    expect(line).not.toHaveTextContent(/1:30 PM/)
    expect(screen.queryByText(/Guards unavailable/)).toBeNull()
  })

  it('a detachment the snapshot never saw reads "Guards unavailable", never 0 posted', async () => {
    const view = await unlinkOk(render(full([], linked, T0)))
    view.rerender(full([qrow('new', { coverage: UNAVAILABLE })], [], T1, false))
    fireEvent.click(tab(/^To reconcile/))
    expect(await screen.findByText('Guards unavailable')).toBeInTheDocument()
    expect(screen.queryByText(/0 posted/)).toBeNull()
  })

  it('fresh props WITH coverage are adopted together with the new as-of time', async () => {
    const view = await unlinkOk(render(full([], linked, T0)))
    view.rerender(full([qrow('ok', { coverage: cov(7, 5) })], [], T1))
    fireEvent.click(tab(/^To reconcile/))
    const line = await screen.findByTestId('guards-line')
    expect(line).toHaveTextContent(/7 posted/)
    expect(line).toHaveTextContent(/5 on shift now \(as of 01:30 PM\)/)
  })

  it('a full render replaces the snapshot: a later skipped render falls back to the newest figures, not the first ones', async () => {
    const two = lrow('two', 'operational', false, cov(1, 1))
    const view = await unlinkOk(render(full([], [...linked, two], T0)))
    // full resync: ok is now in the queue with new figures, two still linked
    view.rerender(full([qrow('ok', { coverage: cov(7, 5) })], [two], T1))
    fireEvent.click(tab(/^Linked/))
    const unlinkTwo = () => screen.getByRole('button', { name: 'Unlink Det two' })
    await enabled(unlinkTwo)
    fireEvent.click(unlinkTwo())
    fireEvent.click(await dialogBtn('Unlink'))
    await waitFor(() => expect(screen.queryByText('Det two')).toBeNull())
    view.rerender(full([qrow('ok', { coverage: UNAVAILABLE }), qrow('two', { coverage: UNAVAILABLE })], [], T1, false))
    fireEvent.click(tab(/^To reconcile/))
    await waitFor(() => expect(screen.getAllByTestId('guards-line')).toHaveLength(2))
    const lines = screen.getAllByTestId('guards-line').map((l) => l.textContent ?? '').join('|')
    expect(lines).toMatch(/7 posted/)
    expect(lines).toMatch(/1 posted/)
    expect(lines).not.toMatch(/4 posted/)
  })

  it('mounting with props that carry no coverage asks for one silent safe refresh, once, and adopts it', async () => {
    const view = render(full([qrow('ok', { coverage: UNAVAILABLE })], [], T0, false))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(safeRefresh).toHaveBeenCalledWith({ silent: true })
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Guards unavailable')).toBeInTheDocument()
    view.rerender(full([qrow('ok', { coverage: cov(3, 1) })], [], T1))
    const line = await screen.findByTestId('guards-line')
    expect(line).toHaveTextContent(/3 posted/)
    expect(line).toHaveTextContent(/as of 01:30 PM/)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('under React Strict Mode (effects replayed) the full props that follow the mount refresh are still adopted', async () => {
    const view = render(<StrictMode>{full([qrow('ok', { coverage: UNAVAILABLE })], [], T0, false)}</StrictMode>)
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    view.rerender(<StrictMode>{full([qrow('ok', { coverage: cov(3, 1) })], [], T1)}</StrictMode>)
    const line = await screen.findByTestId('guards-line')
    await waitFor(() => expect(line).toHaveTextContent(/3 posted/))
    expect(line).toHaveTextContent(/as of 01:30 PM/)
    expect(screen.queryByText('Guards unavailable')).toBeNull()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('mounting with coverage never refreshes', () => {
    render(full([qrow('ok', { coverage: SNAP })], [], T0))
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('stores linked outside the view (#2259)', () => {
  it('shows nothing when every linked store is in a list, and names the stores that are in none otherwise', () => {
    const { unmount } = render(ui([qrow('a')]))
    expect(screen.queryByTestId('linked-elsewhere')).toBeNull()
    unmount()
    render(ui([qrow('a')], [], {
      ...emptyReport,
      storesLinkedElsewhere: [{ id: 'x1', store_code: 'C-x1', store_name: 'Hidden Store', region: null, pc: null, agency: 'Eaglewatch' }],
    }))
    const box = screen.getByTestId('linked-elsewhere')
    expect(box).toHaveTextContent('1 store is linked to a detachment that is not in this view')
    expect(box).toHaveTextContent('Hidden Store')
    expect(box).toHaveTextContent('C-x1')
  })
})

describe('a roving post’s stores ("Stores this post covers")', () => {
  // One store is linked to its own post (the owner's rule: it may also be on a roving list); one is closed (never offered).
  const sA = { ...store('a'), store_name: 'Alpha Store' }
  const sB = { ...store('b'), store_name: 'Bravo Store' }
  const sC = { ...store('c'), store_name: 'Charlie Store' }
  const roving = (stores: StoreLite[] | undefined, held?: number): ClassifiedRow =>
    ({ detachment: det('r', 'operational', 'Roving Post'), classification: 'roving', note: null, coverage: cov(), rovingStores: stores, rovingPickHeld: held })
  const franchise: ClassifiedRow = { detachment: det('f', 'operational', 'Franchise Post'), classification: 'franchise', note: null, coverage: cov() }
  const openStores = [sA, sB, sC]
  const mount = (classified: ClassifiedRow[], canEdit = true, canOpenHeld = true) => {
    render(
      <ReconcileClient initialRows={[]} linkedRows={[]} unlinkedStores={[]} closedStores={[]} openStores={openStores}
        report={{ ...emptyReport, classified }} counts={counts} canEdit={canEdit} today="2026-11-13" asOf="2026-11-13T04:00:00Z" canOpenAdmin={false} canOpenHeld={canOpenHeld} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Intentionally unlinked/ }))
  }
  const card = (name: string) => screen.getAllByTestId('classified-row').find((c) => c.textContent?.includes(name))!

  it('a roving card shows its stores and an Add control only to editors; other classes show no list', () => {
    mount([roving([sA]), franchise], false)
    const editor = within(card('Roving Post')).getByTestId('roving-stores')
    expect(editor).toHaveTextContent('Alpha Store')
    expect(within(editor).queryByRole('button', { name: /^Remove/ })).toBeNull()
    expect(within(editor).queryByLabelText('Search stores to add')).toBeNull()
    expect(within(card('Franchise Post')).queryByTestId('roving-stores')).toBeNull()
    cleanup()
    mount([roving([sA]), franchise], true)
    const ed = within(card('Roving Post')).getByTestId('roving-stores')
    expect(within(ed).getByRole('button', { name: 'Remove Alpha Store' })).toBeInTheDocument()
    expect(within(ed).getByLabelText('Search stores to add')).toBeInTheDocument()
  })

  it('an empty list says reports are held until a store is picked', () => {
    mount([roving([])])
    expect(within(card('Roving Post')).getByTestId('roving-stores')).toHaveTextContent('No stores yet: reports from this post are held until a store is picked.')
  })

  it('a linked store can be added to a roving list; the list offers open stores not already on it, never a closed one', async () => {
    editStore.mockResolvedValue({ ok: true })
    mount([roving([sA])])
    const ed = () => within(card('Roving Post')).getByTestId('roving-stores')
    fireEvent.change(within(ed()).getByLabelText('Search stores to add'), { target: { value: 'store' } })
    expect(within(ed()).queryByRole('button', { name: /^Add Alpha Store/ })).toBeNull() // already listed
    fireEvent.click(within(ed()).getByRole('button', { name: /^Add Bravo Store/ }))
    await waitFor(() => expect(editStore).toHaveBeenCalledWith({ detachmentId: 'r', storeId: 'b', add: true }))
  })

  // Catches: the card keeping its pre-edit list until a full reload (the client keeps its own copy of the classified list).
  it('Add shows the store with a Remove, and Remove makes it addable again, without remount', async () => {
    editStore.mockResolvedValue({ ok: true })
    mount([roving([sA])])
    const ed = () => within(card('Roving Post')).getByTestId('roving-stores')
    fireEvent.change(within(ed()).getByLabelText('Search stores to add'), { target: { value: 'bravo' } })
    fireEvent.click(within(ed()).getByRole('button', { name: /^Add Bravo Store/ }))
    expect(await within(ed()).findByRole('button', { name: 'Remove Bravo Store' })).toBeInTheDocument()
    expect(within(ed()).queryByRole('button', { name: /^Add Bravo Store/ })).toBeNull()
    const removeBravo = () => within(ed()).getByRole('button', { name: 'Remove Bravo Store' })
    await enabled(removeBravo)
    fireEvent.click(removeBravo())
    await waitFor(() => expect(editStore).toHaveBeenLastCalledWith({ detachmentId: 'r', storeId: 'b', add: false }))
    await waitFor(() => expect(within(ed()).queryByRole('button', { name: 'Remove Bravo Store' })).toBeNull())
    fireEvent.change(within(ed()).getByLabelText('Search stores to add'), { target: { value: 'bravo' } })
    expect(within(ed()).getByRole('button', { name: /^Add Bravo Store/ })).toBeInTheDocument()
  })

  it('a refused edit keeps the list as it was and shows the message', async () => {
    editStore.mockResolvedValue({ error: 'This post is no longer marked roving. Reload the page.' })
    mount([roving([sA])])
    fireEvent.click(within(card('Roving Post')).getByRole('button', { name: 'Remove Alpha Store' }))
    expect(await screen.findByText('This post is no longer marked roving. Reload the page.')).toBeInTheDocument()
    expect(within(card('Roving Post')).getByRole('button', { name: 'Remove Alpha Store' })).toBeInTheDocument()
  })

  it('a rejected edit shows the fixed sentence, never the caught text, and re-reads the page once', async () => {
    editStore.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    mount([roving([sA])])
    fireEvent.click(within(card('Roving Post')).getByRole('button', { name: 'Remove Alpha Store' }))
    expect(await screen.findByText(/Saving the store list failed/)).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })

  it('links the held count to the Held tab filtered to the roving reason, and hides it when 0 or unknown', () => {
    mount([roving([sA], 3)])
    const link = within(card('Roving Post')).getByRole('link', { name: /3 held: store not picked/ })
    expect(link.getAttribute('href')).toContain('reason=no_roving_pick')
    cleanup()
    mount([roving([sA], 0)])
    expect(within(card('Roving Post')).queryByText(/held: store not picked/)).toBeNull()
    cleanup()
    mount([roving([sA])])
    expect(within(card('Roving Post')).queryByText(/held: store not picked/)).toBeNull()
  })

  it('shows the held count as plain text, not a link, to a viewer who cannot open the Held page (a supervisor would hit Forbidden)', () => {
    mount([roving([sA], 3)], true, false)
    const c = within(card('Roving Post'))
    expect(c.getByText('3 held: store not picked')).toBeInTheDocument()
    expect(c.queryByRole('link', { name: /held: store not picked/ })).toBeNull()
  })

  it('reclassifying a post to roving shows an empty list to edit (the database starts it empty)', async () => {
    change.mockResolvedValue({ ok: true })
    mount([franchise])
    fireEvent.click(within(card('Franchise Post')).getByRole('button', { name: 'Mark Franchise Post as Roving / multi-store' }))
    await waitFor(() => expect(within(card('Franchise Post')).getByTestId('roving-stores')).toHaveTextContent('No stores yet'))
  })
})
