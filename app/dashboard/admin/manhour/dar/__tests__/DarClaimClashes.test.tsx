import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import type { OpenClaimClash } from '@/lib/dar/claim-clashes'

const { resolve, resolveHold, refresh, push } = vi.hoisted(() => ({ resolve: vi.fn(), resolveHold: vi.fn(), refresh: vi.fn(), push: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../claim-clash-actions', () => ({ resolveClaimClash: (...a: unknown[]) => resolve(...a), resolveClosedCellHold: (...a: unknown[]) => resolveHold(...a) }))

import { DarClaimClashes } from '../DarClaimClashes'
import { DarOfficeQueue } from '../DarOfficeQueue'
import { DarSourceConflictHistory } from '../DarSourceConflictHistory'
import type { OpenClosedHold } from '@/lib/dar/closed-cell-holds'
import type { HistoryRow } from '@/lib/dar/source-conflict-history'

const site = (id: string, name: string, role: 'holder' | 'attempt' | 'cell', closed = false, allowed = false) => ({ siteId: id, siteName: name, role, closed, allowed })
const clash = (over: Partial<OpenClaimClash> = {}): OpenClaimClash => ({
  id: 'c1', rowKind: 'open', guardId: 'g1', guardName: 'Tizuse Sefose', workDate: '2026-12-01',
  holderDetachmentId: 'dA', holderDetachmentName: 'Site A', holderPostName: 'Gate 1', holderShift: 'DS',
  attemptDetachmentId: 'dB', attemptDetachmentName: 'Site B', attemptPostName: 'Lobby', attemptShift: 'NS', attemptStatusCode: 'present',
  attemptedByName: 'Pat Supervisor', attemptedVia: 'submit', attemptCount: 1, lastAttemptAt: '2026-12-01T10:00:00Z',
  version: 4, holderEntryId: 'eA', stillClashing: true, nobodyCounts: false,
  decidedSiteId: null, decidedSiteName: null, decidedPending: false, closedOkByName: null,
  moveSites: [site('dA', 'Site A', 'holder'), site('dB', 'Site B', 'attempt')], cellDetachmentId: null, cellDetachmentName: null, canEdit: true, ...over,
})
const pendingRow = (over: Partial<OpenClaimClash> = {}) => clash({ rowKind: 'pending', decidedSiteId: 'dB', decidedSiteName: 'Site B', decidedPending: true, ...over })
const OK = { ok: true, resolution: 'count_at_attempt', unchanged: false, notified: true, attemptClosed: false, attemptSiteName: 'Site B', attemptDarHref: '/dashboard/admin/manhour/dar/dB/2026-12-01' }

beforeEach(() => { vi.clearAllMocks(); resetSafeRefresh(); stubPing() })
afterEach(cleanup)

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const text = () => document.body.textContent ?? ''

describe('DarClaimClashes', () => {
  it('renders nothing when there is nothing to sort', () => {
    const { container } = render(<DarClaimClashes clashes={[]} canEdit />)
    expect(container).toBeEmptyDOMElement()
  })

  // FAILS IF a view-only Manhour admin is shown buttons the database would refuse.
  it('hides the buttons when the admin cannot edit Manhour', () => {
    render(<DarClaimClashes clashes={[clash(), pendingRow({ id: 'c2' })]} canEdit={false} />)
    expect(screen.getAllByText('Tizuse Sefose', { exact: false }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button')).toBeNull()
  })

  // FAILS IF the confirm still says A's line becomes borrowed NOW (the old design), or omits the period lines / the non-present status warning.
  it('Count at B confirm: the pay moves when B files, A keeps the hours, every site\'s period is named, a non-present status warns', async () => {
    render(<DarClaimClashes clashes={[clash({ attemptStatusCode: 'VL', moveSites: [site('dA', 'Site A', 'holder', true, false), site('dB', 'Site B', 'attempt')] })]} canEdit />)
    click('Count at Site B')
    const d = await dialog()
    expect(d.textContent).toContain("Tizuse Sefose will count at Site B for December 1, 2026 once Site B's report is submitted with them. Until then Site A keeps the hours. Site B's supervisor will be told.")
    expect(d.textContent).toContain("Site A's payroll for this day is closed.")
    expect(d.textContent).toContain("Site B's payroll for this day is open.")
    expect(d.textContent).toContain('Site B marked Tizuse Sefose Vacation Leave on its report: if Site B files that, Tizuse Sefose gets no hours for December 1, 2026.')
    expect(d.textContent).not.toMatch(/borrowed/i)
  })

  // FAILS IF the dialog sends something other than the version, the holder line and the action it showed.
  it('confirming Count at B sends the action, version and holder line, then toasts the waiting result', async () => {
    resolve.mockResolvedValue(OK)
    render(<DarClaimClashes clashes={[clash()]} canEdit />)
    click('Count at Site B')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ clashId: 'c1', action: 'attempt', expectedVersion: 4, expectedHolderEntryId: 'eA', expectedClosedSiteIds: null }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('will count at Site B once Site B\'s report is submitted')))
  })

  // FAILS IF nobody was told (the supervisor's account is gone) and the admin still gets a plain success (R1-B7).
  it('nobody notified: the toast tells the admin to file B\'s report, with the link', async () => {
    resolve.mockResolvedValue({ ...OK, notified: false })
    render(<DarClaimClashes clashes={[clash()]} canEdit />)
    click('Count at Site B')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [t, opts] = toast.success.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    expect(t).toContain("Open Site B's report and submit it yourself.")
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/manhour/dar/dB/2026-12-01')
  })

  // FAILS IF, on B's own DAR page, the toast still says to open B's report and offers a button to the page the reader is already on.
  it('on B\'s own page the nobody-notified toast says to submit this report and has no link button', async () => {
    resolve.mockResolvedValue({ ...OK, notified: false })
    render(<DarClaimClashes clashes={[clash()]} canEdit currentSiteId="dB" />)
    click('Count at Site B')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const call = toast.success.mock.calls[0] as [string, { action?: unknown } | undefined]
    expect(call[0]).toContain('Submit this report yourself.')
    expect(call[0]).not.toContain("Open Site B's report")
    expect(call[1]?.action).toBeUndefined()
  })

  // FAILS IF a pending row looks like an open one: no Keep at A, no wait for B, or A shown as already moved.
  it('pending row: waits for B, offers Keep at A and the link to B\'s report, sends Keep as holder', async () => {
    resolve.mockResolvedValue({ ...OK, resolution: 'count_at_holder' })
    render(<DarClaimClashes clashes={[pendingRow()]} canEdit />)
    expect(text()).toContain('Waiting for Site B to file.')
    expect(screen.getByRole('link', { name: "Open Site B's report" }).getAttribute('href')).toBe('/dashboard/admin/manhour/dar/dB/2026-12-01')
    expect(screen.queryByRole('button', { name: /Count at/ })).toBeNull()
    click('Keep at Site A')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ action: 'holder', expectedHolderEntryId: 'eA', expectedClosedSiteIds: null })))
  })

  it('pending row with nobody holding: says A no longer has the guard and B can file', () => {
    render(<DarClaimClashes clashes={[pendingRow({ nobodyCounts: true, holderEntryId: null })]} canEdit />)
    expect(text()).toContain('Site A no longer has Tizuse Sefose on its report. Site B can file them.')
  })

  // FAILS IF Allow the move names fewer sites than it sends, or sends sites the admin was not shown, or hides that B's own day is closed.
  it('closed payroll: the row names the sites, Allow the move confirms with every closed site and sends exactly those', async () => {
    resolve.mockResolvedValue({ ...OK, resolution: 'allow_closed', attemptClosed: true })
    const moveSites = [site('dA', 'Site A', 'holder', true, false), site('dB', 'Site B', 'attempt', true, false), site('dC', 'Site C', 'cell', false, false)]
    render(<DarClaimClashes clashes={[pendingRow({ moveSites })]} canEdit />)
    expect(text()).toContain("The payroll of Site A and Site B for this day is closed. Site B's report can't move Tizuse Sefose until you allow it.")
    click('Allow the move')
    const d = await dialog()
    expect(d.textContent).toContain("Allow Tizuse Sefose's hours to move from Site A to Site B for December 1, 2026, although the payroll of Site A and Site B for that day is closed? It happens when Site B's report is submitted with Tizuse Sefose on it.")
    expect(d.textContent).toContain("Site B's own payroll for that day is closed, so Site B's supervisor can't submit it: an admin has to file Tizuse Sefose on Site B's report.")
    fireEvent.click(await dialogBtn('Allow'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ clashId: 'c1', action: 'allow_closed', expectedVersion: 4, expectedHolderEntryId: 'eA', expectedClosedSiteIds: ['dA', 'dB'] }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Site B's own payroll for that day is closed"), expect.anything()))
  })

  // FAILS IF an allowed move keeps offering Allow, or loses who allowed it.
  it('allowed: shows who allowed it and no Allow button', () => {
    render(<DarClaimClashes clashes={[pendingRow({ closedOkByName: 'Ana Admin', moveSites: [site('dA', 'Site A', 'holder', true, true), site('dB', 'Site B', 'attempt')] })]} canEdit />)
    expect(text()).toContain('Allowed by Ana Admin although the payroll of Site A is closed.')
    expect(screen.queryByRole('button', { name: 'Allow the move' })).toBeNull()
  })

  // FAILS IF a hand-corrected time record leaves the list without anyone checking it, or Done sends the wrong action.
  it('moved_cell_kept: asks for a check, links the time record, Done sends seen', async () => {
    resolve.mockResolvedValue({ ...OK, resolution: 'seen' })
    render(<DarClaimClashes clashes={[clash({ rowKind: 'moved_cell_kept', stillClashing: false, cellDetachmentId: 'dC', cellDetachmentName: 'Site C' })]} canEdit timeRecordHrefs={{ c1: '/dashboard/admin/manhour/dmc/dC/PP23-2026' }} />)
    expect(text()).toContain("their time record was corrected by hand, so it still shows Site C's times. Check the time record, then press Done.")
    expect(screen.getByRole('link', { name: "Open the site's payroll checks" }).getAttribute('href')).toBe('/dashboard/admin/manhour/dmc/dC/PP23-2026')
    click('Done')
    await dialog()
    fireEvent.click(await dialogBtn('Done'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ action: 'seen' })))
  })

  // FAILS IF the editor cannot see the guard-day's saved clock times (every site, hand edit flagged) before pressing Done, or an empty / failed read looks like data.
  it('shows the saved time entries in the row, the empty state, and a load error in the box', () => {
    const entries = { c1: [
      { id: 'e1', siteName: 'Site C', timeIn: '2026-12-01T00:15:00Z', timeOut: '2026-12-01T10:30:00Z', status: 'present', handEdited: true },
      { id: 'e2', siteName: 'Site A', timeIn: null, timeOut: null, status: 'absent', handEdited: false },
    ] }
    const { unmount } = render(<DarClaimClashes clashes={[clash({ rowKind: 'moved_cell_kept', stillClashing: false }), clash({ id: 'c2' })]} canEdit dayEntries={entries} />)
    const boxes = screen.getAllByTestId('clash-day-entries')
    expect(boxes[0].textContent).toContain('Site C: in Dec 1, 8:15 AM, out Dec 1, 6:30 PM · Present · corrected by hand')
    expect(boxes[0].textContent).toContain('Site A: in —, out — · Absent')
    expect(boxes[1].textContent).toContain('No saved time entries for this day.')
    unmount()
    render(<DarClaimClashes clashes={[clash()]} canEdit dayEntriesFailed />)
    expect(screen.getByTestId('clash-day-entries').textContent).toContain('could not be loaded')
  })

  // FAILS IF a kept cell whose site was deleted is shown as belonging to the old holder A, or still offers a link to a page it is not on.
  it('moved_cell_kept with no site: says so, never names A, no link; Done stays', () => {
    render(<DarClaimClashes clashes={[clash({ rowKind: 'moved_cell_kept', stillClashing: false, cellDetachmentId: null, cellDetachmentName: null })]} canEdit />)
    expect(text()).toContain('their time record was corrected by hand, so it is no longer at any site.')
    expect(text()).not.toContain("Site A's times")
    expect(screen.queryByRole('link', { name: "Open the site's payroll checks" })).toBeNull()
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy()
  })

  // FAILS IF "B took them off after the move" reappears silently as "A keeps the hours" or has no way to leave the list.
  it('moved_unclaimed: says nobody counts, links B\'s report and closes with seen', async () => {
    resolve.mockResolvedValue({ ...OK, resolution: 'seen' })
    render(<DarClaimClashes clashes={[clash({ rowKind: 'moved_unclaimed', nobodyCounts: true, stillClashing: false })]} canEdit />)
    expect(text()).toContain('Site B took them off after the office moved them there. Site B can file them again.')
    expect(screen.getByRole('link', { name: "Open Site B's report" })).toBeTruthy()
    click('Close')
    await dialog()
    fireEvent.click(await dialogBtn('Close'))
    await waitFor(() => expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ action: 'seen' })))
  })

  // FAILS IF B's own DAR page offers a link to the page the reader is already on (or the dashboard loses the link).
  it('on the filing site\'s own DAR page the link to B\'s report is left out; the dashboard keeps it', () => {
    const rows = [clash({ rowKind: 'moved_unclaimed', nobodyCounts: true, stillClashing: false })]
    const { unmount } = render(<DarClaimClashes clashes={rows} canEdit currentSiteId="dB" />)
    expect(screen.queryByRole('link', { name: "Open Site B's report" })).toBeNull()
    expect(text()).toContain('This report is one of the sites involved for these guards on')
    unmount()
    render(<DarClaimClashes clashes={rows} canEdit currentSiteId="dA" />)
    expect(screen.getByRole('link', { name: "Open Site B's report" })).toBeTruthy()
    cleanup()
    render(<DarClaimClashes clashes={rows} canEdit />)
    expect(screen.getByRole('link', { name: "Open Site B's report" })).toBeTruthy()
    expect(text()).not.toContain('one of the sites involved')
  })

  // FAILS IF the two "nobody counts" readings are mixed up: B told it can file while the office decided another site (or the reverse).
  it('open, nobody counts: B can file when no decision blocks it; otherwise it names the decided site', () => {
    const { unmount } = render(<DarClaimClashes clashes={[clash({ nobodyCounts: true, stillClashing: false })]} canEdit />)
    expect(text()).toContain('No site counts Tizuse Sefose for')
    expect(text()).toContain('Site B can file them.')
    expect(screen.getByRole('link', { name: "Open Site B's report" })).toBeTruthy()
    unmount()
    render(<DarClaimClashes clashes={[clash({ nobodyCounts: true, stillClashing: false, decidedSiteId: 'dC', decidedSiteName: 'Site C' })]} canEdit />)
    expect(text()).toContain("No site counts Tizuse Sefose now, but the office decided they count at Site C, so Site B can't file them.")
    expect(screen.queryByRole('link', { name: "Open Site B's report" })).toBeNull()
  })

  // FAILS IF an open row hides that the office already decided another site for this guard-day.
  it('open row with a decision elsewhere shows the decided-elsewhere line', () => {
    render(<DarClaimClashes clashes={[clash({ decidedSiteId: 'dC', decidedSiteName: 'Site C', decidedPending: true })]} canEdit />)
    expect(text()).toContain('The office already decided Tizuse Sefose counts at Site C (waiting for Site C to file).')
  })

  // FAILS IF an already-sorted clash still offers a pay-changing choice.
  it('Already sorted shows only Close', () => {
    render(<DarClaimClashes clashes={[clash({ stillClashing: false })]} canEdit />)
    expect(screen.getByText('Already sorted')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Count at/ })).toBeNull()
  })

  // FAILS IF a stale choice (version / payroll changed) leaves the old list on screen.
  it('a refused stale choice shows the sentence and reloads the list once', async () => {
    resolve.mockResolvedValue({ error: 'This changed while you were looking. The list has been refreshed.', refresh: true })
    render(<DarClaimClashes clashes={[clash()]} canEdit />)
    click('Count at Site B')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This changed while you were looking. The list has been refreshed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // FAILS IF holder_changed is told as success: nothing was changed and the admin must choose again.
  it('holder_changed asks again instead of reporting success', async () => {
    resolve.mockResolvedValue({ ...OK, resolution: 'holder_changed' })
    render(<DarClaimClashes clashes={[clash()]} canEdit />)
    click('Count at Site B')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('choose again')))
    expect(toast.success).not.toHaveBeenCalled()
  })
})

