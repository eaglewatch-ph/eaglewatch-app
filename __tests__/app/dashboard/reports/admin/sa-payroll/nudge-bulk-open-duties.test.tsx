// @vitest-environment jsdom
// "Remind SAs with open duties" (bulk, on the Open duties tab) and the per-row "Remind this SA" gating. A reminder chases the 12
// most recent FINISHED periods only, so the UI offers it only where it reaches and says why not for the rest.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'
import { NUDGE_TEXT, NUDGE_RATE_LIMIT_TEXT } from '@/lib/sa-payroll/nudge-outcome'
import { memorySupabase } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll/open-duties',
  useSearchParams: () => new URLSearchParams(),
}))
const h = vi.hoisted(() => ({ nudge: vi.fn(), crumb: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: h.success, error: h.error } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.crumb }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({ nudgeSaAllOwed: (...a: unknown[]) => h.nudge(...a) }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportOpenDutyRows: vi.fn() }))
// for the end-to-end block at the bottom (real page + real view + real scan against the in-memory double)
let db: unknown
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db) }))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: vi.fn(async () => ({ userId: 'admin-1' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: () => true }))
vi.mock('@/lib/admin-rbac/require', () => ({ canSeeSectionLink: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-08-20T04:00:00Z'), getRequestTodayPHT: () => '2026-08-20' }))

import Page from '@/app/dashboard/reports/admin/sa-payroll/open-duties/page'
import OpenDutiesClient from '@/app/dashboard/reports/admin/sa-payroll/open-duties/OpenDutiesClient'
import { REMIND_GAP_TEXT } from '@/app/dashboard/reports/admin/sa-payroll/open-duties/OpenDutyRowActions'

const PER = { periodId: 'per-5', periodCode: 'c5', periodStart: '2026-05-16', periodEnd: '2026-05-31', status: 'draft', dmcId: null }
const row = (id: string, saId: string, saName: string, over: Record<string, unknown> = {}) => ({
  soundoffId: id, saId, saName, kind: 'unpaired_start', at: '2026-08-18T02:00:00Z', workDate: '2026-08-18', periods: [PER],
  partnerAt: null, reminderCovered: true, reminderGap: null, ...over,
})
// Ana + Ben are covered; Cy's only duty is in the CURRENT period; Di's only duty is older than the 12 finished periods reminders cover.
const ROWS = [
  row('so-ana', 'sa-1', 'Ana Cruz'),
  row('so-ben', 'sa-2', 'Ben Rodel'),
  row('so-cy', 'sa-3', 'Cy Dela Paz', { reminderCovered: false, reminderGap: 'current_period' }),
  row('so-di', 'sa-4', 'Di Santos', { reminderCovered: false, reminderGap: 'older_than_reach' }),
]
const props = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  rows: ROWS, saOptions: [], periodsForFilter: [], filter: { saId: null, periodId: null, kind: null, window: 12 }, notice: null,
  scanUnavailable: false, onDutyNow: [], nowMs: Date.parse('2026-08-20T04:00:00Z'), canNudge: true, canOpenSaPages: true,
  remindableSaIds: ['sa-1', 'sa-2'], controlsVisible: {}, pendingBySoundoff: {}, pendingUnknown: false, exportParams: {}, exportFilename: 'x.csv', ...over,
})
const show = (over: Record<string, unknown> = {}) => render(<OpenDutiesClient {...(props(over) as unknown as React.ComponentProps<typeof OpenDutiesClient>)} />)
const bulkBtn = () => screen.getByRole('button', { name: /Remind SAs with open duties/ })
const open = async () => { fireEvent.click(bulkBtn()); await dialog() }
type Res = { ok: true; message: string } | { ok: false; error: string }
const sent: Res = { ok: true, message: 'sent' }
const fail = (error: string): Res => ({ ok: false, error })

beforeEach(() => { h.nudge.mockReset(); h.nudge.mockResolvedValue(sent) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('bulk "Remind SAs with open duties"', () => {
  it('is hidden for a viewer who cannot nudge (and so is the row item)', async () => {
    show({ canNudge: false })
    expect(screen.queryByRole('button', { name: /Remind SAs with open duties/ })).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: /Ana Cruz — .* actions/ }))
    expect(screen.queryByRole('menuitem', { name: /Remind/ })).toBeNull()
    expect(screen.queryByText(/Can't remind/)).toBeNull()
  })

  it('counts only the remindable SAs on screen: "(2)"', () => {
    show()
    expect(bulkBtn().textContent).toBe('Remind SAs with open duties (2)')
  })

  it('the dialog lists only the remindable SAs and says how many more cannot be reached', async () => {
    show()
    await open()
    const d = await dialog()
    expect(d.textContent).toContain('Ana Cruz')
    expect(d.textContent).toContain('Ben Rodel')
    expect(d.textContent).not.toContain('Cy Dela Paz')
    expect(d.textContent).not.toContain('Di Santos')
    expect(d.textContent).toContain("2 more SAs have open duties a reminder can't reach (current period, or older than 12 periods) — they are not included.")
    expect(h.nudge).not.toHaveBeenCalled()            // nothing is sent until the user confirms
  })

  it('no "can\'t reach" sentence when every SA on screen is remindable; 1 reads singular', async () => {
    show({ rows: [ROWS[0], ROWS[1]] })
    await open()
    expect((await dialog()).textContent).not.toContain("can't reach")
    cleanup()
    show({ rows: [ROWS[0], ROWS[2]], remindableSaIds: ['sa-1'] })
    await open()
    expect((await dialog()).textContent).toContain("1 more SA has open duties a reminder can't reach")
  })

  it('with nobody reachable the button is disabled and says why', () => {
    show({ rows: [ROWS[2], ROWS[3]], remindableSaIds: [] })
    expect(bulkBtn()).toBeDisabled()
    expect(bulkBtn().getAttribute('title')).toMatch(/No SA on screen has an open duty a reminder can reach/)
  })

  it('calls nudgeSaAllOwed once per remindable SA, strictly one at a time, with progress, then one summary toast', async () => {
    let inFlight = 0, maxInFlight = 0
    const gates = [deferred<Res>(), deferred<Res>()]
    let n = 0
    h.nudge.mockImplementation(async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
      try { return await gates[n++].promise } finally { inFlight-- }
    })
    show()
    await open()
    fireEvent.click(await dialogBtn('Send 2 reminders'))
    await waitFor(() => expect(h.nudge).toHaveBeenCalledTimes(1))
    expect(h.nudge).toHaveBeenLastCalledWith('sa-1')
    expect((await dialogBtn('Reminding 1 of 2…'))).toBeTruthy()
    await act(async () => { gates[0].resolve(sent) })
    await waitFor(() => expect(h.nudge).toHaveBeenCalledTimes(2))
    expect(h.nudge).toHaveBeenLastCalledWith('sa-2')
    expect((await dialogBtn('Reminding 2 of 2…'))).toBeTruthy()
    await act(async () => { gates[1].resolve(fail(NUDGE_TEXT.alreadyToday)) })
    await waitFor(() => expect(h.success).toHaveBeenCalledWith('1 reminded, 1 already reminded today'))
    expect(maxInFlight).toBe(1)
    expect(h.error).not.toHaveBeenCalled()
  })

  it('the summary names every kind of outcome: reminded / already today / no app account', async () => {
    show({ rows: [ROWS[0], ROWS[1], row('so-e', 'sa-5', 'Eli'), row('so-f', 'sa-6', 'Fe')], remindableSaIds: ['sa-1', 'sa-2', 'sa-5', 'sa-6'] })
    h.nudge
      .mockResolvedValueOnce(sent).mockResolvedValueOnce(sent)
      .mockResolvedValueOnce(fail(NUDGE_TEXT.alreadyToday)).mockResolvedValueOnce(fail(NUDGE_TEXT.noAccount))
    await open()
    fireEvent.click(await dialogBtn('Send 4 reminders'))
    await waitFor(() => expect(h.success).toHaveBeenCalledWith('2 reminded, 1 already reminded today, 1 has no app account'))
  })

  it('a REJECTED call counts as failed and the loop continues; the raw error text is never shown (Rule S)', async () => {
    h.nudge.mockRejectedValueOnce(new Error('SECRET-stack-text')).mockResolvedValueOnce(sent)
    show()
    await open()
    fireEvent.click(await dialogBtn('Send 2 reminders'))
    await waitFor(() => expect(h.error).toHaveBeenCalledTimes(1))
    expect(h.nudge).toHaveBeenCalledTimes(2)
    expect(h.error.mock.calls[0][0]).toBe('1 reminded, 1 failed')
    expect(JSON.stringify([h.error.mock.calls, h.success.mock.calls])).not.toContain('SECRET')
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:bulk-remind')
  })

  it('hitting the hourly rate limit stops the loop (the rest are not attempted) and says so', async () => {
    show({ rows: [ROWS[0], ROWS[1], row('so-e', 'sa-5', 'Eli')], remindableSaIds: ['sa-1', 'sa-2', 'sa-5'] })
    h.nudge.mockResolvedValueOnce(sent).mockResolvedValueOnce(fail(NUDGE_RATE_LIMIT_TEXT))
    await open()
    fireEvent.click(await dialogBtn('Send 3 reminders'))
    await waitFor(() => expect(h.error).toHaveBeenCalledTimes(1))
    expect(h.nudge).toHaveBeenCalledTimes(2)           // sa-5 was never tried
    expect(h.error.mock.calls[0][0]).toBe('1 reminded. Stopped early — the hourly reminder limit was reached; 2 not reminded')
  })

  it('a double click on Send does not start two loops', async () => {
    const gate = deferred<Res>()
    h.nudge.mockImplementationOnce(() => gate.promise)
    show()
    await open()
    const btn = await dialogBtn('Send 2 reminders')
    // both clicks land in ONE act(): React has not re-rendered (so `pending` is still false) when the second arrives
    await act(async () => { btn.click(); btn.click() })
    await waitFor(() => expect(h.nudge).toHaveBeenCalledTimes(1))
    await act(async () => { gate.resolve(sent) })
    await waitFor(() => expect(h.success).toHaveBeenCalledTimes(1))
    expect(h.nudge).toHaveBeenCalledTimes(2)           // sa-1 once, sa-2 once - not 4
    expect(h.nudge.mock.calls.map((c) => c[0])).toEqual(['sa-1', 'sa-2'])
  })
})

describe('row menu "Remind this SA" follows the row\'s own reach', () => {
  const openMenu = async (name: RegExp) => { const u = userEvent.setup(); await u.click(screen.getByRole('button', { name })); return u }

  it('a current-period-only row: disabled with the current-period text; clicking never calls the action', async () => {
    show()
    const u = await openMenu(/Cy Dela Paz — .* actions/)
    const item = screen.getByRole('menuitem', { name: REMIND_GAP_TEXT.current_period })
    expect(item.getAttribute('aria-disabled')).toBe('true')
    expect(REMIND_GAP_TEXT.current_period).toBe("Can't remind: this duty is in the current period — reminders cover finished periods only")
    await u.click(item)
    expect(h.nudge).not.toHaveBeenCalled()
    expect(screen.queryByRole('menuitem', { name: 'Remind this SA' })).toBeNull()
  })

  it('an older-than-reach row: disabled with the older text', async () => {
    show()
    const u = await openMenu(/Di Santos — .* actions/)
    const item = screen.getByRole('menuitem', { name: "Can't remind: older than the 12 finished periods a reminder covers" })
    expect(item.getAttribute('aria-disabled')).toBe('true')
    await u.click(item)
    expect(h.nudge).not.toHaveBeenCalled()
  })

  it('a covered row: enabled, calls nudgeSaAllOwed(saId)', async () => {
    show()
    const u = await openMenu(/Ana Cruz — .* actions/)
    const item = screen.getByRole('menuitem', { name: 'Remind this SA' })
    expect(item.getAttribute('aria-disabled')).toBeNull()
    await u.click(item)
    expect(h.nudge).toHaveBeenCalledWith('sa-1')
  })

  it('a current-only row of an SA who ALSO has a covered row stays disabled (the gate is per row, not per SA)', async () => {
    show({
      rows: [row('so-1', 'sa-1', 'Ana Cruz'), row('so-2', 'sa-1', 'Ana Cruz', { reminderCovered: false, reminderGap: 'current_period' })],
      remindableSaIds: ['sa-1'],
    })
    const buttons = screen.getAllByRole('button', { name: /Ana Cruz — .* actions/ })
    const u = userEvent.setup()
    await u.click(buttons[1])
    expect(screen.getByRole('menuitem', { name: REMIND_GAP_TEXT.current_period }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.queryByRole('menuitem', { name: 'Remind this SA' })).toBeNull()
  })
})

// The whole chain: which SA/row gets which menu item comes from the REAL view (reminderReach over the real periods), not from props.
describe('end to end (real page, view and scan)', () => {
  const sa = (id: string, name: string) => ({ position: 'Security Assistant', employees: { id, full_name: name, user_id: null, employee_type: 'sa', status: 'on_duty' } })
  const so = (id: string, saId: string, at: string, type: 'start' | 'end') => ({ id, sa_id: saId, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
  const tw = twinRows(30)
  const inside = (k: number) => `${tw[k * 2].start_date}T02:00:00Z`      // k=0 current period, k=1.. finished
  beforeEach(() => {
    db = memorySupabase({
      detachment_supervisors: [sa('sa-1', 'Ana Cruz'), sa('sa-2', 'Cy Dela Paz'), sa('sa-3', 'Di Santos')],
      payroll_periods: tw,
      v_sa_payroll_dmc_rows: [],
      sa_soundoffs: [
        ...['sa-1', 'sa-2', 'sa-3'].flatMap((id) => [so(`a-${id}`, id, '2025-06-01T00:00:00Z', 'start'), so(`b-${id}`, id, '2025-06-01T08:00:00Z', 'end')]),
        so('e-ana', 'sa-1', inside(3), 'end'),         // Ana: a finished period inside the reminder's reach
        so('e-cy', 'sa-2', inside(0), 'end'),          // Cy: the CURRENT period only
        so('e-di', 'sa-3', inside(13), 'end'),         // Di: the 13th finished period (older than reach)
      ],
    }).client
  })
  const showPage = async () => render(await Page({ searchParams: Promise.resolve({ window: '24' }) }))
  const menuOf = async (name: RegExp) => { await userEvent.setup().click(screen.getByRole('button', { name })) }

  it('bulk lists only Ana; Cy and Di are the "2 more SAs" the reminder cannot reach', async () => {
    await showPage()
    expect(bulkBtn().textContent).toBe('Remind SAs with open duties (1)')
    fireEvent.click(bulkBtn())
    const d = await dialog()
    expect(d.textContent).toContain('Ana Cruz')
    expect(d.textContent).not.toContain('Cy Dela Paz')
    expect(d.textContent).toContain('2 more SAs have open duties')
  })
  it('row menus: Ana enabled, Cy current-period text, Di older-than-reach text', async () => {
    await showPage()
    await menuOf(/Ana Cruz — .* actions/)
    expect(screen.getByRole('menuitem', { name: 'Remind this SA' }).getAttribute('aria-disabled')).toBeNull()
    cleanup(); await showPage()
    await menuOf(/Cy Dela Paz — .* actions/)
    expect(screen.getByRole('menuitem', { name: REMIND_GAP_TEXT.current_period }).getAttribute('aria-disabled')).toBe('true')
    cleanup(); await showPage()
    await menuOf(/Di Santos — .* actions/)
    expect(screen.getByRole('menuitem', { name: REMIND_GAP_TEXT.older_than_reach }).getAttribute('aria-disabled')).toBe('true')
    expect(h.nudge).not.toHaveBeenCalled()
  })
})

// Rule S for the single-SA reminder: a rejected action must not escape the transition (that replaces the whole page with the error screen).
describe('row menu "Remind this SA" when the action rejects', () => {
  it('shows a fixed message (never the exception text), leaves a breadcrumb, and the page stays rendered', async () => {
    h.nudge.mockRejectedValueOnce(new Error('SECRET-stack-text'))
    show()
    const u = userEvent.setup()
    await u.click(screen.getByRole('button', { name: /Ana Cruz — .* actions/ }))
    await u.click(screen.getByRole('menuitem', { name: 'Remind this SA' }))
    await waitFor(() => expect(h.error).toHaveBeenCalledTimes(1))
    expect(h.error.mock.calls[0][0]).toBe('Reminder failed — check your connection and try again. It may already have been sent.')
    expect(JSON.stringify([h.error.mock.calls, h.success.mock.calls])).not.toContain('SECRET')
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:remind-sa')
    // the toast fires inside the transition; the trigger stays disabled until the transition settles a render later
    await waitFor(() => expect(screen.getByRole('button', { name: /Ana Cruz — .* actions/ })).not.toBeDisabled())
    expect(h.success).not.toHaveBeenCalled()
  })
})
