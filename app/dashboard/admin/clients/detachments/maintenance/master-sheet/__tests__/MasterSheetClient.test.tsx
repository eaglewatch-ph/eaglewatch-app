import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ImportPreviewRow } from '@/lib/master-sheet/import-plan'
import type { AutoPairedLink } from '../pairing-types'

const apply = vi.fn(async () => ({ ok: true as const, updated: 1, auditFailed: false }))
const preview = vi.fn()
const unpair = vi.fn(async () => ({ ok: true as const }))
const markChecked = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, marked: 1, checkedAt: '2026-11-29T01:00:00.123456+00:00' as string | null, links: [{ linkId: 'L7', sheetRowId: 'R7', detachmentId: 'd7' }] }))
const unmarkChecked = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, unmarked: 1 }))
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))
const addSite = vi.fn(async () => ({ ok: true as const }))
const confirmPairs = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, paired: 1, skipped: [] as string[] } as { ok: true; paired: number; skipped: string[] } | { error: string }))
const skipSheetRow = vi.fn(async (..._a: unknown[]) => ({ ok: true as const }))
vi.mock('../actions', () => ({
  checkNow: vi.fn(async () => ({ ok: true, runId: 'r', open: 0, resolved: 0 })),
  confirmPairs: (...a: unknown[]) => (confirmPairs as (...x: unknown[]) => unknown)(...a),
  skipSheetRow: (...a: unknown[]) => (skipSheetRow as (...x: unknown[]) => unknown)(...a),
  addSite: (...a: unknown[]) => (addSite as (...x: unknown[]) => unknown)(...a),
  unpair: (...a: unknown[]) => (unpair as (...x: unknown[]) => unknown)(...a),
  markAutoPairsChecked: (...a: unknown[]) => (markChecked as (...x: unknown[]) => unknown)(...a),
  unmarkAutoPairsChecked: (...a: unknown[]) => (unmarkChecked as (...x: unknown[]) => unknown)(...a),
  previewImport: (...a: unknown[]) => preview(...a),
  applyImport: (...a: unknown[]) => (apply as (...x: unknown[]) => unknown)(...a),
}))
const safeRefresh = vi.hoisted(() => vi.fn(async () => 'refreshed'))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))
// The URL writer: tests read what a control WOULD write by running the mutator the control passed on a copy of the current query.
// `pending` is the query as it will be once everything in flight has landed (what the real readParams returns).
const url = vi.hoisted(() => ({ writeParams: vi.fn(), pending: '' }))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    readParams: () => new URLSearchParams(url.pending),
    writeParams: url.writeParams,
    hrefWith: (mutate: (sp: URLSearchParams) => void) => { const sp = new URLSearchParams(); mutate(sp); return `/ms?${sp}` },
  }),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/ms', useSearchParams: () => new URLSearchParams() }))
// A stand-in picker that, like the real one, remounts empty: its only control picks detachment d9.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange: (d: { id: string } | null) => void }) => <button type="button" onClick={() => onChange({ id: 'd9' })}>Pick d9</button>,
}))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: ({ value }: { value: string }) => <time>{value}</time> }))

import MasterSheetClient, { type MasterSheetClientProps } from '../MasterSheetClient'

const rows: ImportPreviewRow[] = [
  {
    sheetRowId: 'R1', detachmentId: 'd1', name: 'Test Site', detachmentName: 'Test Site', errors: [],
    changes: [
      { field: 'height_req', sheet: "5'6", value: "5'6", app: null, kind: 'fill', group: null },
      { field: 'ojt_days', sheet: 20, value: 20, app: 10, kind: 'change', group: null },
      { field: 'lady_guard_required', sheet: true, value: true, app: false, kind: 'fill', group: 'lg' },
      { field: 'lg_height_req', sheet: "5'3", value: "5'3", app: null, kind: 'fill', group: 'lg' },
    ],
  },
]
const base: MasterSheetClientProps = {
  canEdit: true, lastRun: { startedAt: '2026-11-23T01:00:00Z', finishedAt: null, outcome: 'ok', error: null, errorKind: null }, lastOk: null,
  tab: 'pair', counts: { pair: 1, auto: 0, differences: 0, paired: 1 }, page: { page: 1, perPage: 25, total: 1, q: '' },
  differences: { items: [], latest: null, lastOk: null, kind: 'all', field: 'all', fields: [] },
  suggestions: [{ sheetRowId: 'R1', sheetName: 'Test Site', confidence: 'exact', candidates: [{ id: 'd1', name: 'Test Site' }] }],
  exactAllPairs: [{ sheetRowId: 'R1', detachmentId: 'd1' }],
  settled: [{ sheetRowId: 'R2', sheetName: 'Old Site', sites: [{ detachmentId: 'd2', detachmentName: 'Wrong Detachment' }], skipReason: null, combinedHint: false }],
  autoPaired: [], autoAllRefs: [], show: 'all',
  blankRowIds: [], duplicateRowIds: [], unreadableStatusRows: [],
}
// One tab's props: its list, with the tab's count and page total set to match.
const onTab = (tab: MasterSheetClientProps['tab'], over: Partial<MasterSheetClientProps> = {}): MasterSheetClientProps => {
  const list = tab === 'pair' ? (over.suggestions ?? base.suggestions) : tab === 'auto' ? (over.autoPaired ?? base.autoPaired) : tab === 'paired' ? (over.settled ?? base.settled) : []
  return { ...base, tab, counts: { ...base.counts, ...(tab !== 'import' && tab !== 'differences' ? { [tab]: list.length } : {}) }, page: { ...base.page, total: list.length }, ...over }
}
const refsOf = (a: { linkId: string; sheetRowId: string; detachmentId: string }[]) => a.map((x) => ({ linkId: x.linkId, sheetRowId: x.sheetRowId, detachmentId: x.detachmentId }))
// What the last URL write made of a query (the mutator the control passed, run on `from`).
const lastWrite = (from = '') => {
  const [mutate, opts] = url.writeParams.mock.calls.at(-1) as [(sp: URLSearchParams) => void, { push?: boolean } | undefined]
  const sp = new URLSearchParams(from)
  mutate(sp)
  return { sp, opts }
}
const openMenu = async (user: ReturnType<typeof userEvent.setup>, forName: string) => { await user.click(screen.getByRole('button', { name: `Actions for ${forName}` })) }

afterEach(() => { cleanup(); vi.clearAllMocks(); url.pending = '' })