// ── Closed-pay holds and the office queue (#2968 PR 2) ──────────────────────────────────────────────────────────────────────────────────────────────────────
const hold = (over: Partial<OpenClosedHold> = {}): OpenClosedHold => ({
  id: 'h1', guardId: 'g1', guardName: 'Tizuse Sefose', workDate: '2026-12-01', aId: 'dA', aName: 'Site A', bId: 'dB', bName: 'Site B', state: 'held', holdCount: 1, heldByName: 'Pat Supervisor',
  cell: { id: 'c1', detachmentId: 'dA', source: 'soundoff', status: 'present', timeIn: '2026-12-01T01:00:00Z', timeOut: '2026-12-01T09:00:00Z', hoursWorked: 8, hoursRendered: 7.5 },
  bTimeIn: '2026-12-01T02:00:00Z', bTimeOut: '2026-12-01T10:00:00Z', bStatusCode: 'present', bStatusLabel: 'Present', aClosed: true, bClosed: false, bLineNeeds: null,
  countResult: { status: 'present', hours: 8, timeIn: '2026-12-01T02:00:00Z', timeOut: '2026-12-01T10:00:00Z' }, charts: [], token: 'tok', canEdit: true, ...over,
})
const queue = (over: Partial<Parameters<typeof DarOfficeQueue>[0]> = {}) => render(
  <DarOfficeQueue canEdit clashes={[]} clashesFailed={false} clashTimeRecordHrefs={{}} dayEntries={{}} dayEntriesFailed={false} holds={[hold()]} holdsFailed={false} holdTimeRecordHrefs={{}}
    history={<p>history body</p>} {...over} />,
)

