// @vitest-environment jsdom
// The SA payroll page and its stats page: a FAILED read must never look like "nothing there".
//   periods unreadable      -> red alert, NOT the "No payroll periods configured" empty state
//   owed-banner inputs fail -> amber "couldn't check" note instead of the banner, grid stays; never "nothing owed"
//   successful reads        -> unchanged (owed banner / grid / stats view)
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('next/navigation', () => ({ redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) } }))

// One fake client: a chainable thenable per table whose result the test sets.
type Res = { data?: unknown; error?: unknown; status?: number }
const tables: Record<string, Res> = {}
let lookup: (table: string) => Res | Promise<Res> = () => ({ data: null, error: null })
const chain = (table: string) => {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c
  // resolveRequestedPeriod's single-row lookup of a ?period= id that is not in the deduped list
  c.maybeSingle = async () => lookup(table)
  c.then = (resolve: (r: Res) => unknown) => resolve(tables[table] ?? { data: [], error: null, status: 200 })
  return c
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: (t: string) => chain(t) })) }))

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: () => false }))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({
  resolveSaViewer: vi.fn(async () => ({ elevated: false, ownEmployeeId: 'sa-1', access: {} })),
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-12T04:00:00Z'),
  getRequestTodayPHT: () => '2026-10-12',
}))

const readSaPeriods = vi.fn()
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: (...a: unknown[]) => readSaPeriods(...a) }))
// the My requests list has its own tests (request-wiring); here its read must not add a role=status note to these owed-banner assertions
vi.mock('@/lib/sa-payroll/corrections/pending', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/corrections/pending')>()), loadMyRequestsWindow: async () => ({ ok: true, rows: [] }) }))
const readFirstSoundoffDates = vi.fn()
vi.mock('@/lib/sa-payroll/roster', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/roster')>()), readFirstSoundoffDates: (...a: unknown[]) => readFirstSoundoffDates(...a) }))
vi.mock('@/lib/sa-payroll/window-dmc', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/window-dmc')>()),
  loadWindowDmc: vi.fn(async () => ({ ok: true, dmc: null })),
  loadWindowDmcsBySa: vi.fn(async () => ({ ok: true, bySa: new Map() })),
}))
vi.mock('@/lib/sa-payroll/grid-builder', () => ({
  buildSAPayrollGrid: vi.fn(async () => ({ ledger: { coverUps: [], totals: { openDutyCount: 0 }, openDuties: [], onDutyNow: null } })),
}))
vi.mock('@/lib/sa-payroll/coverup-reviews', () => ({ getCoverupReviews: vi.fn(async () => new Map()), summarizeCoverupPay: vi.fn(() => ({})) }))
const loadLedgers = vi.fn()
const rollupZero = { workedMins: 0, regularMins: 0, otMins: 0, activeMins: 0, idleMins: 0, idlePct: 0, bucketMins: { mcdo: 0, operation: 0, admin: 0 }, dutyCount: 0, dayOffCount: 0, dayOffWorkMins: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 0 }
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({ loadSaPayrollLedgersForPeriodChecked: (...a: unknown[]) => loadLedgers(...a) }))
vi.mock('@/lib/sa-payroll/stats', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/stats')>()),
  ledgerToKpis: (l: { worked?: number }) => ({ ...rollupZero, workedMins: l.worked ?? 0 }), activityCounts: () => ({}), buildIdleHourHistogram: () => [], summaryToTrendPoint: (id: string, code: string) => ({ periodId: id, periodCode: code }),
  maxConsecutiveDutyDays: () => 0,
}))
vi.mock('@/lib/sa-payroll/settings', () => ({ getSaPayrollLedgerSettings: vi.fn(async () => ({})), getIdleAnomalyPct: vi.fn(async () => 20) }))
// Client components are stubs: this test is about what the server page decides, not how the grid renders.
vi.mock('@/app/dashboard/reports/securityassistant/payroll/PayrollGrid', () => ({ default: () => <div data-testid="grid" /> }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/SummaryStrip', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/PickerBar', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/WithdrawButton', () => ({ default: () => null }))
vi.mock('@/components/sa-payroll/OnDutyNowPill', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/stats/StatsView', () => ({
  default: (p: { periods: Array<Record<string, unknown>>; rows: unknown; trends: unknown }) => (
    <div data-testid="stats-view" data-rows={JSON.stringify(p.rows)} data-trends={JSON.stringify(p.trends)}>{JSON.stringify(p.periods)}</div>
  ),
}))

