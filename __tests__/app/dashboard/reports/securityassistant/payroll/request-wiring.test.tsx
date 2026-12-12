// @vitest-environment jsdom
// PR 4b task 7: the SA payroll page wires ONE RequestStatesProvider around the incomplete-duty callout, the Submit-refusal
// panel and the grid's red day marker. The page decides canRequest from the SAME ownership predicate the server action enforces
// (loadOwnEmployeeIds), never from viewer.ownEmployeeId. The real page, grid, panel, callout and control run here; only the
// data sources and the two server actions are faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { REQUEST_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) }, useRouter: () => router }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const act = vi.hoisted(() => ({ request: vi.fn(), cancel: vi.fn(), submit: vi.fn(), preview: vi.fn() }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/correction-request-actions', () => ({
  requestSoundoffCorrection: act.request, cancelCorrectionRequest: act.cancel, previewMyCorrection: act.preview,
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: vi.fn(), applySoundoffCorrection: vi.fn(), previewWaitingCorrection: vi.fn(), applyWaitingCorrection: vi.fn(),
}))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/actions', () => ({
  ensureSaPayrollDmc: vi.fn(async () => ({ id: 'dmc-1' })), saveCellOverride: vi.fn(async () => ({})),
  submitPayrollForApproval: (...a: unknown[]) => act.submit(...a), setCoverupReview: vi.fn(async () => ({})),
}))

// ── page data sources ───────────────────────────────────────────────────────
type Res = { data?: unknown; error?: unknown; status?: number }
const tables: Record<string, Res> = {}
const chain = (table: string) => {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c
  c.maybeSingle = async () => ({ data: null, error: null })
  c.then = (resolve: (r: Res) => unknown) => resolve(tables[table] ?? { data: [], error: null, status: 200 })
  return c
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: (t: string) => chain(t) })) }))
const admin = vi.hoisted(() => ({ has: true, client: { __admin: true } }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => admin.has, createAdminClient: () => admin.client }))
const loadOwn = vi.fn()
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({ ...(await orig<object>()), loadOwnEmployeeIds: (...a: unknown[]) => loadOwn(...a) }))
const loadMine = vi.fn()
const loadWindow = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ loadMyRequestRows: (...a: unknown[]) => loadMine(...a), loadMyRequestsWindow: (...a: unknown[]) => loadWindow(...a) }))

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: () => false }))
const viewer = vi.hoisted(() => ({ value: { userId: 'u-1', elevated: false, ownEmployeeId: 'sa-1', access: {} } as Record<string, unknown> }))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ resolveSaViewer: vi.fn(async () => viewer.value) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-05-10T04:00:00Z'),
  getRequestTodayPHT: () => '2026-05-10',
}))
// The period's LAST day is today (2026-05-10): the SA's own Submit is only open from the last day (submitOpensOn), and these tests press it.
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<object>()),
  readSaPeriods: vi.fn(async () => ({ ok: true, periods: [{ id: 'p-may1', period_code: '2605-1', start_date: '2026-05-01', end_date: '2026-05-10' }] })),
}))
const windowDmc = vi.fn()
vi.mock('@/lib/sa-payroll/window-dmc', async (orig) => ({ ...(await orig<object>()), loadWindowDmc: (...a: unknown[]) => windowDmc(...a) }))
const buildGrid = vi.fn()
vi.mock('@/lib/sa-payroll/grid-builder', () => ({ buildSAPayrollGrid: (...a: unknown[]) => buildGrid(...a) }))
vi.mock('@/lib/sa-payroll/coverup-reviews', () => ({ getCoverupReviews: vi.fn(async () => new Map()) }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/SummaryStrip', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/PickerBar', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/WithdrawButton', () => ({ default: () => null }))
vi.mock('@/components/sa-payroll/OnDutyNowPill', () => ({ default: () => null }))

import SAPayrollPage from '@/app/dashboard/reports/securityassistant/payroll/page'
import { RequestStatesProvider } from '@/components/reports/sa-payroll/RequestCorrection'
import type { PayrollGrid as GridType } from '@/lib/sa-payroll/grid-builder'

// jsdom has no layout: useFocusTrap reads offsetParent === null as "not visible"
Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })

type Duty = { id: string | null; at: string; kind: 'unpaired_start' | 'orphan_end'; workDate: string }
const D1: Duty = { id: 's1', at: '2026-05-06T00:10:00.000Z', kind: 'unpaired_start', workDate: '2026-05-06' } // 8:10 AM PHT, 6 May
const D2: Duty = { id: 's2', at: '2026-05-06T10:30:00.000Z', kind: 'orphan_end', workDate: '2026-05-06' }
const D3: Duty = { id: 's3', at: '2026-05-08T00:20:00.000Z', kind: 'unpaired_start', workDate: '2026-05-08' } // alone on its day
const NO_ID: Duty = { id: null, at: '2026-05-09T00:20:00.000Z', kind: 'unpaired_start', workDate: '2026-05-09' }

function gridOf(duties: Duty[], onDutyNow: unknown = null): GridType {
  const dates = ['2026-05-06', '2026-05-08', '2026-05-09']
  return {
    startDate: dates[0], endDate: dates[2], dates, hours: ['08:00'],
    cells: Object.fromEntries(dates.map((d) => [d, { '08:00': null }])), shading: {},
    dailyLedger: Object.fromEntries(dates.map((d) => [d, { workedMins: 0, mcdo: 0, operation: 0, admin: 0 }])),
    ledger: {
      duties: [], dayOffs: [], coverUps: [], activities: [], openDuties: duties, onDutyNow,
      totals: {
        workedMins: 0, regularMins: 0, otMins: 0, activeMins: 0, idleMins: 0, bucketMins: { mcdo: 0, operation: 0, admin: 0 },
        dayOffCount: 0, coverupCount: 0, coverupMins: 0, openDutyCount: duties.length, dayOffWorkMins: 0,
      },
    },
  } as unknown as GridType
}

const PENDING_ROW = { id: 'c-1', soundoffId: 's1', kind: 'add_end', status: 'requested', requestedAt: '2026-05-01T17:00:00.000Z', decidedAt: null, decisionNote: null } // 2 May in PHT
const DECLINED_ROW = { id: 'c-2', soundoffId: 's2', kind: 'trash', status: 'rejected', requestedAt: '2026-05-01T01:00:00.000Z', decidedAt: '2026-05-02T17:30:00.000Z', decisionNote: 'Fixed another way.' } // 3 May in PHT

const setViewer = (v: Record<string, unknown>) => { viewer.value = { userId: 'u-1', elevated: false, ownEmployeeId: 'sa-1', access: {}, ...v } }
const ownIds = (...ids: string[]) => loadOwn.mockResolvedValue({ ok: true, ids: new Set(ids) })
const roster = (...ids: string[]) => {
  tables.detachment_supervisors = {
    error: null, status: 200,
    data: ids.map((id) => ({ position: 'Security Assistant', employees: { id, full_name: id === 'sa-1' ? 'Maria Cruz' : 'Other Person', user_id: null, employee_type: 'sa' } })),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  for (const k of Object.keys(tables)) delete tables[k]
  roster('sa-1', 'sa-2')
  admin.has = true
  setViewer({})
  ownIds('sa-1')
  loadMine.mockResolvedValue({ ok: true, rows: [] })
  loadWindow.mockResolvedValue({ ok: true, rows: [] })
  act.preview.mockResolvedValue({ ok: true, cells: [] })   // the SA dialog's effect preview fires after its debounce; a missing export would reject and refresh the page
  windowDmc.mockResolvedValue({ ok: true, dmc: null })
  buildGrid.mockImplementation(async () => gridOf([D1, D2, D3, NO_ID]))
})
afterEach(cleanup)