describe('MasterSheetClient — import', () => {
  const imp = onTab('import')
  it('change rows start unticked and fill rows ticked; the lady-guard group is one checkbox, ticked, and applies whole', async () => {
    preview.mockResolvedValue({ previewId: 'p1', runId: 'run', rows })
    render(<MasterSheetClient {...imp} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    const fill = await screen.findByLabelText('Test Site: Height (SG)')
    expect(fill).toBeChecked()
    expect(screen.getByLabelText('Test Site: OJT days')).not.toBeChecked()
    const lg = screen.getByLabelText('Test Site: Lady guard required + Height (LG)')
    expect(lg).toBeChecked()
    expect(screen.getAllByRole('checkbox')).toHaveLength(3) // one box for the two lady-guard fields
    fireEvent.click(screen.getByRole('button', { name: /Apply 2 selected/ }))
    await waitFor(() => expect(apply).toHaveBeenCalled())
    expect(apply).toHaveBeenCalledWith({ previewId: 'p1', picks: [{ sheetRowId: 'R1', detachmentId: 'd1', fields: ['height_req', 'lady_guard_required', 'lg_height_req'] }] })
  })

  // Failure caught: ticks keyed by sheet row alone — the same field is a fill on site A and a change on site B of one combined row, so an untouched
  // Apply sent B's value too (or A's tick toggled B's box). The default selection must be exactly A's pick.
  it('a combined row previews per site: a fill on A is ticked, the same field as a change on B is not, and Apply submits only A', async () => {
    const site = (detachmentId: string, detachmentName: string, app: string | null, kind: 'fill' | 'change'): ImportPreviewRow => ({
      sheetRowId: 'R1', detachmentId, name: 'Site A / Site B', detachmentName, errors: [],
      changes: [{ field: 'height_req', sheet: "5'6", value: "5'6", app, kind, group: null }],
    })
    preview.mockResolvedValue({ previewId: 'p2', runId: 'run', rows: [site('d1', 'Site A', null, 'fill'), site('d2', 'Site B', "5'4", 'change')] })
    render(<MasterSheetClient {...imp} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    const a = await screen.findByLabelText('Site A / Site B → Site A: Height (SG)')
    const b = screen.getByLabelText('Site A / Site B → Site B: Height (SG)')
    expect(a).toBeChecked()
    expect(b).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: /Apply 1 selected/ }))
    await waitFor(() => expect(apply).toHaveBeenCalled())
    expect(apply).toHaveBeenCalledWith({ previewId: 'p2', picks: [{ sheetRowId: 'R1', detachmentId: 'd1', fields: ['height_req'] }] })
  })

  // Failure caught: two same-named sites of one row get identical headings and checkbox labels, so staff cannot tell which site a tick will change.
  it('two same-named sites of one row are told apart by their location in the preview; a site with no location stays name-only', async () => {
    const site = (detachmentId: string, detachmentDetail?: string): ImportPreviewRow => ({
      sheetRowId: 'R1', detachmentId, name: 'Depot', detachmentName: 'Depot', detachmentDetail, errors: [],
      changes: [{ field: 'height_req', sheet: "5'6", value: "5'6", app: null, kind: 'fill', group: null }],
    })
    preview.mockResolvedValue({ previewId: 'p3', runId: 'run', rows: [site('d1', 'Makati'), site('d2', 'Cebu City · Lahug'), site('d3')] })
    render(<MasterSheetClient {...imp} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    expect(await screen.findByLabelText('Depot — Makati: Height (SG)')).toBeInTheDocument()
    expect(screen.getByLabelText('Depot — Cebu City · Lahug: Height (SG)')).toBeInTheDocument()
    expect(screen.getByLabelText('Depot: Height (SG)')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Depot — Makati' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Depot' })).toBeInTheDocument()
  })

  // Failure caught: a look at another tab unmounting the import panel, so a previewed list and every tick the operator made were lost.
  it('the preview and its ticks survive a visit to another tab', async () => {
    preview.mockResolvedValue({ previewId: 'p1', runId: 'run', rows })
    const { rerender } = render(<MasterSheetClient {...imp} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    const ojt = await screen.findByLabelText('Test Site: OJT days')
    fireEvent.click(ojt)
    rerender(<MasterSheetClient {...onTab('paired')} />)
    expect(screen.getByLabelText('Test Site: OJT days')).not.toBeVisible() // hidden off its tab, not unmounted
    rerender(<MasterSheetClient {...imp} />)
    expect(screen.getByLabelText('Test Site: OJT days')).toBeChecked()
  })

  it('a stale refusal shows the message and drops the preview', async () => {
    preview.mockResolvedValue({ previewId: 'p1', runId: 'run', rows })
    apply.mockResolvedValueOnce({ error: 'Sheet or app changed — preview again', stale: true } as never)
    render(<MasterSheetClient {...imp} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    await screen.findByLabelText('Test Site: Height (SG)')
    fireEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(await screen.findByText('Sheet or app changed — preview again')).toBeInTheDocument()
    expect(screen.queryByLabelText('Test Site: Height (SG)')).toBeNull()
  })
})