import SAPayrollPage from '@/app/dashboard/reports/securityassistant/payroll/page'
import StatsPage from '@/app/dashboard/reports/securityassistant/payroll/stats/page'

const CURRENT = { id: 'p-oct1', period_code: '2610-1', start_date: '2026-10-01', end_date: '2026-10-15' }
const ELAPSED = { id: 'p-sep2', period_code: '2609-2', start_date: '2026-09-16', end_date: '2026-09-30' }
const UNAVAILABLE_NOTE = "Couldn't check your past periods — reload to see what's owed."
const PERIODS_FAILED = "Couldn't load payroll periods — reload the page."

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  lookup = () => ({ data: null, error: null })
  tables.detachment_supervisors = {
    error: null, status: 200,
    data: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana Cruz', user_id: 'u-1', employee_type: 'sa' } }],
  }
  tables.v_sa_payroll_dmc_rows = { data: [], error: null, status: 200 }
  tables.payroll_periods = { data: [{ id: 'p-sep2', dmc_submission_date: '2026-10-05' }], error: null, status: 200 }
  readSaPeriods.mockResolvedValue({ ok: true, periods: [CURRENT, ELAPSED] })
  readFirstSoundoffDates.mockResolvedValue({ ok: true, dates: { 'sa-1': '2026-01-01' } })
  loadLedgers.mockImplementation(async (_c: unknown, a: { saIds: string[] }) => ledgerResult(a.saIds))
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

// What the checked ledger loader returns: one ledger per SA (600 worked mins), plus the SAs whose read was incomplete.
const ledgerResult = (saIds: string[], over: { incompleteSaIds?: string[]; settingsFallback?: boolean } = {}) => ({
  ledgers: new Map(saIds.map((id) => [id, { duties: [], coverUps: [], worked: 600 }])),
  incompleteSaIds: over.incompleteSaIds ?? [], settingsFallback: over.settingsFallback ?? false,
})

const renderPayroll = async () => render(await SAPayrollPage({ searchParams: Promise.resolve({}) }))
const renderStats = async () => render(await StatsPage({ searchParams: Promise.resolve({}) }))