const renderPage = async (sp: { sa?: string } = {}) => render(await SAPayrollPage({ searchParams: Promise.resolve(sp) }))
const requestBtns = () => screen.queryAllByRole('button', { name: /^Request a correction — (Start|End)/ })
const cancelBtns = () => screen.queryAllByRole('button', { name: /^Cancel request/ })
// a row of the page-level callout (its text is "•Start without an End — May 6, 2026, 8:10 AM"; the panel's rows read "Start with no End within 24h")
const calloutRow = (re: RegExp) => screen.getAllByRole('listitem').find((li) => re.test(li.textContent ?? ''))!
const marker = (date = '2026-05-06') => document.querySelector<HTMLElement>(`th#day-${date}`)!
const markerBtn = (name: string, date = '2026-05-06') => within(marker(date)).queryByRole('button', { name })
const WAITING = /Correction requested 2 May — waiting for review/
const OWN_UNKNOWN = "Couldn't confirm this is your record — reload"
const REQUESTS_UNKNOWN = "Couldn't check your requests — reload"

describe('canRequest comes from the same predicate as the server action', () => {
  it('the SA on their own record: a Request control per duty that has an id (none for the id-less duty), plus the Fix link', async () => {
    await renderPage()
    expect(loadOwn).toHaveBeenCalledWith(admin.client, 'u-1')
    expect(requestBtns()).toHaveLength(3) // D1, D2, D3
    for (const b of requestBtns()) expect(b).toBeEnabled()
    expect(screen.getAllByRole('link', { name: /Fix this sound-off/ })).toHaveLength(3)
    // the id-less duty's row has neither the link nor the control
    expect(calloutRow(/Start without an End — May 9/).querySelector('a, button')).toBeNull()
    expect(calloutRow(/Start without an End — May 6/).querySelector('a, button')).not.toBeNull()
  })
  it('an admin viewing another SA (?sa=): no Request and no Cancel anywhere, not even disabled', async () => {
    setViewer({ elevated: true, ownEmployeeId: null })
    ownIds('sa-9') // the admin is somebody else's record
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW] })
    await renderPage({ sa: 'sa-1' })
    expect(screen.queryAllByRole('button', { name: /Request a correction|Cancel request/ })).toHaveLength(0)
    expect(screen.getByText(WAITING)).toBeTruthy() // the pending line is still shown, read-only
  })
  it('an admin viewing another SA whose request read FAILED: still no control (it is not their record)', async () => {
    setViewer({ elevated: true, ownEmployeeId: null })
    ownIds('sa-9')
    loadMine.mockResolvedValue({ ok: false })
    await renderPage({ sa: 'sa-1' })
    expect(screen.queryAllByRole('button', { name: /Request a correction|Cancel request/ })).toHaveLength(0)
  })
  it('a locked (submitted) DMC: no Request, no Cancel; the pending line stays', async () => {
    windowDmc.mockResolvedValue({ ok: true, dmc: { id: 'dmc-1', review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', reviewer_notes: null } })
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW] })
    await renderPage()
    expect(screen.queryAllByRole('button', { name: /Request a correction|Cancel request/ })).toHaveLength(0)
    expect(screen.getByText(WAITING)).toBeTruthy()
  })
  it('an approved DMC is locked too, and a locked period needs no own-record answer: nothing is shown even if the lookup failed', async () => {
    windowDmc.mockResolvedValue({ ok: true, dmc: { id: 'dmc-1', review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z', reviewer_notes: null } })
    loadOwn.mockResolvedValue({ ok: false })
    await renderPage()
    expect(screen.queryAllByRole('button', { name: /Request a correction|Cancel request/ })).toHaveLength(0)
  })
  it('a person whose login is on TWO employee rows (viewer.ownEmployeeId === null) viewing their own record: allowed', async () => {
    setViewer({ elevated: true, ownEmployeeId: null }) // findEmployeeIdForUser returns null for an ambiguous alias
    ownIds('sa-1', 'sa-9') // loadOwnEmployeeIds sees both rows
    await renderPage({ sa: 'sa-1' })
    expect(requestBtns()).toHaveLength(3)
    for (const b of requestBtns()) expect(b).toBeEnabled()
  })
  it("a linked login resolves through the alias (it is in the own ids), and a different SA's account does not", async () => {
    setViewer({ userId: 'u-linked' })
    await renderPage()
    expect(loadOwn).toHaveBeenCalledWith(admin.client, 'u-linked')
    expect(requestBtns()).toHaveLength(3)
    cleanup()
    setViewer({ elevated: true, ownEmployeeId: null, userId: 'u-other' })
    ownIds('sa-2')
    await renderPage({ sa: 'sa-1' })
    expect(requestBtns()).toHaveLength(0)
  })
  it('the own-record lookup FAILED: every control renders DISABLED with the reload title, never enabled and never silently absent', async () => {
    loadOwn.mockResolvedValue({ ok: false })
    await renderPage()
    expect(requestBtns()).toHaveLength(3)
    for (const b of requestBtns()) {
      expect(b).toBeDisabled()
      expect(b).toHaveAttribute('title', OWN_UNKNOWN)
    }
  })
  it('there is no admin client: the same disabled state, and the lookup is not attempted', async () => {
    admin.has = false
    await renderPage()
    expect(loadOwn).not.toHaveBeenCalled()
    expect(requestBtns()).toHaveLength(3)
    for (const b of requestBtns()) expect(b).toHaveAttribute('title', OWN_UNKNOWN)
  })
  it('the request read FAILED: the buttons are DISABLED with their own title (never "no request")', async () => {
    loadMine.mockResolvedValue({ ok: false })
    await renderPage()
    expect(requestBtns()).toHaveLength(3)
    for (const b of requestBtns()) {
      expect(b).toBeDisabled()
      expect(b).toHaveAttribute('title', REQUESTS_UNKNOWN)
    }
  })
  it('reads the requests for the viewed SA and the open duties with ids only, from the server render (no client fetch)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await renderPage()
    expect(loadMine).toHaveBeenCalledWith(expect.anything(), 'sa-1', ['s1', 's2', 's3'])
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
  it('no open duties: no request read, but the own-record lookup still runs (a fresh Submit refusal can name a duty)', async () => {
    buildGrid.mockImplementation(async () => gridOf([]))
    await renderPage()
    expect(loadMine).not.toHaveBeenCalled()
    expect(loadOwn).toHaveBeenCalledTimes(1)
  })
  it('the own-record lookup THROWING is the same as it failing: the page renders and the controls are disabled (never a 500)', async () => {
    loadOwn.mockRejectedValue(new Error('boom'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderPage()
    expect(requestBtns()).toHaveLength(3)
    for (const b of requestBtns()) expect(b).toHaveAttribute('title', OWN_UNKNOWN)
    err.mockRestore()
  })
  it('the two reads run together: the own-record lookup starts before the request read has answered', async () => {
    let release!: (v: unknown) => void
    loadMine.mockReturnValue(new Promise((r) => { release = r }))
    const page = SAPayrollPage({ searchParams: Promise.resolve({}) })
    await waitFor(() => expect(loadOwn).toHaveBeenCalled())
    release({ ok: true, rows: [] })
    render(await page)
  })
})

describe('what each duty shows', () => {
  it('a waiting request shows "Correction requested 2 May — waiting for review" and a Cancel button; the others still offer Request', async () => {
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW] })
    await renderPage()
    expect(screen.getAllByText(WAITING)).toHaveLength(1)
    expect(cancelBtns()).toHaveLength(1)
    expect(requestBtns()).toHaveLength(2)
  })
  it('a declined request (last 30 days) shows "Declined 3 May: <note>" under the duty and offers Request again', async () => {
    loadMine.mockResolvedValue({ ok: true, rows: [DECLINED_ROW] })
    await renderPage()
    expect(screen.getByText('Declined 3 May: Fixed another way.')).toBeTruthy()
    expect(requestBtns()).toHaveLength(3)
  })
  it('a declined request older than 30 days is not shown', async () => {
    loadMine.mockResolvedValue({ ok: true, rows: [{ ...DECLINED_ROW, decidedAt: '2026-03-01T00:00:00.000Z' }] })
    await renderPage()
    expect(screen.queryByText(/Declined/)).toBeNull()
  })
})

describe('the red day marker', () => {
  it('with canRequest the red dot is a button named "Request a correction — 6 May" that keeps its red dot and the #day anchor', async () => {
    await renderPage()
    const btn = markerBtn('Request a correction — 6 May')!
    expect(btn).toBeTruthy()
    expect(btn.querySelector('.bg-red-500')).not.toBeNull()
    expect(btn).toHaveAttribute('title', 'Incomplete duty on this day — a sound-off is missing its pair')
    expect(marker().id).toBe('day-2026-05-06')
  })
  it('with canRequest=false it stays the plain dot (same title, no button)', async () => {
    setViewer({ elevated: true, ownEmployeeId: null })
    ownIds('sa-9')
    await renderPage({ sa: 'sa-1' })
    expect(within(marker()).queryByRole('button')).toBeNull()
    const dot = marker().querySelector('.bg-red-500')!
    expect(dot).not.toBeNull()
    expect(dot).toHaveAttribute('title', 'Incomplete duty on this day — a sound-off is missing its pair')
    expect(marker().id).toBe('day-2026-05-06')
  })
  it('a locked DMC keeps the plain dot', async () => {
    windowDmc.mockResolvedValue({ ok: true, dmc: { id: 'dmc-1', review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z', reviewer_notes: null } })
    await renderPage()
    expect(within(marker()).queryByRole('button')).toBeNull()
    expect(marker().querySelector('.bg-red-500')).not.toBeNull()
  })
  it("a day with two open duties: the marker opens a chooser listing each; a day with one opens the dialog straight away", async () => {
    await renderPage()
    fireEvent.click(markerBtn('Request a correction — 6 May')!)
    const chooser = screen.getByRole('group', { name: 'Choose which sound-off to ask about' })
    expect(within(chooser).getByText('Start with no End — 6 May 8:10 AM')).toBeTruthy()
    expect(within(chooser).getByText('End with no Start — 6 May 6:30 PM')).toBeTruthy()
    fireEvent.click(within(chooser).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('group', { name: 'Choose which sound-off to ask about' })).toBeNull()
    fireEvent.click(markerBtn('Request a correction — 8 May', '2026-05-08')!)
    expect(await screen.findByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
  })
  it('after a single-duty request is sent, focus goes back to the red marker that opened it (not <body>)', async () => {
    act.request.mockResolvedValue({ ok: true, correctionId: 'c-8', requestedAt: '2026-05-08T01:00:00.000Z' })
    await renderPage()
    const btn = markerBtn('Request a correction — 8 May', '2026-05-08')!
    btn.focus()
    fireEvent.click(btn)
    await screen.findByRole('dialog', { name: 'Request a correction' })
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'forgot to sound off' } })
    fireEvent.click(screen.getByRole('button', { name: /Send request/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(markerBtn('Request a correction — 8 May', '2026-05-08'))
  })
  it('closing the chooser hands focus back to the red marker', async () => {
    await renderPage()
    fireEvent.click(markerBtn('Request a correction — 6 May')!)
    const chooser = screen.getByRole('group', { name: 'Choose which sound-off to ask about' })
    fireEvent.click(within(chooser).getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(markerBtn('Request a correction — 6 May'))
  })
  it('a day whose only open duty has no sound-off id keeps the plain dot (nothing to target)', async () => {
    await renderPage()
    expect(within(marker('2026-05-09')).queryByRole('button')).toBeNull()
    expect(marker('2026-05-09').querySelector('.bg-red-500')).not.toBeNull()
  })
})

describe('one provider: the Submit-refusal panel, the callout and the day marker share the state', () => {
  const refuse = async (extra: Record<string, unknown> = {}) => {
    act.submit.mockResolvedValue({ error: 'x', openDuties: [D1, D2, D3], ...extra })
    await renderPage()
    // generous timeouts: the confirm dialog is a lazy chunk and this file runs beside ~100 others
    const open = await screen.findByRole('button', { name: 'Submit for approval' }, { timeout: 8000 })
    await waitFor(() => expect(open).toBeEnabled(), { timeout: 8000 })
    fireEvent.click(open)
    fireEvent.click(await dialogBtn('Submit'))
    const heading = await screen.findByText(/Submit refused —/, undefined, { timeout: 8000 })
    return heading.closest('[role="alert"]') as HTMLElement
  }
  const typeReason = (v = 'forgot to sound off') => fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: v } })

  it('each refused row shows the control beside "Open sound-off →" / "Show in grid ↓"; the on-duty-now note gets none', async () => {
    const panel = await refuse({ onDutyNow: { id: 's7', at: '2026-05-09T23:00:00.000Z', workDate: '2026-05-10' } })
    expect(within(panel).getAllByRole('button', { name: /^Request a correction — (Start|End)/ })).toHaveLength(3)
    expect(within(panel).getAllByRole('link', { name: /Open sound-off/ })).toHaveLength(3)
    expect(within(panel).getByTestId('submit-refusal-on-duty').querySelector('button')).toBeNull()
  })
  it('a pending request on a refused row shows its line, and the panel STILL says Submit refused with the open-duty count unchanged', async () => {
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW] })
    const panel = await refuse()
    expect(within(panel).getByText(/Submit refused — 3 incomplete duties/)).toBeTruthy()
    expect(within(panel).getByText(WAITING)).toBeTruthy()
    // the page's own ledger still counts all 4 open duties (3 refused by the server + the id-less one): a pending request changes neither number
    expect(screen.getByText(/4 incomplete duties — Submit will be refused/)).toBeTruthy()
    expect(screen.getByText('4 incomplete duties.')).toBeTruthy() // the page callout heading
    // still enabled once the submit transition settles: the server decides and explains
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit for approval' })).toBeEnabled(), { timeout: 8000 })
  })
  it('a request sent from the panel row shows the waiting line in the callout row and in the day-marker chooser too', async () => {
    act.request.mockResolvedValue({ ok: true, correctionId: 'c-9', requestedAt: '2026-05-01T17:00:00.000Z' })
    const panel = await refuse()
    expect(screen.queryByText(WAITING)).toBeNull()
    fireEvent.click(within(panel).getAllByRole('button', { name: /^Request a correction — Start with no End — 6 May/ })[0]!)
    await screen.findByRole('dialog', { name: 'Request a correction' })
    typeReason()
    fireEvent.click(screen.getByRole('button', { name: /Send request/ }))
    await waitFor(() => expect(screen.getAllByText(WAITING).length).toBeGreaterThanOrEqual(2))
    expect(act.request).toHaveBeenCalledWith(expect.objectContaining({ soundoffId: 's1', reason: 'forgot to sound off' }))
    // callout row (outside the panel) and panel row both show it
    expect(within(panel).getByText(WAITING)).toBeTruthy()
    expect(within(calloutRow(/Start without an End — May 6/)).getByText(WAITING)).toBeTruthy()
    // the day marker's chooser lists the same state
    fireEvent.click(markerBtn('Request a correction — 6 May')!)
    const chooser = screen.getByRole('group', { name: 'Choose which sound-off to ask about' })
    expect(within(chooser).getByText(WAITING)).toBeTruthy()
    // the page is never refreshed from a request
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('a REJECTED request keeps the fixed network text and sends nothing to the other places', async () => {
    act.request.mockRejectedValue(new Error('secret internals'))
    const panel = await refuse()
    fireEvent.click(within(panel).getAllByRole('button', { name: /^Request a correction — Start with no End — 6 May/ })[0]!)
    await screen.findByRole('dialog', { name: 'Request a correction' })
    typeReason()
    fireEvent.click(screen.getByRole('button', { name: /Send request/ }))
    // the Submit-refusal panel is already an alert, so findAllByRole resolves at once: wait for the NETWORK text itself
    await waitFor(() => expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes(REQUEST_ERRORS.network))).toBe(true))
    expect(screen.queryByText(WAITING)).toBeNull()
  })
})