describe('DarOfficeQueue', () => {
  // FAILS IF the held tab is missing or unreachable (nobody can see a hold), a tab with nothing in it is still offered, or the default is not the first tab with rows.
  it('offers a tab only while it has rows and opens on the first one; History is always offered', () => {
    queue({ clashes: [clash()] })
    expect(screen.getByRole('tab', { name: 'Guards on two reports (1)' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Held: closed payroll (1)' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'History' })).toBeTruthy()
    expect(screen.getByText('Count at Site B')).toBeTruthy()   // the clash tab is the open one
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Held: closed payroll (1)' }))
    expect(screen.getByTestId('hold-values')).toBeTruthy()
    cleanup()
    queue({ holds: [] })
    expect(screen.queryByRole('tab', { name: /Held/ })).toBeNull()
    expect(screen.queryByRole('tab', { name: /two reports/ })).toBeNull()
    expect(screen.getByRole('tab', { name: 'History' })).toBeTruthy()
  })

  // FAILS IF a normal day (no clash, no hold) opens the office box on a full History list above the daily table, or History cannot be reached without a hist_ URL.
  it('with nothing to decide no tab is open: History is a link that asks the page to load it', () => {
    queue({ holds: [], history: null, historyHref: '/dashboard/admin/manhour/dar?hist_page=1' })
    expect(screen.getByRole('link', { name: 'History' }).getAttribute('href')).toBe('/dashboard/admin/manhour/dar?hist_page=1')
    expect(screen.queryByRole('tab', { selected: true })).toBeNull()
    expect(screen.queryByText('history body')).toBeNull()
    cleanup()
    queue({ holds: [], openOnHistory: true })   // the page loaded History for a hist_ URL: it is the open tab
    expect(screen.getByText('history body')).toBeTruthy()
  })

  // FAILS IF the History link's navigation (same mounted page, new search params) loads History but leaves the old tab open, so the office has to click History a second time (R2-B1).
  it('re-opens on History when the page navigates to a hist_ URL without remounting', () => {
    const props = { canEdit: true, clashes: [], clashesFailed: false, clashTimeRecordHrefs: {}, dayEntries: {}, dayEntriesFailed: false, holds: [hold()], holdsFailed: false, holdTimeRecordHrefs: {} }
    const { rerender } = render(<DarOfficeQueue {...props} history={null} historyHref="/dashboard/admin/manhour/dar?hist_page=1" />)
    expect(screen.getByTestId('hold-values')).toBeTruthy()   // the Held tab is open
    rerender(<DarOfficeQueue {...props} history={<p>history body</p>} openOnHistory />)
    expect(screen.getByText('history body')).toBeTruthy()
    expect(screen.queryByTestId('hold-values')).toBeNull()
  })

  // FAILS IF one failing history load blanks the queue (the Held tab must still render), or the failure shows as an empty range.
  it('a failed History load shows its message and the other tabs still render', () => {
    const failedHistory = <DarSourceConflictHistory rows={[]} total={0} failed filters={{ site: null, from: null, to: null, source: null, page: 1 }} siteOptions={[]} baseParams={[]} />
    queue({ history: failedHistory, openOnHistory: true })
    expect(screen.getByText('History could not be loaded.')).toBeTruthy()
    expect(screen.queryByText('No time-record conflicts in this range.')).toBeNull()
    expect(screen.getByRole('tab', { name: 'Held: closed payroll (1)' })).toBeTruthy()
  })

  // FAILS IF the History rows lose their chip kinds (a hand-edit label on a record the DAR merely owns, a decided hold without its outcome).
  it('History renders the four chip kinds from the rows', () => {
    const r = (id: string, over: Partial<HistoryRow>): HistoryRow => ({
      id, guardName: 'Tizuse Sefose', workDate: '2026-12-01', detachmentId: 'dA', detachmentName: 'Site A', attemptDetachmentId: 'dB', attemptDetachmentName: 'Site B', fromSource: 'soundoff', toSource: 'dar',
      resolution: 'overwritten', outcome: null, wasManuallyEdited: false, priorTimeIn: null, priorTimeOut: null, priorHours: 8, newTimeIn: null, newTimeOut: null, newHours: 7, resolvedByName: null, closedOverrideSites: [], ...over,
    })
    const rows = [r('1', {}), r('2', { resolution: 'kept_prior', wasManuallyEdited: true }), r('3', { resolution: 'kept_prior' }), r('4', { resolution: 'held_closed_period', outcome: 'counted_at_attempt', closedOverrideSites: ['dA'] })]
    render(<DarSourceConflictHistory rows={rows} total={4} failed={false} filters={{ site: null, from: null, to: null, source: null, page: 1 }} siteOptions={[]} baseParams={[]} />)
    expect(screen.getAllByTestId('history-chip').map(c => c.textContent)).toEqual(['Replaced', 'Kept (hand-edited)', 'Prior record kept', 'Office counted at Site B (closed pay changed: Site A)'])
  })
})

describe('DarClosedCellHolds', () => {
  const holds = (...h: OpenClosedHold[]) => queue({ holds: h, history: null })

  // FAILS IF the row shows the stored prior hours (8) while payroll pays hours_rendered (7.5), or any of the three states loses its text / buttons (P1-B).
  it('shows the live hours (rendered before worked) and the three states', () => {
    holds(hold(), hold({ id: 'h2', state: 'no_time_record', cell: null }), hold({ id: 'h3', state: 'sorted' }))
    expect(screen.getAllByTestId('hold-values')[0].textContent).toContain('7.50 hours')
    expect(screen.getAllByTestId('hold-values')[0].textContent).not.toContain('8.00 hours')
    expect(screen.getByText(/No time record: Site A's record for Tizuse Sefose/)).toBeTruthy()
    expect(screen.getByText('Already sorted')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
    // held: Keep + Count + the closed-period link; no_time_record: Count only
    expect(screen.getAllByRole('button', { name: 'Keep at Site A' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Count at Site B' })).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Payroll periods' })).toBeTruthy()
  })

  it('a view-only admin gets no buttons', () => {
    queue({ canEdit: false, history: null })
    expect(screen.getAllByTestId('hold-values')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Keep|Count/ })).toBeNull()
  })

  // FAILS IF Count at B does not name each closed site, B's own status with the resulting hours, and the saved charts, or sends a different site list than the one it showed (the database compares them as a set).
  it('Count at B confirm names the closed sites, B\'s status with the resulting hours, and the charts, and sends exactly those sites', async () => {
    resolveHold.mockResolvedValue({ ok: true, outcome: 'counted_at_attempt', notified: true, bSiteName: 'Site B', bDarHref: '/x', guardName: 'Tizuse Sefose' })
    holds(hold({
      bClosed: true, bStatusCode: 'absent', bStatusLabel: 'Absent', countResult: { status: 'absent', hours: 0, timeIn: null, timeOut: null },
      charts: [{ id: 'c1', detachmentId: 'dA', periodCode: 'P1', signed: true, hasSnapshot: true }, { id: 'c2', detachmentId: 'dB', periodCode: 'P2', signed: false, hasSnapshot: false }],
    }))
    click('Count at Site B')
    const d = await dialog()
    expect(d.textContent).toContain("Site A's payroll for December 1, 2026 is closed: this changes closed pay.")
    expect(d.textContent).toContain("Site B's payroll for December 1, 2026 is closed: this changes closed pay.")
    expect(d.textContent).toContain("Site B's report says Tizuse Sefose was Absent: after this Tizuse Sefose has 0.00 hours on December 1, 2026 (Site A's 7.50 closed hours are removed).")
    expect(d.textContent).toContain('Check these saved time charts before using them for pay: Site A P1 (signed), Site B P2 (cannot be checked automatically).')
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(resolveHold).toHaveBeenCalledWith({ holdId: 'h1', action: 'count', expectedToken: 'tok', expectedClosedSiteIds: ['dA', 'dB'] }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('now counts at Site B')))
  })

  // FAILS IF Keep or Close send a closed-site list (the database raises 22023) or a stale refusal is not followed by one reload.
  it('Keep sends no sites; a refused stale choice shows the sentence and reloads once', async () => {
    resolveHold.mockResolvedValue({ error: 'This changed while you were looking. The list has been refreshed.', refresh: true })
    holds(hold())
    click('Keep at Site A')
    await dialog()
    fireEvent.click(await dialogBtn('Confirm'))
    await waitFor(() => expect(resolveHold).toHaveBeenCalledWith({ holdId: 'h1', action: 'keep', expectedToken: 'tok', expectedClosedSiteIds: null }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This changed while you were looking. The list has been refreshed.'))
  })
})