describe('SA payroll page - periods read', () => {
  it('unreadable periods: red alert shell, NOT the "none configured" empty state, no grid', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    await renderPayroll()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe(PERIODS_FAILED)
    expect(alert.className).toContain('bg-red-50')
    expect(screen.getByRole('heading', { name: 'SA Payroll' })).toBeTruthy()
    expect(screen.queryByText(/No payroll periods configured/)).toBeNull()
    expect(screen.queryByTestId('grid')).toBeNull()
  })

  it('a successful read with zero periods keeps the "none configured" empty state', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    await renderPayroll()
    expect(screen.getByText(/No payroll periods configured/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('SA payroll page - owed-banner inputs', () => {
  it('success: the owed banner lists the elapsed period with no DMC; no "couldn\'t check" note', async () => {
    await renderPayroll()
    expect(screen.getByText(/1 past period has no\s+submitted DMC/)).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByTestId('grid')).toBeTruthy()
  })

  it.each([
    ['first sound-off read fails', () => readFirstSoundoffDates.mockResolvedValue({ ok: false })],
    ['DMC evidence read errors', () => { tables.v_sa_payroll_dmc_rows = { data: null, error: { message: 'boom' }, status: 500 } }],
    ['DMC evidence read never reached the server (status 0)', () => { tables.v_sa_payroll_dmc_rows = { data: null, error: null, status: 0 } }],
    ['deadline read errors', () => { tables.payroll_periods = { data: null, error: { message: 'boom' }, status: 500 } }],
    ['deadline read never reached the server (status 0)', () => { tables.payroll_periods = { data: null, error: null, status: 0 } }],
  ])('%s: amber note in place of the banner, grid still usable, never claims nothing owed', async (_n, fail) => {
    fail()
    await renderPayroll()
    const note = screen.getByRole('status')
    expect(note.textContent).toBe(UNAVAILABLE_NOTE)
    expect(note.className).toContain('bg-amber-50')
    expect(screen.queryByText(/no\s+submitted DMC/)).toBeNull()
    expect(screen.queryByText(/nothing owed|all caught up/i)).toBeNull()
    expect(screen.getByTestId('grid')).toBeTruthy()
  })
})

describe('SA payroll stats page - periods read', () => {
  it('unreadable periods: the same red alert, NOT the "none configured" empty state', async () => {
    readSaPeriods.mockResolvedValue({ ok: false })
    await renderStats()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe(PERIODS_FAILED)
    expect(alert.querySelector('strong')?.textContent).toBe("Couldn't load payroll periods")  // same form as the SA payroll page
    expect(screen.queryByText(/No payroll periods configured/)).toBeNull()
    expect(screen.queryByTestId('stats-view')).toBeNull()
  })

  it('success: hands the view plain, newest-first periods straight from readSaPeriods (no batch_number)', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [{ ...CURRENT, batch_number: 2 }, { ...ELAPSED, batch_number: 2 }] })
    await renderStats()
    expect(readSaPeriods).toHaveBeenCalledTimes(1)
    expect(JSON.parse(screen.getByTestId('stats-view').textContent!)).toEqual([CURRENT, ELAPSED])
  })

  it('a successful read with zero periods keeps the "none configured" empty state', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    await renderStats()
    expect(screen.getByText(/No payroll periods configured/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('SA payroll stats page - ledger reads (a failed read is unavailable, never zero hours)', () => {
  const HOURS_NOTE = 'Couldn\'t load hours for 1 of 2 SAs — shown as "—" and left out of the totals. Reload the page.'
  const SETTINGS_NOTE = "Using default settings — couldn't load payroll settings"
  const asAdmin = async () => {
    const { resolveSaViewer } = await import('@/lib/sa-payroll/admin-page-gate')
    ;(resolveSaViewer as ReturnType<typeof vi.fn>).mockResolvedValue({ elevated: true, ownEmployeeId: null, access: {} })
    tables.detachment_supervisors = {
      error: null, status: 200,
      data: ['sa-1', 'sa-2'].map((id, i) => ({ position: 'Security Assistant', employees: { id, full_name: `SA ${i + 1}`, user_id: null, employee_type: 'sa' } })),
    }
  }
  type Row = { saId: string; hoursUnavailable: boolean; kpis: { workedMins: number } }
  type Trend = { saId: string; points: Array<{ periodId: string; unavailable: boolean }> }
  const view = () => screen.getByTestId('stats-view')
  const rowsOf = () => JSON.parse(view().dataset.rows!) as Row[]
  const trendsOf = () => JSON.parse(view().dataset.trends!) as Trend[]
  afterEach(async () => {
    const { resolveSaViewer } = await import('@/lib/sa-payroll/admin-page-gate')
    ;(resolveSaViewer as ReturnType<typeof vi.fn>).mockResolvedValue({ elevated: false, ownEmployeeId: 'sa-1', access: {} })
  })

  it('every read complete: nothing flagged, no hours note, no settings note', async () => {
    await asAdmin()
    await renderStats()
    expect(rowsOf().map((r) => [r.saId, r.hoursUnavailable, r.kpis.workedMins])).toEqual([['sa-1', false, 600], ['sa-2', false, 600]])
    expect(trendsOf().flatMap((t) => t.points.map((p) => p.unavailable))).toEqual([false, false, false, false])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('an SA with an incomplete read in the selected period is flagged unavailable (placeholder zero), the other is untouched, and a red note says so', async () => {
    await asAdmin()
    loadLedgers.mockImplementation(async (_c: unknown, a: { saIds: string[]; periodStart: string }) =>
      ledgerResult(a.saIds, { incompleteSaIds: a.periodStart === CURRENT.start_date ? ['sa-2'] : [] }))
    await renderStats()
    expect(rowsOf().map((r) => [r.saId, r.hoursUnavailable, r.kpis.workedMins])).toEqual([['sa-1', false, 600], ['sa-2', true, 0]])
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe(HOURS_NOTE)
    expect(alert.className).toContain('bg-red-50')
    // the trend point for the SAME period is unavailable too; the other SA's is not
    expect(trendsOf().map((t) => [t.saId, t.points.map((p) => p.unavailable)])).toEqual([['sa-1', [false, false]], ['sa-2', [false, true]]])
  })

  it('an incomplete read in an OLDER trend period only: the row stays readable, just that trend point is unavailable, no red note', async () => {
    await asAdmin()
    loadLedgers.mockImplementation(async (_c: unknown, a: { saIds: string[]; periodStart: string }) =>
      ledgerResult(a.saIds, { incompleteSaIds: a.periodStart === ELAPSED.start_date ? ['sa-1'] : [] }))
    await renderStats()
    expect(rowsOf().map((r) => r.hoursUnavailable)).toEqual([false, false])
    expect(trendsOf()[0].points.map((p) => [p.periodId, p.unavailable])).toEqual([['p-sep2', true], ['p-oct1', false]])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('the idle-threshold read fails: the page still renders, highlight off (0), and the amber settings note says so', async () => {
    await asAdmin()
    const { getIdleAnomalyPct } = await import('@/lib/sa-payroll/settings')
    ;(getIdleAnomalyPct as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('lost'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderStats()
    expect(screen.getByRole('status').textContent).toBe(SETTINGS_NOTE)
    expect(rowsOf().map((r) => r.hoursUnavailable)).toEqual([false, false])
    vi.mocked(console.error).mockRestore()
  })

  it('settings fell back to defaults: amber status note (figures use default thresholds); rows still shown', async () => {
    await asAdmin()
    loadLedgers.mockImplementation(async (_c: unknown, a: { saIds: string[] }) => ledgerResult(a.saIds, { settingsFallback: true }))
    await renderStats()
    const note = screen.getByRole('status')
    expect(note.textContent).toBe(SETTINGS_NOTE)
    expect(note.className).toContain('bg-amber-50')
    expect(rowsOf().map((r) => r.hoursUnavailable)).toEqual([false, false])
  })
})

describe('SA payroll + stats pages - SA roster read (detachment_supervisors)', () => {
  const ROSTER_FAILED = "Couldn't load your SA assignments — reload the page."
  const failures: Array<[string, Res]> = [
    ['errors', { data: null, error: { message: 'boom' }, status: 500 }],
    ['never reached the server (status 0)', { data: null, error: null, status: 0 }],
  ]

  describe.each([
    ['SA payroll page', 'SA Payroll', renderPayroll],
    ['stats page', 'SA Payroll Stats', renderStats],
  ])('%s', (_page, heading, renderPage) => {
    it.each(failures)('roster read %s: red alert, never "No Security Assistant record found", no periods read', async (_n, res) => {
      tables.detachment_supervisors = res
      await renderPage()
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toBe(ROSTER_FAILED)
      expect(alert.className).toContain('bg-red-50')
      expect(alert.querySelector('strong')?.textContent).toBe("Couldn't load your SA assignments")
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
      expect(screen.queryByText(/No Security Assistant record found/)).toBeNull()
      expect(screen.queryByTestId('grid')).toBeNull()
      expect(screen.queryByTestId('stats-view')).toBeNull()
      expect(readSaPeriods).not.toHaveBeenCalled()
    })

    it('a successful read that finds the SA is unchanged (no roster alert)', async () => {
      await renderPage()
      expect(screen.queryByText(ROSTER_FAILED)).toBeNull()
    })

    it('a successful EMPTY roster still says no record found (a real "none")', async () => {
      tables.detachment_supervisors = { data: [], error: null, status: 200 }
      await renderPage()
      expect(screen.getByText(/No Security Assistant record found/)).toBeTruthy()
      expect(screen.queryByText(ROSTER_FAILED)).toBeNull()
    })
  })
})

// A link carrying the OTHER batch's twin id (old bookmarks, reminder emails): the deduped list holds one id per window.
describe('SA payroll + stats pages - ?period= carrying a twin id', () => {
  const TWIN_ID = '11111111-1111-4111-8111-111111111111'  // batch-1 twin of the ELAPSED window (not in the list)
  const UNKNOWN_ID = '22222222-2222-4222-8222-222222222222'
  const renderWith = async (page: typeof renderPayroll, period: string) =>
    render(await (page === renderPayroll ? SAPayrollPage : StatsPage)({ searchParams: Promise.resolve({ period }) }))

  describe('SA payroll page', () => {
    it('a batch-1 twin id resolves to its window (the batch-2 row), not the current period', async () => {
      lookup = () => ({ data: { id: TWIN_ID, start_date: ELAPSED.start_date, end_date: ELAPSED.end_date }, error: null })
      await renderWith(renderPayroll, TWIN_ID)
      const { buildSAPayrollGrid } = await import('@/lib/sa-payroll/grid-builder')
      expect((buildSAPayrollGrid as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toMatchObject({ startDate: ELAPSED.start_date, endDate: ELAPSED.end_date })
    })
    it('an unknown UUID falls back to the current period', async () => {
      await renderWith(renderPayroll, UNKNOWN_ID)
      const { buildSAPayrollGrid } = await import('@/lib/sa-payroll/grid-builder')
      expect((buildSAPayrollGrid as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toMatchObject({ startDate: CURRENT.start_date })
    })
    it('a failed lookup shows the periods-unavailable state, never the current period', async () => {
      lookup = () => ({ data: null, error: { message: 'boom' } })
      await renderWith(renderPayroll, UNKNOWN_ID)
      expect(screen.getByRole('alert').textContent).toBe(PERIODS_FAILED)
      expect(screen.queryByTestId('grid')).toBeNull()
    })
  })

  describe('stats page', () => {
    const selectedId = () => JSON.parse(screen.getByTestId('stats-view').dataset.trends!)[0]?.points
    it('a batch-1 twin id resolves to its window (the batch-2 row), not the current period', async () => {
      lookup = () => ({ data: { id: TWIN_ID, start_date: ELAPSED.start_date, end_date: ELAPSED.end_date }, error: null })
      await renderWith(renderStats, TWIN_ID)
      const starts = loadLedgers.mock.calls.map((c) => (c[1] as { periodStart: string }).periodStart)
      expect(starts[0]).toBe(ELAPSED.start_date)
      expect(selectedId()).toBeTruthy()
    })
    it('an unknown UUID falls back to the current period', async () => {
      await renderWith(renderStats, UNKNOWN_ID)
      expect((loadLedgers.mock.calls[0][1] as { periodStart: string }).periodStart).toBe(CURRENT.start_date)
    })
    it('a failed lookup shows the periods-unavailable state, never the current period', async () => {
      lookup = () => ({ data: null, error: { message: 'boom' } })
      await renderWith(renderStats, UNKNOWN_ID)
      expect(screen.getByRole('alert').textContent).toBe(PERIODS_FAILED)
      expect(screen.queryByTestId('stats-view')).toBeNull()
      expect(loadLedgers).not.toHaveBeenCalled()
    })
  })
})

// The status banner's "Submitted early" tag (period 2026-10-01 → 2026-10-15, the CURRENT period; today is 2026-10-12 PHT).
describe('SA payroll page - Submitted early tag', () => {
  const dmc = (over: Record<string, unknown>) => ({
    ok: true, dmc: { id: 'dmc-1', payroll_period_id: 'p-oct1', review_status: 'pending', submitted_at: '2026-10-10T04:00:00Z', reviewer_notes: null, reviewed_at: null, created_at: '2026-10-01T00:00:00Z', ...over },
  })
  const withDmc = async (res: unknown) => {
    const { loadWindowDmc } = await import('@/lib/sa-payroll/window-dmc')
    ;(loadWindowDmc as ReturnType<typeof vi.fn>).mockResolvedValueOnce(res)
  }
  const TAG = 'Submitted early'
  const WITHDRAW_HINT = /later sound-offs in this period are blocked until you withdraw it/
  const PENDING_HINT = /later sound-offs in this period are blocked while it is pending/

  it('early + pending, own record: tag and the withdraw hint', async () => {
    await withDmc(dmc({}))
    await renderPayroll()
    expect(screen.getByText(TAG)).toBeTruthy()
    expect(screen.getByText(WITHDRAW_HINT)).toBeTruthy()
  })

  it('early + pending, an admin on someone else\'s record: tag, but no withdraw hint', async () => {
    const { resolveSaViewer } = await import('@/lib/sa-payroll/admin-page-gate')
    ;(resolveSaViewer as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ elevated: true, ownEmployeeId: null, access: {} })
    await withDmc(dmc({}))
    render(await SAPayrollPage({ searchParams: Promise.resolve({ sa: 'sa-1' }) }))
    expect(screen.getByText(TAG)).toBeTruthy()
    expect(screen.queryByText(/withdraw/i)).toBeNull()
    expect(screen.getByText(PENDING_HINT)).toBeTruthy()
  })

  it('early + approved: tag, no withdraw hint', async () => {
    await withDmc(dmc({ review_status: 'approved', reviewed_at: '2026-10-11T04:00:00Z' }))
    await renderPayroll()
    expect(screen.getByText(TAG)).toBeTruthy()
    expect(screen.queryByText(/withdraw/i)).toBeNull()
  })

  it.each([
    ['submitted on the period\'s last PHT day', dmc({ submitted_at: '2026-10-15T04:00:00Z' })],
    ['submitted after the period', dmc({ submitted_at: '2026-10-16T04:00:00Z' })],
    ['a draft (no submit)', dmc({ submitted_at: null })],
    ['denied (the SA is redoing it)', dmc({ review_status: 'denied', reviewed_at: '2026-10-11T04:00:00Z' })],
    ['an unreadable DMC', { ok: false }],
  ])('no tag: %s', async (_label, res) => {
    await withDmc(res)
    await renderPayroll()
    expect(screen.queryByText(TAG)).toBeNull()
    expect(screen.queryByText(/before the period's last day/)).toBeNull()
  })
})