describe('what crosses the server -> client boundary is plain data, keyed by the data', () => {
  type Node = { type?: unknown; key?: string | null; props?: Record<string, unknown> }
  const findProvider = (node: unknown): Node | null => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) { for (const n of node) { const r = findProvider(n); if (r) return r } return null }
    const n = node as Node
    if (n.type === RequestStatesProvider) return n
    return n.props ? findProvider(n.props.children) : null
  }
  const providerOf = async () => findProvider(await SAPayrollPage({ searchParams: Promise.resolve({}) }))!

  it('no open duty at render: the SA still gets canRequest + ownKnown, so a duty named by a later Submit refusal is requestable', async () => {
    buildGrid.mockImplementation(async () => gridOf([]))
    const { children: _children, ...props } = (await providerOf()).props!
    expect(props).toMatchObject({ canRequest: true, ownKnown: true, initial: {} })
  })
  it('the provider props are JSON-safe (no functions, Maps or Sets) and carry the flags the page computed', async () => {
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW, DECLINED_ROW] })
    const p = await providerOf()
    const { children: _children, ...props } = p.props!
    expect(JSON.parse(JSON.stringify(props))).toEqual(props)
    expect(props).toMatchObject({ requestsKnown: true, canRequest: true, ownKnown: true, saName: 'Maria Cruz', nowMs: Date.parse('2026-05-10T04:00:00Z') })
    expect(props.initial).toEqual({
      s1: { state: 'pending', correctionId: 'c-1', requestedAt: PENDING_ROW.requestedAt, kind: 'add_end' },
      s2: { state: 'declined', decidedAt: DECLINED_ROW.decidedAt, note: 'Fixed another way.' },
    })
  })
  it('the provider is keyed on the SA and the period ONLY: new request data must not remount the whole grid (the provider adopts it)', async () => {
    const none = await providerOf()
    loadMine.mockResolvedValue({ ok: true, rows: [PENDING_ROW] })
    const withPending = await providerOf()
    loadMine.mockResolvedValue({ ok: true, rows: [{ ...PENDING_ROW, id: 'c-77' }] })
    const otherRequest = await providerOf()
    expect(none.key).toBe('sa-1:p-may1')
    expect(withPending.key).toBe(none.key)
    expect(otherRequest.key).toBe(none.key)
    // the data still reaches the provider, which adopts it
    expect(withPending.props!.initial).toMatchObject({ s1: { state: 'pending', correctionId: 'c-1' } })
    expect(otherRequest.props!.initial).toMatchObject({ s1: { state: 'pending', correctionId: 'c-77' } })
  })
  it('another SA is a new page: a different key', async () => {
    const mine = (await providerOf()).key
    setViewer({ elevated: true, ownEmployeeId: null })
    const other = findProvider(await SAPayrollPage({ searchParams: Promise.resolve({ sa: 'sa-2' }) }))!.key
    expect(other).toBe('sa-2:p-may1')
    expect(other).not.toBe(mine)
  })
})