// Failure caught: the page opening as a wall of lists again (every tab at once), tabs that lose the page / search when switched, or a footer that does not
// say which rows of how many are shown.
describe('MasterSheetClient — shell: tabs, search, paging', () => {
  it('shows the five tabs with their counts and writes the tab, back on page 1, when one is clicked', async () => {
    const user = userEvent.setup()
    render(<MasterSheetClient {...base} counts={{ pair: 60, auto: 3, differences: 0, paired: 12 }} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Master Sheet Check' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'To pair 60' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Check auto-pairs 3' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Differences 0' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Paired & skipped 12' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Import' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Check auto-pairs 3' }))
    const { sp, opts } = lastWrite('tab=pair&page=3&q=abc&show=skipped')
    expect(Object.fromEntries(sp)).toEqual({ tab: 'auto', page: '1' }) // the search and filters of the old tab are dropped
    expect(opts?.push).toBe(true)
  })
  it('the footer says which rows of how many are on the page', () => {
    render(<MasterSheetClient {...base} page={{ page: 1, perPage: 25, total: 60, q: '' }} counts={{ ...base.counts, pair: 60 }} />)
    expect(screen.getByText(/^Showing/).textContent).toBe('Showing 1–25 of 60')
  })
  it('the Import tab shows the import panel and no list search or paging', () => {
    render(<MasterSheetClient {...onTab('import')} />)
    expect(screen.getByRole('button', { name: 'Preview import' })).toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(screen.queryByText('Which app detachment is this?')).toBeNull()
    expect(screen.queryByText(/^Showing/)).toBeNull()
  })
  it('a search with no match says so and Clear search removes it, back on page 1', () => {
    render(<MasterSheetClient {...base} suggestions={[]} page={{ page: 1, perPage: 25, total: 0, q: 'zz' }} />)
    expect(screen.getByText('No rows match "zz".')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    const { sp } = lastWrite('tab=pair&q=zz&page=2')
    expect(sp.has('q')).toBe(false)
    expect(sp.has('page')).toBe(false)
  })
  // Failure caught: "Clear search" also dropping the Skipped / kind / field filter the operator was reviewing, and showing every paired row.
  it('Clear search keeps the filters of the tab', () => {
    render(<MasterSheetClient {...onTab('paired', { settled: [], show: 'skipped', page: { page: 2, perPage: 25, total: 0, q: 'zz' } })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    const { sp } = lastWrite('tab=paired&q=zz&show=skipped&kind=spec&field=height_req&page=2')
    expect(Object.fromEntries(sp)).toEqual({ tab: 'paired', show: 'skipped', kind: 'spec', field: 'height_req' })
  })
  // Failure caught (B7): choosing 100 rows per page with 60 matches removed the footer, and with it the only control that switches the size back.
  it('the footer stays when everything fits on one page but a smaller size exists', () => {
    render(<MasterSheetClient {...base} page={{ page: 1, perPage: 100, total: 60, q: '' }} counts={{ ...base.counts, pair: 60 }} />)
    expect(screen.getByText(/^Showing/).textContent).toBe('Showing 1–60 of 60')
  })
  // Failure caught (B4): typing "North Gate" after "North" was sent; when the answer for "North" lands, the box went back to "North" and the search for
  // "North Gate" was cancelled, so the typed text was lost.
  it('the search box keeps what was typed while its own earlier search is answered, but follows a q it did not send', async () => {
    vi.useFakeTimers()
    try {
      const withQ = (q: string) => <MasterSheetClient {...base} page={{ page: 1, perPage: 25, total: 1, q }} />
      const { rerender } = render(withQ(''))
      const box = screen.getByLabelText('Search sheet row or detachment') as HTMLInputElement
      fireEvent.change(box, { target: { value: 'North' } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).toHaveBeenCalledTimes(1)
      fireEvent.change(box, { target: { value: 'North Gate' } })
      rerender(withQ('North')) // the answer to the first search arrives
      expect(box.value).toBe('North Gate')
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).toHaveBeenCalledTimes(2)
      expect(lastWrite().sp.get('q')).toBe('North Gate')
      rerender(withQ('')) // Clear search / Back: a q this box did not send
      expect(box.value).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
  // Failure caught: a read that worked but whose check failed to publish showed "Last read … ok" and Differences 0 with no warning outside the Differences tab.
  // Failure caught (R2-B3): a pasted 101-character search is cut to 100 by the server, so its answer was not recognised as the box's own and overwrote what was typed since.
  it('a search longer than 100 characters is recognised when the cut answer comes back', async () => {
    vi.useFakeTimers()
    try {
      const withQ = (q: string) => <MasterSheetClient {...base} page={{ page: 1, perPage: 25, total: 1, q }} />
      const { rerender } = render(withQ(''))
      const box = screen.getByLabelText('Search sheet row or detachment') as HTMLInputElement
      fireEvent.change(box, { target: { value: 'a'.repeat(101) } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(lastWrite().sp.get('q')).toBe('a'.repeat(100))
      fireEvent.change(box, { target: { value: 'b' } })
      rerender(withQ('a'.repeat(100)))
      expect(box.value).toBe('b')
      // R3-B2: a space at the cut is trimmed away by the server too (99 letters + space + letter comes back as 99 letters).
      rerender(withQ(''))
      fireEvent.change(box, { target: { value: `${'a'.repeat(99)} x` } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(lastWrite().sp.get('q')).toBe('a'.repeat(99))
      fireEvent.change(box, { target: { value: 'c' } })
      rerender(withQ('a'.repeat(99)))
      expect(box.value).toBe('c')
    } finally {
      vi.useRealTimers()
    }
  })
  // Failure caught (R3-B1): a search that was sent, then the tab switched (which drops q) before its answer: the box still counted it as pending, so typing the same
  // name again was never sent and the list stayed unfiltered.
  it('after a tab switch drops a pending search, typing the same name again sends it', async () => {
    vi.useFakeTimers()
    try {
      const { rerender } = render(<MasterSheetClient {...base} />)
      fireEvent.change(screen.getByLabelText('Search sheet row or detachment'), { target: { value: 'North' } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).toHaveBeenCalledTimes(1)
      rerender(<MasterSheetClient {...onTab('paired')} />)
      rerender(<MasterSheetClient {...base} />)
      const box = screen.getByLabelText('Search sheet row or detachment') as HTMLInputElement
      fireEvent.change(box, { target: { value: '' } })
      fireEvent.change(box, { target: { value: 'North' } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).toHaveBeenCalledTimes(2)
      expect(lastWrite().sp.get('q')).toBe('North')
    } finally {
      vi.useRealTimers()
    }
  })
  // Failure caught (R4-B1): a name typed just before a tab click; the click moves the pending URL to the new tab, the old box is still mounted until that page arrives,
  // and its 300 ms timer then wrote q back onto the destination tab, which opened filtered by the old tab's search.
  it('a search typed just before a tab click is not written onto the new tab', async () => {
    vi.useFakeTimers()
    try {
      render(<MasterSheetClient {...base} />)
      fireEvent.change(screen.getByLabelText('Search sheet row or detachment'), { target: { value: 'North' } })
      url.pending = 'tab=auto&page=1' // the click's write is in flight; the page for it has not arrived
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
  // Failure caught (R5-B1): an old bookmark or typo (?tab=old) makes the page fall back to a real tab; the tab guard compared the raw value, so every search write was
  // dropped on that page and the list never filtered.
  it('a page opened with an unknown ?tab still sends its search', async () => {
    vi.useFakeTimers()
    try {
      url.pending = 'tab=old'
      render(<MasterSheetClient {...base} />)
      fireEvent.change(screen.getByLabelText('Search sheet row or detachment'), { target: { value: 'North' } })
      await act(async () => { vi.advanceTimersByTime(300) })
      expect(url.writeParams).toHaveBeenCalledTimes(1)
      expect(lastWrite().sp.get('q')).toBe('North')
    } finally {
      vi.useRealTimers()
    }
  })
  it('a failed check is announced above the tabs, with the last good check, on a tab that is not Differences', () => {
    const failedCheck = { startedAt: '2026-11-24T01:00:00Z', outcome: 'failed' as const, error: 'The check could not finish. Try again.', errorKind: 'save-failed' }
    const lastOk = { startedAt: '2026-11-23T01:00:00Z', outcome: 'ok' as const, error: null, errorKind: null }
    const { container } = render(<MasterSheetClient {...base} differences={{ ...base.differences, latest: failedCheck, lastOk }} />)
    expect(screen.getByText(/The last check failed: The check could not finish/)).toBeInTheDocument()
    expect(container.querySelector('time[datetime="2026-11-23"]')).not.toBeNull()
  })
  it('an empty tab without a search says there is nothing yet, with no Clear button', () => {
    render(<MasterSheetClient {...onTab('auto', { autoPaired: [] })} />)
    expect(screen.getByText('No automatic pairs are waiting for a check.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Clear/ })).toBeNull()
  })
  it('a failed read shows an alert with the last good read, and rows the sheet must fix a warning', () => {
    // Both the read and its check failed, and the last good comparison is older than the last good read: its date must still show (R2-B2).
    const olderCheck = { startedAt: '2026-11-20T01:00:00Z', outcome: 'ok' as const, error: null, errorKind: null }
    render(<MasterSheetClient {...base} lastRun={{ startedAt: '2026-11-24T01:00:00Z', finishedAt: null, outcome: 'failed', error: 'boom', errorKind: 'google' }} lastOk={{ ...base.lastRun!, startedAt: '2026-11-23T01:00:00Z' }} differences={{ ...base.differences, latest: { ...olderCheck, startedAt: '2026-11-24T01:00:00Z', outcome: 'failed' }, lastOk: olderCheck }} blankRowIds={['Row X']} />)
    expect(screen.getByText('2026-11-20T01:00:00Z')).toBeInTheDocument()
    expect(screen.getByText(/The last read failed — boom \(reason: google\)/)).toBeInTheDocument()
    expect(screen.getByText('2026-11-23T01:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Rows the sheet must fix')).toBeInTheDocument()
    expect(screen.getByText('No Row ID: Row X')).toBeInTheDocument()
  })
})

describe('MasterSheetClient — differences', () => {
  const item = (i: number) => ({ id: `x${i}`, kind: 'spec' as const, field: 'height_req', label: 'Height', name: `Site ${i}`, detachmentId: `d${i}`, sheetValue: "5'6", appValue: null, firstSeenAt: '2026-11-20T01:00:00Z' })
  const diffProps = (n: number, total: number) => onTab('differences', {
    counts: { ...base.counts, differences: total }, page: { page: 1, perPage: 25, total, q: '' },
    differences: { items: Array.from({ length: n }, (_, i) => item(i)), latest: null, lastOk: { startedAt: '2026-11-23T01:00:00Z', outcome: 'ok', error: null, errorKind: null }, kind: 'all', field: 'all', fields: [{ value: 'height_req', label: 'Height' }] },
  })
  // Failure caught: a filter that changes only the local view (as before paging): the server never re-slices, so page 2 would still show rows of the old filter.
  it('changing the Type filter writes it to the URL and goes back to page 1', () => {
    render(<MasterSheetClient {...diffProps(2, 2)} />)
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'status' } })
    const { sp, opts } = lastWrite('tab=differences&page=2')
    expect(Object.fromEntries(sp)).toEqual({ tab: 'differences', kind: 'status', page: '1' })
    expect(opts?.push).toBe(true)
  })
  it('renders the page it is given (25 of 30) and the footer counts all 30', () => {
    render(<MasterSheetClient {...diffProps(25, 30)} />)
    expect(screen.getAllByRole('row')).toHaveLength(26) // header + 25
    expect(screen.getByText(/^Showing/).textContent).toBe('Showing 1–25 of 30')
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeInTheDocument() // the heading's, not a second one in the tab
    expect(screen.getAllByRole('button', { name: 'Check now' })).toHaveLength(1)
  })
})

describe('MasterSheetClient — pairing', () => {
  // Failure caught: a wrong automatic link that staff cannot see or remove would keep feeding false differences into every morning's check.
  const auto: AutoPairedLink[] = [{ linkId: 'L7', sheetRowId: 'R7', sheetName: 'Depot', detachmentId: 'd7', detachmentName: 'Depot', detail: 'Makati', pairedAt: '2026-11-28T22:00:00Z' }]
  const autoTab = (list = auto, over: Partial<MasterSheetClientProps> = {}) => onTab('auto', { autoPaired: list, autoAllRefs: refsOf(list), ...over })
  it('sites the daily check paired by itself are listed for review, and an editor can unpair one', async () => {
    const user = userEvent.setup()
    render(<MasterSheetClient {...autoTab()} />)
    expect(screen.getByText(/it won't be paired again/)).toBeInTheDocument()
    expect(screen.getByText('Makati')).toBeInTheDocument()
    await openMenu(user, 'Depot')
    await user.click(screen.getByRole('menuitem', { name: 'Unpair Depot — Makati from Depot' }))
    await waitFor(() => expect(unpair).toHaveBeenCalledWith('R7', 'd7', null))
  })
  // Failure caught (Review Focus 4): a viewer shown an action control, or an empty "Action" menu; or the facts hidden from them.
  it('a view-only user sees the automatic pairs, their headcount chip and summary, but no action control at all', () => {
    const bad = { verdict: 'mismatch' as const, siteCount: 1, standIn: false, grid: [{ field: 'Sat DS', sheet: 4, app: 7, match: false }, { field: 'Sun NS', sheet: 2, app: 2, match: true }], differing: [{ field: 'Sat DS', sheet: 4, app: 7 }], subNames: [], alone: null, hint: null }
    render(<MasterSheetClient {...autoTab([{ ...auto[0], headcount: bad }], { canEdit: false })} />)
    expect(screen.getAllByText('Depot')).toHaveLength(2) // the sheet row cell and the app detachment cell
    expect(screen.getByText('Headcount differs')).toBeInTheDocument()
    expect(screen.getByText('1 of 2 shifts differs: Sat DS sheet 4, app 7')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Headcount details for Depot' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Looks right|Mark all|Action/ })).toBeNull()
  })
  // Failure caught: the review list never shrinking (every confirmed pair stays listed forever), or "Mark all" marking only the 25 rows on the page while its label says 69.
  it('"Looks right" checks one pair and "Mark all N as checked" sends every unchecked pair, not just the page', async () => {
    const two = [...auto, { linkId: 'L8', sheetRowId: 'R8', sheetName: 'Yard', detachmentId: 'd8', detachmentName: 'Yard', pairedAt: '2026-11-28T22:00:00Z' }]
    const all = Array.from({ length: 69 }, (_, i) => ({ linkId: `L${i + 100}`, sheetRowId: `R${i + 100}`, detachmentId: `d${i + 100}` }))
    render(<MasterSheetClient {...autoTab(two, { autoAllRefs: all })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Looks right: Depot — Makati for Depot' }))
    await waitFor(() => expect(markChecked).toHaveBeenCalledWith([{ linkId: 'L7', sheetRowId: 'R7', detachmentId: 'd7' }]))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all 69 as checked' }))
    await waitFor(() => expect(markChecked).toHaveBeenLastCalledWith(all))
  })
  // Failure caught (#2804): a mis-click on "Mark all as checked" removes pairs from the review list for good, because nothing marks which paired links were automatic or lets
  // staff send one back. A manual link must never offer it, and neither may an automatic link that is still unchecked (it is in the review list already).
  it('the paired list marks automatic links, and a checked one can be sent back to review', async () => {
    const user = userEvent.setup()
    const settled = [
      ...base.settled,
      { sheetRowId: 'R7', sheetName: 'Depot', sites: [{ detachmentId: 'd7', detachmentName: 'Depot', linkId: 'L7', auto: true, checkedAt: '2026-11-29T01:00:00Z', checkedByName: 'Pat Reviewer' }], skipReason: null, combinedHint: false },
      { sheetRowId: 'R8', sheetName: 'Yard', sites: [{ detachmentId: 'd8', detachmentName: 'Yard', linkId: 'L8', auto: true, checkedAt: null, checkedByName: null }], skipReason: null, combinedHint: false },
    ]
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    expect(screen.getAllByText('Automatic')).toHaveLength(2)
    expect(screen.getByText('By hand')).toBeInTheDocument()
    expect(screen.getByText(/by Pat Reviewer/)).toBeInTheDocument()
    expect(screen.getByText('not checked yet')).toBeInTheDocument()
    await openMenu(user, 'Yard')
    expect(screen.queryByRole('menuitem', { name: /^Send back to review/ })).toBeNull()
    await user.keyboard('{Escape}')
    await openMenu(user, 'Old Site')
    expect(screen.queryByRole('menuitem', { name: /^Send back to review/ })).toBeNull()
    await user.keyboard('{Escape}')
    await openMenu(user, 'Depot')
    await user.click(screen.getByRole('menuitem', { name: 'Send back to review: Depot for Depot' }))
    // it names the check the page showed (the timestamp string unchanged), so a pair re-checked since is not cleared
    await waitFor(() => expect(unmarkChecked).toHaveBeenCalledWith([{ linkId: 'L7', sheetRowId: 'R7', detachmentId: 'd7' }], '2026-11-29T01:00:00Z'))
    cleanup()
    render(<MasterSheetClient {...onTab('paired', { settled, canEdit: false })} />)
    expect(screen.queryByRole('button', { name: /Action/ })).toBeNull()
  })
  // Failure caught (#2804, R1-B1/B2): an Undo that clears checks the mark did not make (another editor's check on a pair the bulk call skipped, or a newer check on the same
  // link): it sends back only the links the mark returned, with that call's own timestamp, and asks for the caller's own checks only.
  it('the toast after "Mark all as checked" offers an Undo that sends back only the checks that call made', async () => {
    const two = [...auto, { linkId: 'L8', sheetRowId: 'R8', sheetName: 'Yard', detachmentId: 'd8', detachmentName: 'Yard', pairedAt: '2026-11-28T22:00:00Z' }]
    // the server marked only L8: L7 had been checked by someone else in the meantime
    markChecked.mockResolvedValueOnce({ ok: true as const, marked: 1, checkedAt: '2026-11-29T02:00:00.654321+00:00', links: [{ linkId: 'L8', sheetRowId: 'R8', detachmentId: 'd8' }] })
    render(<MasterSheetClient {...autoTab(two)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all 2 as checked' }))
    await waitFor(() => expect(toasts.success).toHaveBeenCalled())
    const opts = toasts.success.mock.calls[0][1] as { action: { label: string; onClick: () => void } }
    expect(opts.action.label).toBe('Undo')
    expect(unmarkChecked).not.toHaveBeenCalled()
    opts.action.onClick()
    await waitFor(() => expect(unmarkChecked).toHaveBeenCalledWith([{ linkId: 'L8', sheetRowId: 'R8', detachmentId: 'd8' }], '2026-11-29T02:00:00.654321+00:00', true))
  })
  // Failure caught (R1-B3): "Sent back to review." shown when the link was removed since the page loaded (the database changed 0 rows); and "already sent back" in the Undo toast for the same case.
  it('a send back or an Undo that changed nothing says the list has changed, never that it was sent back', async () => {
    const user = userEvent.setup()
    const settled = [{ sheetRowId: 'R7', sheetName: 'Depot', sites: [{ detachmentId: 'd7', detachmentName: 'Depot', linkId: 'L7', auto: true, checkedAt: '2026-11-29T01:00:00Z', checkedByName: null }], skipReason: null, combinedHint: false }]
    unmarkChecked.mockResolvedValueOnce({ ok: true as const, unmarked: 0 })
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    await openMenu(user, 'Depot')
    await user.click(screen.getByRole('menuitem', { name: 'Send back to review: Depot for Depot' }))
    expect(await screen.findByText('Nothing new to send back: the list has changed.')).toBeInTheDocument()
    expect(screen.queryByText('Sent back to review.')).toBeNull()
    cleanup()
    render(<MasterSheetClient {...autoTab()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all 1 as checked' }))
    await waitFor(() => expect(toasts.success).toHaveBeenCalled())
    unmarkChecked.mockResolvedValueOnce({ ok: true as const, unmarked: 0 })
    ;(toasts.success.mock.calls[0][1] as { action: { onClick: () => void } }).action.onClick()
    await waitFor(() => expect(toasts.success).toHaveBeenLastCalledWith('Nothing to undo: the list has changed.'))
  })
  // Failure caught (R1-B4): an Undo whose response is lost after the write committed says plain "failed" and leaves the pair showing as checked.
  it('an Undo whose call rejects says it may be done and re-reads the page once', async () => {
    render(<MasterSheetClient {...autoTab()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all 1 as checked' }))
    await waitFor(() => expect(toasts.success).toHaveBeenCalled())
    unmarkChecked.mockRejectedValueOnce(new Error('network'))
    safeRefresh.mockClear()
    ;(toasts.success.mock.calls[0][1] as { action: { onClick: () => void } }).action.onClick()
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Undo failed — check your connection and try again. It may already be done.'))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })
  // Failure caught (R2-B3): a send back whose response is lost after the write committed shows "may already be done" but the pair still shows as checked until a manual reload.
  it('a send back whose call rejects says it may be done and re-reads the page once', async () => {
    const user = userEvent.setup()
    const settled = [{ sheetRowId: 'R7', sheetName: 'Depot', sites: [{ detachmentId: 'd7', detachmentName: 'Depot', linkId: 'L7', auto: true, checkedAt: '2026-11-29T01:00:00Z', checkedByName: null }], skipReason: null, combinedHint: false }]
    unmarkChecked.mockRejectedValueOnce(new Error('network'))
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    safeRefresh.mockClear()
    await openMenu(user, 'Depot')
    await user.click(screen.getByRole('menuitem', { name: 'Send back to review: Depot for Depot' }))
    expect(await screen.findByText(/It may already be done\./)).toBeInTheDocument()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })
  // Failure caught (#2916): every write on this page revalidates it, so the action's own response already re-renders the page; a refresh after a
  // successful write loads the whole page a second time (house rule h21: the "laggy button"). A write that answered never refreshes again.
  it('a write that answers never re-reads the page: pair, unpair, Looks right, send back, its Undo, Check now and an import', async () => {
    const user = userEvent.setup()
    render(<MasterSheetClient {...onTab('pair')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair with Test Site' }))
    await waitFor(() => expect(confirmPairs).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check now' })).not.toBeDisabled())
    cleanup()
    render(<MasterSheetClient {...onTab('paired')} />)
    await openMenu(user, 'Old Site')
    await user.click(screen.getByRole('menuitem', { name: 'Remove Wrong Detachment from Old Site' }))
    await waitFor(() => expect(unpair).toHaveBeenCalled())
    cleanup()
    const settled = [{ sheetRowId: 'R7', sheetName: 'Depot', sites: [{ detachmentId: 'd7', detachmentName: 'Depot', linkId: 'L7', auto: true, checkedAt: '2026-11-29T01:00:00Z', checkedByName: null }], skipReason: null, combinedHint: false }]
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    await openMenu(user, 'Depot')
    await user.click(screen.getByRole('menuitem', { name: 'Send back to review: Depot for Depot' }))
    expect(await screen.findByText('Sent back to review.')).toBeInTheDocument()
    cleanup()
    render(<MasterSheetClient {...autoTab()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Mark all 1 as checked' }))
    await waitFor(() => expect(toasts.success).toHaveBeenCalled())
    ;(toasts.success.mock.calls[0][1] as { action: { onClick: () => void } }).action.onClick()
    await waitFor(() => expect(toasts.success).toHaveBeenLastCalledWith('Sent back to review.'))
    cleanup()
    preview.mockResolvedValue({ previewId: 'p1', runId: 'run', rows })
    render(<MasterSheetClient {...onTab('import')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    fireEvent.click(await screen.findByRole('button', { name: /Apply 2 selected/ }))
    expect(await screen.findByText('Applied to 1 detachment.')).toBeInTheDocument()
    expect(safeRefresh).not.toHaveBeenCalled()
  })
  // Failure caught: a pair whose answer is lost after the write committed says "may already be saved" but the row stays in To pair until a manual reload.
  it('a pair or an import whose call rejects re-reads the page once', async () => {
    confirmPairs.mockRejectedValueOnce(new Error('network'))
    render(<MasterSheetClient {...onTab('pair')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pair with Test Site' }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    cleanup()
    apply.mockRejectedValueOnce(new Error('network'))
    preview.mockResolvedValue({ previewId: 'p1', runId: 'run', rows })
    render(<MasterSheetClient {...onTab('import')} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview import' }))
    fireEvent.click(await screen.findByRole('button', { name: /Apply 2 selected/ }))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(2))
  })
  // Failure caught: staff pairing by name alone and never seeing that the headcount disagrees (the check then raises it every morning).
  it('shows the headcount chip and one-line summary for a suggestion candidate, a paired row and an automatic pair, the differing cells behind Headcount details', async () => {
    const user = userEvent.setup()
    const grid = [{ field: 'Sat DS', sheet: 4, app: 7, match: false }, { field: 'Sun NS', sheet: 2, app: 2, match: true }]
    const bad = { verdict: 'mismatch' as const, siteCount: 1, standIn: false, grid, differing: [{ field: 'Sat DS', sheet: 4, app: 7 }], subNames: [], alone: null, hint: null }
    const good = { verdict: 'match' as const, siteCount: 2, standIn: true, grid, differing: [], subNames: [], alone: null, hint: null }
    render(<MasterSheetClient {...onTab('pair', { suggestions: [{ sheetRowId: 'R1', sheetName: 'Test Site', confidence: 'exact', candidates: [{ id: 'd1', name: 'Test Site', headcount: bad }] }] })} />)
    expect(screen.getByText('Headcount differs')).toBeInTheDocument()
    expect(screen.getByText('1 of 2 shifts differs: Sat DS sheet 4, app 7')).toBeInTheDocument()
    expect(screen.queryByText('Sat DS: sheet 4, app 7')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Headcount details' }))
    expect(screen.getByText('Sat DS: sheet 4, app 7')).toBeInTheDocument()
    cleanup()
    render(<MasterSheetClient {...onTab('paired', { settled: [{ sheetRowId: 'R2', sheetName: 'Old Site', sites: [{ detachmentId: 'd2', detachmentName: 'A' }, { detachmentId: 'd3', detachmentName: 'B' }], skipReason: null, combinedHint: false, headcount: good }] })} />)
    expect(screen.getByText('Headcount matches')).toBeInTheDocument()
    expect(screen.getByText('Same as the sheet every shift')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Headcount details for Old Site' }))
    expect(screen.getByText('total of 2 sites')).toBeInTheDocument()
    cleanup()
    render(<MasterSheetClient {...autoTab([{ ...auto[0], headcount: good }])} />)
    expect(screen.getByText('Headcount matches')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Headcount details for Depot' }))
    expect(screen.getByText('total of 2 sites')).toBeInTheDocument()
  })
  // Failure caught: a main whose sheet row lists its sub separately shows one bare "Doesn't match" and staff cannot tell why.
  it('a site with an unlinked sub shows main + sub and main alone, and the hint naming the sub', async () => {
    const user = userEvent.setup()
    const grid = [{ field: 'Mon DS', sheet: 8, app: 16, match: false }]
    const view = { verdict: 'mismatch' as const, siteCount: 1, standIn: false, grid, differing: [{ field: 'Mon DS', sheet: 8, app: 16 }], subNames: ['Cyber Park ADHOC'], alone: { verdict: 'match' as const, differing: [] }, hint: 'The sheet may list Cyber Park ADHOC on its own row — pair it there.' }
    render(<MasterSheetClient {...onTab('pair', { suggestions: [{ sheetRowId: 'R1', sheetName: 'Cyber Park', confidence: 'exact', candidates: [{ id: 'd1', name: 'Cyber Park', headcount: view }] }] })} />)
    await user.click(screen.getByRole('button', { name: 'Headcount details' }))
    expect(screen.getByText('Main + Cyber Park ADHOC:')).toBeInTheDocument()
    expect(screen.getByText('Main alone:')).toBeInTheDocument()
    expect(screen.getByText('Mon DS: sheet 8, app 16')).toBeInTheDocument()
    expect(screen.getByText('The sheet may list Cyber Park ADHOC on its own row — pair it there.')).toBeInTheDocument()
  })

  it('a saved pairing is listed with its app detachment and can be unpaired (a wrong click is recoverable)', async () => {
    const user = userEvent.setup()
    render(<MasterSheetClient {...onTab('paired')} />)
    expect(screen.getByText('Wrong Detachment')).toBeInTheDocument()
    await openMenu(user, 'Old Site')
    await user.click(screen.getByRole('menuitem', { name: 'Remove Wrong Detachment from Old Site' }))
    await waitFor(() => expect(unpair).toHaveBeenCalledWith('R2', 'd2', null))
  })
  // Failure caught: a skipped row with no way back (the reason is the only trace of it).
  it('a skipped row shows its reason and Undo skip puts it back', async () => {
    const user = userEvent.setup()
    render(<MasterSheetClient {...onTab('paired', { settled: [{ sheetRowId: 'R5', sheetName: 'Closed Site', sites: [], skipReason: 'closed', combinedHint: false }] })} />)
    // the row's own status chip, not the "Skipped" filter chip above the table
    expect(within(screen.getByRole('row', { name: /Closed Site/ })).getByText('Skipped')).toBeInTheDocument()
    expect(screen.getByText('closed')).toBeInTheDocument()
    await openMenu(user, 'Closed Site')
    await user.click(screen.getByRole('menuitem', { name: 'Undo skip for Closed Site' }))
    await waitFor(() => expect(unpair).toHaveBeenCalledWith('R5', null, 'closed'))
  })

  // Failure caught: two same-named sites on one row look identical and both Remove entries read the same, so staff remove the wrong one.
  it('two linked sites with the same name show their location and have different Remove labels; a site with no location stays name-only', async () => {
    const user = userEvent.setup()
    const settled = [{ sheetRowId: 'R4', sheetName: 'Depot', sites: [
      { detachmentId: 'dM', detachmentName: 'Depot', detail: 'Makati' },
      { detachmentId: 'dC', detachmentName: 'Depot', detail: 'Cebu City · Lahug' },
      { detachmentId: 'dN', detachmentName: 'Depot' },
    ], skipReason: null, combinedHint: false }]
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    expect(screen.getByText('Depot — Makati')).toBeInTheDocument()
    expect(screen.getByText('Depot — Cebu City · Lahug')).toBeInTheDocument()
    await openMenu(user, 'Depot')
    expect(screen.getByRole('menuitem', { name: 'Remove Depot — Makati from Depot' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Remove Depot from Depot' })).toBeInTheDocument()
    await user.click(screen.getByRole('menuitem', { name: 'Remove Depot — Cebu City · Lahug from Depot' }))
    await waitFor(() => expect(unpair).toHaveBeenCalledWith('R4', 'dC', null))
  })

  // Failure caught: a combined row bulk-paired to one site before multi-site links stays half-linked with no way to add the rest; and an add that
  // went out as 'pair' would be refused by the database (pair means "no link yet").
  it('a combined row with one site shows the hint and adds the other site through addSite, never confirmPairs', async () => {
    const user = userEvent.setup()
    const settled = [{ sheetRowId: 'R3', sheetName: 'Alpha / Beta', sites: [{ detachmentId: 'dA', detachmentName: 'Alpha' }], skipReason: null, combinedHint: true }]
    render(<MasterSheetClient {...onTab('paired', { settled })} />)
    expect(screen.getByText('Combined row — add the other sites?')).toBeInTheDocument()
    await openMenu(user, 'Alpha / Beta')
    await user.click(screen.getByRole('menuitem', { name: 'Add another site to Alpha / Beta' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add site to Alpha / Beta' }))
    await waitFor(() => expect(addSite).toHaveBeenCalledWith('R3', 'd9'))
    expect(confirmPairs).not.toHaveBeenCalled()
  })

  // Failure caught (browser check 12-03, 390 px): on a phone the half-linked combined row's hint sat behind "Details", so the card face gave no sign
  // that the row still needs its other sites.
  it('on a phone, a half-linked combined row says "Needs another site" on the card face, before Details is opened', async () => {
    const mql = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn(() => mql) })
    try {
      const settled = [{ sheetRowId: 'R3', sheetName: 'Alpha / Beta', sites: [{ detachmentId: 'dA', detachmentName: 'Alpha' }], skipReason: null, combinedHint: true }]
      render(<MasterSheetClient {...onTab('paired', { settled })} />)
      const card = (await screen.findByRole('button', { name: 'Details for Alpha / Beta' })).closest('li') as HTMLElement
      expect(within(card).getByText('Needs another site')).toBeInTheDocument()
      expect(within(card).queryByText('Combined row — add the other sites?')).toBeNull()
    } finally {
      Reflect.deleteProperty(window, 'matchMedia')
    }
  })

  // Failure caught: the last site of a row is removed while its "Add another site" picker holds a pick; the row is paired again, the picker remounts
  // empty, and "Add site" is still enabled and submits the old pick.
  it('remove the only site, then pair the row again: the add picker is closed and nothing old is submitted', async () => {
    const user = userEvent.setup()
    const paired = (sites: { detachmentId: string; detachmentName: string }[]) => [{ sheetRowId: 'R3', sheetName: 'Alpha / Beta', sites, skipReason: null, combinedHint: false }]
    const alpha = [{ detachmentId: 'dA', detachmentName: 'Alpha' }]
    const { rerender } = render(<MasterSheetClient {...onTab('paired', { settled: paired(alpha) })} />)
    await openMenu(user, 'Alpha / Beta')
    await user.click(screen.getByRole('menuitem', { name: 'Add another site to Alpha / Beta' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
    rerender(<MasterSheetClient {...onTab('paired', { settled: [] })} />)
    rerender(<MasterSheetClient {...onTab('paired', { settled: paired(alpha) })} />)
    expect(screen.queryByRole('button', { name: 'Add site to Alpha / Beta' })).toBeNull() // the picker closed with the row
    await openMenu(user, 'Alpha / Beta')
    await user.click(screen.getByRole('menuitem', { name: 'Add another site to Alpha / Beta' }))
    expect(screen.getByRole('button', { name: 'Add site to Alpha / Beta' })).toBeDisabled()
    expect(addSite).not.toHaveBeenCalled()
  })

  // Failure caught: a pick made in the table's add row, then the window crosses the 768 px breakpoint (a phone turned over): the card layout mounts its own
  // picker, empty, while "Add site" stays enabled and submits the pick nobody can see any more.
  it('crossing the phone breakpoint with a pick made leaves "Add site" disabled and sends nothing', async () => {
    const user = userEvent.setup()
    const mql = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: vi.fn(() => mql) })
    try {
      const settled = [{ sheetRowId: 'R3', sheetName: 'Alpha / Beta', sites: [{ detachmentId: 'dA', detachmentName: 'Alpha' }], skipReason: null, combinedHint: true }]
      render(<MasterSheetClient {...onTab('paired', { settled })} />)
      await openMenu(user, 'Alpha / Beta')
      await user.click(screen.getByRole('menuitem', { name: 'Add another site to Alpha / Beta' }))
      fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
      expect(screen.getByRole('button', { name: 'Add site to Alpha / Beta' })).toBeEnabled()
      mql.matches = true
      await act(async () => { for (const [, fn] of mql.addEventListener.mock.calls) (fn as () => void)() })
      expect(await screen.findByRole('button', { name: 'Add site to Alpha / Beta' })).toBeDisabled()
      expect(addSite).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(window, 'matchMedia')
    }
  })

  // Failure caught: the filter chip that changes only what the user sees: "Skipped" must reach the URL (the server filters before it pages), on page 1.
  it('the Skipped filter chip writes show=skipped on page 1', () => {
    render(<MasterSheetClient {...onTab('paired')} />)
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Skipped' }))
    const { sp } = lastWrite('tab=paired&page=3')
    expect(Object.fromEntries(sp)).toEqual({ tab: 'paired', show: 'skipped', page: '1' })
  })
})

// Failure caught: the pair card's answer not matching what is on screen (Pair naming one detachment and submitting another), or a viewer being offered it.
describe('MasterSheetClient — the pair card', () => {
  const two = [{ id: 'd1', name: 'Test Site' }, { id: 'd2', name: 'Test Site East' }]
  const sug = (candidates: { id: string; name: string }[], id = 'R1', name = 'Test Site', confidence: 'exact' | 'maybe' = 'maybe') => ({ sheetRowId: id, sheetName: name, confidence, candidates })
  const pairTab = (suggestions: ReturnType<typeof sug>[], over: Partial<MasterSheetClientProps> = {}) => onTab('pair', { suggestions, ...over })

  it('asks which app detachment, with one radio per candidate; choosing the second makes the button name it and pairs that one', async () => {
    render(<MasterSheetClient {...pairTab([sug(two)])} />)
    expect(screen.getByText('Which app detachment is this?')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Another detachment…' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Test Site East' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pair with Test Site East' }))
    await waitFor(() => expect(confirmPairs).toHaveBeenCalledWith([{ sheetRowId: 'R1', detachmentId: 'd2' }], 'manual'))
  })
  // Failure caught: several candidates and no exact name match, and the first one is pre-picked for the operator: one click on Pair links a wrong site.
  it('a row with several candidates and no exact match opens with nothing chosen and Pair disabled', () => {
    render(<MasterSheetClient {...pairTab([sug(two)])} />)
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
  })
  it('an exact name match opens with its one candidate chosen', () => {
    render(<MasterSheetClient {...pairTab([sug([{ id: 'd1', name: 'Test Site' }], 'R1', 'Test Site', 'exact')])} />)
    expect(screen.getByRole('radio', { name: 'Test Site' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Pair with Test Site' })).toBeEnabled()
  })
  it('chips: Combined row for a slash name, Exact name match for an exact suggestion', () => {
    render(<MasterSheetClient {...pairTab([sug([{ id: 'd1', name: 'Alpha' }], 'R1', 'Alpha / Beta'), sug([{ id: 'd3', name: 'Gamma' }], 'R3', 'Gamma', 'exact')])} />)
    expect(screen.getAllByText('Combined row')).toHaveLength(1)
    expect(screen.getAllByText('Exact name match')).toHaveLength(1)
  })
  // Failure caught (Review Focus 5): a suggestion with no candidate offering a dead Pair, or one that submits an empty detachment.
  it('with no candidates "Another detachment…" is already chosen and Pair stays off until one is picked', async () => {
    render(<MasterSheetClient {...pairTab([sug([])])} />)
    expect(screen.getByRole('radio', { name: 'Another detachment…' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
    expect(screen.getByRole('button', { name: 'Pair' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }))
    await waitFor(() => expect(confirmPairs).toHaveBeenCalledWith([{ sheetRowId: 'R1', detachmentId: 'd9' }], 'manual'))
  })
  // Failure caught: a "not in the app" saved with no reason (the reason is the only record of why the row was skipped).
  it('Not in the app… asks why, keeps Save off while the reason is blank, and skips with the trimmed reason', async () => {
    render(<MasterSheetClient {...pairTab([sug(two)])} />)
    expect(screen.queryByLabelText('Why is it not in the app?')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not in the app…' }))
    const save = screen.getByRole('button', { name: 'Save as not in the app' })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Why is it not in the app?'), { target: { value: '   ' } })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Why is it not in the app?'), { target: { value: ' closed ' } })
    fireEvent.click(save)
    await waitFor(() => expect(skipSheetRow).toHaveBeenCalledWith('R1', 'closed'))
  })
  // Failure caught (Review Focus 3): a row paired from the list drops out and the choice / reason typed for the NEXT row lands on another row.
  it('when a row leaves the list, the other row keeps its own chosen radio and reason', () => {
    const r1 = sug(two, 'R1', 'Site One')
    const r2 = sug([{ id: 'd5', name: 'Site Two A' }, { id: 'd6', name: 'Site Two B' }], 'R2', 'Site Two')
    const { rerender } = render(<MasterSheetClient {...pairTab([r1, r2])} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Site Two B' }))
    const card2 = () => within(screen.getByRole('heading', { name: 'Site Two' }).closest('li') as HTMLElement)
    fireEvent.click(card2().getByRole('button', { name: 'Not in the app…' }))
    fireEvent.change(card2().getByLabelText('Why is it not in the app?'), { target: { value: 'closed' } })
    rerender(<MasterSheetClient {...pairTab([r2])} />)
    expect(card2().getByRole('radio', { name: 'Site Two B' })).toHaveAttribute('aria-checked', 'true')
    expect(card2().getByLabelText('Why is it not in the app?')).toHaveValue('closed')
    expect(card2().getByRole('button', { name: 'Pair with Site Two B' })).toBeEnabled()
  })
  it('an error from Pair shows under that card, not only at the top', async () => {
    confirmPairs.mockResolvedValueOnce({ error: 'Already paired by someone else' })
    render(<MasterSheetClient {...pairTab([sug(two)])} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Test Site' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pair with Test Site' }))
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('Already paired by someone else')
    expect(status.closest('li')).not.toBeNull()
  })
  // Failure caught: "Confirm all 30 exact matches" confirming only the 25 rows on the page (or the label counting the page, not the list).
  it('"Confirm all N exact matches" sends every exact pair on every page', async () => {
    const all = Array.from({ length: 30 }, (_, i) => ({ sheetRowId: `R${i}`, detachmentId: `d${i}` }))
    const shown = all.slice(0, 25).map((p) => sug([{ id: p.detachmentId, name: `Site ${p.sheetRowId}` }], p.sheetRowId, `Site ${p.sheetRowId}`, 'exact'))
    render(<MasterSheetClient {...pairTab(shown, { exactAllPairs: all, page: { page: 1, perPage: 25, total: 30, q: '' } })} />)
    expect(screen.getAllByRole('radio', { name: /^Site R/ })).toHaveLength(25)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm all 30 exact matches' }))
    await waitFor(() => expect(confirmPairs).toHaveBeenCalledWith(all, 'bulk'))
  })

  // Failure caught: Pair submitting a detachment that is not on screen (a picker that remounted empty, or a choice no longer offered).
  it('leaving "Another detachment…" forgets the picked detachment, so Pair is off until one is picked again', () => {
    render(<MasterSheetClient {...pairTab([sug([{ id: 'd1', name: 'Test Site' }])])} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Another detachment…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
    expect(screen.getByRole('button', { name: /^Pair/ })).toBeEnabled()
    fireEvent.click(screen.getByRole('radio', { name: 'Test Site' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Another detachment…' }))
    expect(screen.getByRole('button', { name: /^Pair/ })).toBeDisabled()
  })

  // Failure caught: a refresh drops the operator's chosen site from the candidates and the pick silently switches to another site that Pair then links.
  // Failure caught (R2-B1): the chosen site B drops out in the same refresh that brings an exact match A, and Pair, enabled on A, links a site nobody picked.
  it('a chosen site that drops out while an exact match arrives leaves nothing chosen and Pair disabled', () => {
    const { rerender } = render(<MasterSheetClient {...pairTab([sug(two)])} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Test Site East' }))
    rerender(<MasterSheetClient {...pairTab([sug([{ id: 'd1', name: 'Test Site' }], 'R1', 'Test Site', 'exact')])} />)
    expect(screen.getByRole('radio', { name: 'Test Site' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
  })
  it('a remembered choice that is no longer offered is cleared: nothing chosen, Pair disabled, nothing sent', () => {
    const { rerender } = render(<MasterSheetClient {...pairTab([sug(two)])} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Test Site East' }))
    rerender(<MasterSheetClient {...pairTab([sug([{ id: 'd1', name: 'Test Site' }, { id: 'd3', name: 'Test Site West' }])])} />)
    expect(screen.getAllByRole('radio').map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled()
    expect(confirmPairs).not.toHaveBeenCalled()
  })
})

// Failure caught: Row IDs are free sheet text; one named like an Object.prototype member (`constructor`, `toString`) read an inherited function from the
// row-keyed state, so the page re-rendered without end (with a candidate), threw on `.trim` (editors), or enabled Pair with nothing picked (no candidate).
describe('MasterSheetClient — pairing, Row IDs named like Object.prototype members', () => {
  it('renders, keeps Pair off until a real pick, and does not loop', () => {
    const suggestions = [
      { sheetRowId: 'constructor', sheetName: 'Site A', confidence: 'exact' as const, candidates: [{ id: 'd1', name: 'Site A' }] },
      { sheetRowId: 'toString', sheetName: 'Site B', confidence: 'maybe' as const, candidates: [] },
    ]
    render(<MasterSheetClient {...onTab('pair', { suggestions })} />)
    for (const b of screen.getAllByRole('button', { name: 'Not in the app…' })) fireEvent.click(b)
    const reasons = screen.getAllByLabelText('Why is it not in the app?')
    expect(reasons).toHaveLength(2)
    for (const r of reasons) expect(r).toHaveValue('')
    expect(screen.getAllByRole('button', { name: 'Save as not in the app' }).every((b) => (b as HTMLButtonElement).disabled)).toBe(true)
    const pairs = screen.getAllByRole('button', { name: /^Pair/ })
    expect(pairs[0]).toBeEnabled() // Site A is an exact match: it sits on its candidate
    expect(pairs[1]).toBeDisabled() // Site B has nothing picked
    fireEvent.click(screen.getAllByRole('button', { name: 'Pick d9' })[0])
    expect(screen.getAllByRole('button', { name: /^Pair/ })[1]).toBeEnabled()
  })
})

// Failure caught: a row with no candidates (Other), then one, then none again remounts an empty picker while Pair stays on for the first pick.
describe('MasterSheetClient — pairing candidates refresh', () => {
  it('a candidate that appears and goes away does not bring back the detachment picked before it', () => {
    const sug = (candidates: { id: string; name: string }[]) => onTab('pair', { suggestions: [{ sheetRowId: 'R1', sheetName: 'Test Site', confidence: 'maybe' as const, candidates }] })
    const { rerender } = render(<MasterSheetClient {...sug([])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pick d9' }))
    expect(screen.getByRole('button', { name: /^Pair/ })).toBeEnabled()
    rerender(<MasterSheetClient {...sug([{ id: 'd1', name: 'Test Site' }])} />)
    rerender(<MasterSheetClient {...sug([])} />)
    expect(screen.getByRole('button', { name: /^Pair/ })).toBeDisabled()
  })
})

describe('MasterSheetClient — access', () => {
  it('edit buttons are hidden for view-only access', async () => {
    render(<MasterSheetClient {...onTab('pair', { canEdit: false })} />)
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Confirm all/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Pair/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Not in the app/ })).toBeNull()
    expect(screen.queryByRole('radio', { name: 'Another detachment…' })).toBeNull()
    expect(screen.getByRole('radio', { name: 'Test Site' })).toBeInTheDocument()
    cleanup()
    render(<MasterSheetClient {...onTab('paired', { canEdit: false })} />)
    expect(screen.queryByRole('button', { name: /Action/ })).toBeNull()
    expect(screen.getByText('Wrong Detachment')).toBeInTheDocument()
    cleanup()
    render(<MasterSheetClient {...onTab('import', { canEdit: false })} />)
    expect(screen.queryByRole('button', { name: 'Preview import' })).toBeNull()
  })

  it('an editor sees Check now and the bulk confirm for exact matches', () => {
    render(<MasterSheetClient {...base} />)
    expect(screen.getByRole('button', { name: 'Check now' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm all 1 exact matches' })).toBeInTheDocument()
  })
})