describe('My requests (last 60 days) under the grid', () => {
  const WINDOW_ROW = { id: 'w-1', soundoffId: 's1', kind: 'add_end', status: 'applied', requestedAt: '2026-05-01T01:00:00.000Z', proposedAt: '2026-05-06T10:00:00.000Z', reviewerProposedAt: null, decidedAt: '2026-05-02T00:00:00.000Z', decisionNote: 'Window note.', targetAt: '2026-05-06T00:10:00.000Z' }
  it('reads the window with the SA session client, the target SA and the request-time PHT date; the SA sees "My requests"', async () => {
    loadWindow.mockResolvedValue({ ok: true, rows: [WINDOW_ROW] })
    await renderPage()
    expect(loadWindow).toHaveBeenCalledTimes(1)
    const [client, saId, today] = loadWindow.mock.calls[0]
    expect(client).toHaveProperty('from')   // the page's session client, never the admin one
    expect(client).not.toBe(admin.client)
    expect([saId, today]).toEqual(['sa-1', '2026-05-10'])
    expect(screen.getByRole('heading', { name: 'My requests (last 60 days)' })).toBeTruthy()
    expect(screen.getByText('Window note.')).toBeTruthy()
  })
  it('a reviewer looking at another SA sees "Correction requests (last 60 days)"', async () => {
    setViewer({ elevated: true, ownEmployeeId: null })
    ownIds('sa-9')
    await renderPage({ sa: 'sa-1' })
    expect(screen.getByRole('heading', { name: 'Correction requests (last 60 days)' })).toBeTruthy()
    expect(screen.queryByText('My requests (last 60 days)')).toBeNull()
  })
  it('a failed window read shows the reload hint and the rest of the page still renders', async () => {
    loadWindow.mockResolvedValue({ ok: false })
    await renderPage()
    expect(screen.getByText("Couldn't load your requests — reload to retry.")).toBeTruthy()
    expect(screen.queryByText('No requests in the last 60 days.')).toBeNull()
    expect(requestBtns()).toHaveLength(3)   // the grid and callout are untouched
  })
})
