// @vitest-environment jsdom
// Page-level: the real page + the real client, with the view loader mocked (the loader itself is covered end to end
// in open-duty-view.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
// a STABLE router object, like Next's own (the Fix dialog's effects depend on it)
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/dashboard/reports/admin/sa-payroll/open-duties',
  useSearchParams: () => new URLSearchParams(),
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: vi.fn(async () => ({ userId: 'admin-1', isAdmin: true })) }))
// Fix visibility runs the REAL correctionControlsVisible; only its inputs (own-record lookup, service-role env) are mocked.
let hasAdmin = true
let ownLookup: { ok: true; ids: Set<string> } | { ok: false } = { ok: true, ids: new Set() }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => hasAdmin, createAdminClient: () => ({}) }))
vi.mock('@/lib/sa-payroll/own-employees', () => ({ loadOwnEmployeeIds: vi.fn(async () => ownLookup) }))
let pendingResult: { ok: true; items: Array<Record<string, unknown>> } | { ok: false } = { ok: true, items: [] }
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ loadPendingRequests: vi.fn(async () => pendingResult) }))
const previewSoundoffCorrection = vi.fn()
const applySoundoffCorrection = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: (...a: unknown[]) => previewSoundoffCorrection(...a),
  applySoundoffCorrection: (...a: unknown[]) => applySoundoffCorrection(...a),
  previewWaitingCorrection: vi.fn(),
  applyWaitingCorrection: vi.fn(),
}))
let seeLinks = true
let canEdit = true
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: (_a: unknown, key: string) => key === 'reports-admin' && canEdit }))
vi.mock('@/lib/admin-rbac/require', () => ({ canSeeSectionLink: (_a: unknown, key: string) => key === 'reports-sa' && seeLinks }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-08-20T04:00:00Z'),
  getRequestTodayPHT: () => '2026-08-20',
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({ nudgeSaAllOwed: vi.fn(async () => ({ ok: true, message: 'sent' })) }))
const exportOpenDutyRows = vi.fn(async (..._a: unknown[]) => [{ saName: 'Ana Cruz' }])
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportOpenDutyRows: (...a: unknown[]) => exportOpenDutyRows(...a) }))
const downloadCSV = vi.fn()
vi.mock('@/lib/dashboard/csv-export', async (orig) => ({ ...(await orig<typeof import('@/lib/dashboard/csv-export')>()), downloadCSV: (...a: unknown[]) => downloadCSV(...a) }))
const loadOpenDutyView = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/open-duties/open-duty-view', () => ({ loadOpenDutyView: (...a: unknown[]) => loadOpenDutyView(...a) }))

import { toast } from 'sonner'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { nudgeSaAllOwed } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import Page from '@/app/dashboard/reports/admin/sa-payroll/open-duties/page'

const PERIOD = { id: 'per-13', period_code: 'c13', start_date: '2026-02-01', end_date: '2026-02-15' }
const row = (over: Record<string, unknown> = {}) => ({
  soundoffId: 'so-1', saId: 'sa-1', saName: 'Ana Cruz', kind: 'unpaired_start', at: '2026-08-18T02:00:00Z', workDate: '2026-08-18',
  periods: [{ periodId: 'per-13', periodCode: 'c13', periodStart: '2026-02-01', periodEnd: '2026-02-15', status: 'draft', dmcId: 'dmc-9' }],
  partnerAt: null, reminderCovered: true, reminderGap: null, ...over,
})
const okView = (over: Record<string, unknown> = {}) => ({
  status: 'ok',
  inputs: { roster: [{ id: 'sa-1', full_name: 'Ana Cruz', user_id: null, permanentOut: false }], currentPeriod: null, periods: [PERIOD] },
  backlog: { available: true, onDutyNow: [], rows: [] },
  rows: [row()], effectiveWindow: 12, notice: null, canonicalPeriodId: null, remindableSaIds: ['sa-1'],
  ...over,
})
const show = async (view: unknown, sp: Record<string, string> = {}) => {
  loadOpenDutyView.mockResolvedValue(view)
  render(await Page({ searchParams: Promise.resolve(sp) }))
}
const tableRows = () => screen.queryAllByRole('row').slice(1)

// jsdom has no layout: offsetParent is always null, which useFocusTrap reads as "not visible" (the dialog's focus trap).
Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })

beforeEach(() => { stubPing(); seeLinks = true; canEdit = true; hasAdmin = true; ownLookup = { ok: true, ids: new Set() }; pendingResult = { ok: true, items: [] } })
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('Open duties page', () => {
  it('1. rows render with SA, period code, kind label, PHT time and age; the count equals the rows', async () => {
    await show(okView({ rows: [row(), row({ soundoffId: 'so-2', kind: 'orphan_end', at: '2026-08-19T00:00:00Z' })] }))
    expect(tableRows()).toHaveLength(2)
    const first = within(tableRows()[0])
    expect(first.getByText('Ana Cruz')).toBeTruthy()
    expect(first.getByText('c13')).toBeTruthy()
    expect(first.getByText('Start with no End within 24h')).toBeTruthy()
    expect(first.getByText('2d 2h')).toBeTruthy()                      // 2026-08-18T02:00Z -> now 2026-08-20T04:00Z
    expect(first.getByText(/Aug 18/)).toBeTruthy()                     // PHT date of the instant
    expect(screen.getByTestId('open-duty-summary').textContent).toBe('2 open sound-offs across 1 period')
  })

  it('2. scan unavailable: an alert and NO rows or counts (never "0 open duties")', async () => {
    await show(okView({ rows: [row()], backlog: { available: false, onDutyNow: [], rows: [] } }))   // even if rows leaked through, no table
    expect(screen.getByRole('alert').textContent).toContain("Couldn't read sound-offs right now")
    expect(tableRows()).toHaveLength(0)
    expect(screen.queryByTestId('open-duty-summary')).toBeNull()
    expect(screen.queryByText(/No open duties/)).toBeNull()
  })

  it('3. zero rows with filters active: "No open duties for this SA and period" + Clear filters (not the unavailable banner)', async () => {
    await show(okView({ rows: [] }), { sa: 'sa-1' })
    expect(screen.getByText(/No open duties for this SA and period/)).toBeTruthy()
    expect(screen.getAllByRole('link', { name: 'Clear filters' }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('4. on-duty-now sits in its own neutral panel, not in the table or the count', async () => {
    await show(okView({
      rows: [row()],
      backlog: { available: true, rows: [], onDutyNow: [{ saId: 'sa-1', soundoffId: 'so-now', at: '2026-08-20T01:00:00Z', periodCode: 'c0' }] },
    }))
    const panel = screen.getByRole('status', { name: 'On duty now' })
    expect(panel.className).toContain('bg-sky-50')
    expect(panel.textContent).toContain('Not a problem')
    expect(panel.textContent).toContain('Ana Cruz')
    expect(tableRows()).toHaveLength(1)
    expect(tableRows()[0].textContent).not.toContain('so-now')
    expect(screen.getByTestId('open-duty-summary').textContent).toBe('1 open sound-off across 1 period')
  })

  it('5. restricted admin: plain-text time, no reports-sa links anywhere; with access both links render', async () => {
    seeLinks = false
    await show(okView())
    expect(document.querySelector('a[href*="/soundoff/"]')).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /\u2014 .* actions$/ }))
    expect(document.querySelector('a[href*="securityassistant/payroll"]')).toBeNull()
    expect(document.querySelector('a[href*="/soundoff/"]')).toBeNull()
    expect(document.querySelector('[title="Your admin role can\'t open Security Assistant reports"]')).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ }).getAttribute('aria-disabled')).toBe('true')
  })

  it('5b. with reports-sa access both links render (time cell + menu)', async () => {
    seeLinks = true
    await show(okView())
    const user = userEvent.setup()
    expect(document.querySelector('a[href="/dashboard/reports/securityassistant/soundoff/so-1"]')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /\u2014 .* actions$/ }))
    const hrefs = [...document.querySelectorAll('a')].map((a) => a.getAttribute('href'))   // (a `?` in an attribute selector trips jsdom)
    expect(hrefs).toContain('/dashboard/reports/securityassistant/payroll?sa=sa-1&period=per-13')
    expect(document.querySelectorAll('a[href*="/soundoff/"]').length).toBe(2)       // the time cell + the menu item
    expect(document.querySelector('a[href="/dashboard/reports/admin/sa-payroll/dmc-9"]')).toBeTruthy()
  })

  it('6. a noncanonical twin id in the URL: rows render, the Window select shows the widened 24 and the Period select the canonical id', async () => {
    await show(okView({ effectiveWindow: 24, canonicalPeriodId: 'per-13' }), { period: 'twin-id-113' })
    expect(loadOpenDutyView.mock.calls[0][1].filter.periodId).toBe('twin-id-113')
    expect(tableRows()).toHaveLength(1)
    expect((screen.getByLabelText('How many finished payroll periods to scan') as HTMLSelectElement).value).toBe('24')
    expect((screen.getByLabelText('Filter by payroll period') as HTMLSelectElement).value).toBe('per-13')
  })

  it('7. the row menu trigger is named "<SA> — <kind label> actions"', async () => {
    await show(okView())
    expect(screen.getByRole('button', { name: 'Ana Cruz — Start with no End within 24h actions' })).toBeTruthy()
  })

  it('8. inputs_unavailable: an alert, no table, no "No open duties", no counts', async () => {
    await show({ status: 'inputs_unavailable', failed: ['roster'] })
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load payroll data right now — nothing here can be trusted. Try again in a moment.")
    expect(tableRows()).toHaveLength(0)
    expect(screen.queryByText(/No open duties/)).toBeNull()
    expect(screen.queryByTestId('open-duty-summary')).toBeNull()
  })

  it('9. unknown_period notice is a status line; period_not_scanned shows the too-old message and no table', async () => {
    await show(okView({ notice: 'unknown_period' }), { period: 'x' })
    expect(screen.getByRole('status', { name: '' }).textContent).toBe("That period link isn't recognised — showing all periods")
    cleanup()
    await show({ status: 'period_not_scanned', notice: 'period_too_old' })
    expect(screen.getByRole('status').textContent).toContain('older than the 24 finished periods this tab scans')
    expect(tableRows()).toHaveLength(0)
  })

  it('9b. the too-old banner links to the SA payroll page when one SA + period is named and the viewer may open it; otherwise no link', async () => {
    await show({ status: 'period_not_scanned', notice: 'period_too_old' }, { sa: 'sa-1', period: 'per-99' })
    expect(screen.getByRole('link', { name: /Open this SA.s payroll/ }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/payroll?sa=sa-1&period=per-99')
    cleanup(); seeLinks = false
    await show({ status: 'period_not_scanned', notice: 'period_too_old' }, { sa: 'sa-1', period: 'per-99' })
    expect(screen.queryByRole('link', { name: /Open this SA.s payroll/ })).toBeNull()
    cleanup(); seeLinks = true
    await show({ status: 'period_not_scanned', notice: 'period_too_old' }, { period: 'per-99' })
    expect(screen.queryByRole('link', { name: /Open this SA.s payroll/ })).toBeNull()
  })

  it('10a. a row no reminder reaches: the item is aria-disabled (with the reason) and clicking it never calls the action', async () => {
    await show(okView({ rows: [row({ reminderCovered: false, reminderGap: 'older_than_reach' })], remindableSaIds: [] }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /\u2014 .* actions$/ }))
    const item = screen.getByRole('menuitem', { name: /Can't remind: older than the 12 finished periods a reminder covers/ })
    expect(item.getAttribute('aria-disabled')).toBe('true')
    await user.click(item)
    expect(nudgeSaAllOwed).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('10b. Remind this SA with reach: calls nudgeSaAllOwed(saId), then toasts the message', async () => {
    await show(okView({ remindableSaIds: ['sa-1'] }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /\u2014 .* actions$/ }))
    const item = screen.getByRole('menuitem', { name: /Remind this SA/ })
    expect(item.getAttribute('aria-disabled')).toBeNull()
    await user.click(item)
    expect(nudgeSaAllOwed).toHaveBeenCalledWith('sa-1')
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Ana Cruz: sent'))
  })

  it('10c. a viewer without reports-admin edit gets no Remind item at all', async () => {
    canEdit = false
    await show(okView({ remindableSaIds: ['sa-1'] }))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /\u2014 .* actions$/ }))
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ })).toBeTruthy()   // the menu IS open
    expect(screen.queryByRole('menuitem', { name: /Remind this SA/ })).toBeNull()
  })

  it('11. after an unknown-period notice "Clear filters" is offered and points at the bare page (no period param)', async () => {
    await show(okView({ notice: 'unknown_period' }), { period: 'bad' })
    const links = screen.getAllByRole('link', { name: 'Clear filters' })
    expect(links.length).toBeGreaterThan(0)
    for (const a of links) expect(a.getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/open-duties')
  })

  it('the hint reads "Likely its late End, filed Xh later" from partnerAt', async () => {
    await show(okView({ rows: [row({ partnerAt: '2026-08-18T09:00:00Z' })] }))
    expect(screen.getByText('Likely its late End, filed 7h later')).toBeTruthy()
  })

  it('12. the list-level Open duties menu downloads the CSV through exportOpenDutyRows with the resolved filter params and the dated filename', async () => {
    await show(okView({ canonicalPeriodId: 'per-13', effectiveWindow: 24 }), { sa: 'sa-1', kind: 'orphan_end', period: 'per-13', window: '24' })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open duties actions' }))
    await user.click(screen.getByRole('menuitem', { name: /Download CSV/ }))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(exportOpenDutyRows).toHaveBeenCalledWith({ sa: 'sa-1', period: 'per-13', kind: 'orphan_end', window: '24' })
    const [filename, rows, columns] = downloadCSV.mock.calls[0] as [string, unknown[], { label: string }[]]
    expect(filename).toBe('sa-open-duties-2026-08-20.csv')
    expect(rows).toEqual([{ saName: 'Ana Cruz' }])
    expect(columns.map((c) => c.label)[0]).toBe('Security Assistant')
  })

  it('12b. a rejected export produces no file (the menu swallows the error into a generic alert)', async () => {
    exportOpenDutyRows.mockRejectedValueOnce(new Error('try again'))
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    await show(okView())
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open duties actions' }))
    await user.click(screen.getByRole('menuitem', { name: /Download CSV/ }))
    await waitFor(() => expect(alertSpy).toHaveBeenCalled())
    expect(downloadCSV).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })
})

describe('Fix action (PR 4a task 12)', () => {
  // jsdom has no layout: getClientRects is always empty, which focusFirstAvailable reads as "cannot take focus"
  beforeEach(() => { vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function () { return [{}] as unknown as DOMRectList }) })
  afterEach(() => { vi.restoreAllMocks() })
  const openMenu = async (user: ReturnType<typeof userEvent.setup>, name: RegExp = /\u2014 .* actions$/) =>
    user.click(screen.getAllByRole('button', { name })[0])
  const fixItem = () => screen.queryByRole('menuitem', { name: /Fix this sound-off/ })
  const TWO = () => okView({ rows: [row(), row({ soundoffId: 'so-2', saId: 'sa-2', saName: 'Ben Rodel', kind: 'orphan_end', at: '2026-08-19T00:00:00Z' })] })

  it('F1. every row\'s menu has a Fix item for an admin who can edit reports-admin', async () => {
    await show(TWO())
    const user = userEvent.setup()
    await openMenu(user)
    expect(fixItem()).toBeTruthy()
  })

  it('F2. a view-only admin (no reports-admin edit) gets no Fix item', async () => {
    canEdit = false
    await show(okView())
    const user = userEvent.setup()
    await openMenu(user)
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ })).toBeTruthy()   // the menu IS open
    expect(fixItem()).toBeNull()
  })

  it('F3. the viewer\'s OWN SA record has no Fix item; another SA\'s row still does', async () => {
    ownLookup = { ok: true, ids: new Set(['sa-1']) }
    await show(TWO())
    const user = userEvent.setup()
    await openMenu(user, /Ana Cruz .* actions$/)
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ })).toBeTruthy()
    expect(fixItem()).toBeNull()
    await user.keyboard('{Escape}')
    await openMenu(user, /Ben Rodel .* actions$/)
    expect(fixItem()).toBeTruthy()
  })

  it('F4. a failed own-record lookup fails CLOSED (no Fix item anywhere)', async () => {
    ownLookup = { ok: false }
    await show(TWO())
    const user = userEvent.setup()
    await openMenu(user)
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ })).toBeTruthy()
    expect(fixItem()).toBeNull()
  })

  it('F5. no service-role env: no own-record lookup is possible, so no Fix item', async () => {
    hasAdmin = false
    await show(okView())
    const user = userEvent.setup()
    await openMenu(user)
    expect(screen.getByRole('menuitem', { name: /Open this SA's payroll/ })).toBeTruthy()
    expect(fixItem()).toBeNull()
  })

  it('F6. Fix opens ONE dialog for THAT row, outside the table; Apply sends that row\'s soundoffId; a non-Trash fix stays on the page', async () => {
    previewSoundoffCorrection.mockResolvedValue({ preview: { fingerprint: 'fp-1', saId: 'sa-2', saName: 'Ben Rodel', kind: 'add_start', target: null, proposedAt: '2026-08-18T23:00:00Z', cells: [] } })
    applySoundoffCorrection.mockResolvedValue({ ok: true, windows: [] })
    await show(TWO())
    const user = userEvent.setup()
    await openMenu(user, /Ben Rodel .* actions$/)
    await user.click(fixItem()!)
    const dlg = await screen.findByRole('dialog', { name: /Fix open duty/ })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(dlg.closest('table')).toBeNull()
    expect(dlg.textContent).toContain('Ben Rodel')
    expect(within(dlg).getByRole('radio', { name: 'Add Start' })).toBeTruthy()          // orphan End -> its options, not the Start ones
    await user.type(within(dlg).getByLabelText(/Reason/), 'forgot')
    await user.click(within(dlg).getByRole('button', { name: /Preview effect/ }))
    await user.click(await within(dlg).findByRole('button', { name: /Apply fix/ }))
    await waitFor(() => expect(applySoundoffCorrection).toHaveBeenCalledTimes(1))
    expect(applySoundoffCorrection.mock.calls[0][0]).toMatchObject({ soundoffId: 'so-2', kind: 'add_start', expectedFingerprint: 'fp-1' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.push).not.toHaveBeenCalled()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('F7. a Trash fix sends the admin to the Corrections page for that SA + sound-off', async () => {
    previewSoundoffCorrection.mockResolvedValue({ preview: { fingerprint: 'fp-t', saId: 'sa-1', saName: 'Ana Cruz', kind: 'trash', target: null, proposedAt: null, cells: [] } })
    applySoundoffCorrection.mockResolvedValue({ ok: true, windows: [] })
    await show(okView())
    const user = userEvent.setup()
    await openMenu(user)
    await user.click(fixItem()!)
    const dlg = await screen.findByRole('dialog')
    await user.click(within(dlg).getByRole('radio', { name: /^Trash/ }))
    await user.type(within(dlg).getByLabelText(/Reason/), 'duplicate')
    await user.click(within(dlg).getByRole('button', { name: /Preview effect/ }))
    await user.click(await within(dlg).findByRole('button', { name: /Apply fix/ }))
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
    expect(router.push).toHaveBeenCalledWith(correctionsHref({ sa: 'sa-1', soundoff: 'so-1' }))
    expect(applySoundoffCorrection.mock.calls[0][0]).toMatchObject({ soundoffId: 'so-1', kind: 'trash' })
  })

  it('F8. closing the dialog (Escape) leaves the page as it was and returns focus to that row\'s menu button', async () => {
    await show(okView())
    const user = userEvent.setup()
    await openMenu(user)
    await user.click(fixItem()!)
    await screen.findByRole('dialog')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /\u2014 .* actions$/ })))
    expect(previewSoundoffCorrection).not.toHaveBeenCalled()
  })

  it('F9. after a successful fix the row is revalidated away: focus lands on the table wrapper, not <body>', async () => {
    previewSoundoffCorrection.mockResolvedValue({ preview: { fingerprint: 'fp-1', saId: 'sa-1', saName: 'Ana Cruz', kind: 'add_end', target: null, proposedAt: '2026-08-18T10:00:00Z', cells: [] } })
    applySoundoffCorrection.mockResolvedValue({ ok: true, windows: [] })
    const two = TWO()
    loadOpenDutyView.mockResolvedValue(two)
    const { rerender } = render(await Page({ searchParams: Promise.resolve({}) }))
    const user = userEvent.setup()
    await openMenu(user, /Ana Cruz .* actions$/)
    await user.click(fixItem()!)
    const dlg = await screen.findByRole('dialog', { name: /Fix open duty/ })
    await user.type(within(dlg).getByLabelText(/Reason/), 'forgot')
    await user.click(within(dlg).getByRole('button', { name: /Preview effect/ }))
    const apply = await within(dlg).findByRole('button', { name: /Apply fix/ })
    // the action's revalidation lands: Ana's row is gone, so the menu button that opened the dialog is detached
    loadOpenDutyView.mockResolvedValue({ ...two, rows: [two.rows[1]] })
    rerender(await Page({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByRole('button', { name: /Ana Cruz .* actions$/ })).toBeNull()
    await user.click(apply)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const wrapper = document.querySelector('[data-open-duties-focus-fallback]')
    expect(wrapper).not.toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(wrapper))
  })
})

describe('waiting correction requests (PR 4b task 9)', () => {
  beforeEach(() => { vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function () { return [{}] as unknown as DOMRectList }) })
  afterEach(() => { vi.restoreAllMocks() })
  const TWO = () => okView({ rows: [row(), row({ soundoffId: 'so-2', saId: 'sa-2', saName: 'Ben Rodel', kind: 'orphan_end', at: '2026-08-19T00:00:00Z' })] })
  const waitingFor = (soundoffId: string, id = 'corr-1') => ({ id, saId: 'sa-1', soundoffId, kind: 'add_end', requestedAt: '2026-10-02T01:00:00Z', targetAt: '2026-08-18T02:00:00Z' })
  const openMenuOf = async (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(screen.getByRole('button', { name: new RegExp(name + ' \u2014 .* actions$') }))
  const fixItem = () => screen.queryByRole('menuitem', { name: /Fix this sound-off/ })

  it('W1. the row with a waiting request shows "Fix requested <PHT date>" linking to that request; other rows show nothing', async () => {
    pendingResult = { ok: true, items: [waitingFor('so-1')] }
    await show(TWO())
    const chip = within(tableRows()[0]).getByRole('link', { name: /^Fix requested/ })
    expect(chip.textContent).toBe('Fix requested 2 Oct')   // day first, PHT, no time (the brief's wording)
    expect(chip.getAttribute('href')).toBe(correctionsHref({ correction: 'corr-1' }))
    expect(within(tableRows()[1]).queryByRole('link', { name: /Fix requested/ })).toBeNull()
  })

  it('W1b. the chip day is the PHT day: 17:00 UTC on 1 Oct is already 2 Oct in Manila', async () => {
    pendingResult = { ok: true, items: [{ ...waitingFor('so-1'), requestedAt: '2026-10-01T17:00:00Z' }] }
    await show(TWO())
    expect(within(tableRows()[0]).getByRole('link', { name: /^Fix requested/ }).textContent).toBe('Fix requested 2 Oct')
  })

  it('W2. while a request waits, Fix is DISABLED for that row (with the reason) and the menu gains "Review waiting request"; another row is unaffected', async () => {
    pendingResult = { ok: true, items: [waitingFor('so-1')] }
    await show(TWO())
    const user = userEvent.setup()
    await openMenuOf(user, 'Ana Cruz')
    const fix = fixItem()!
    expect(fix.getAttribute('aria-disabled')).toBe('true')
    expect(fix.closest('[title]')!.getAttribute('title')).toBe('A request is waiting — decide it on the Corrections tab')
    expect(screen.getByRole('menuitem', { name: 'Review waiting request' }).getAttribute('href')).toBe(correctionsHref({ correction: 'corr-1' }))
    await user.keyboard('{Escape}')
    await openMenuOf(user, 'Ben Rodel')
    expect(fixItem()!.getAttribute('aria-disabled')).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Review waiting request' })).toBeNull()
  })

  it('W3. "Review waiting request" is not gated on reports-sa (a restricted admin still gets it)', async () => {
    seeLinks = false
    pendingResult = { ok: true, items: [waitingFor('so-1')] }
    await show(TWO())
    const user = userEvent.setup()
    await openMenuOf(user, 'Ana Cruz')
    expect(screen.getByRole('menuitem', { name: 'Review waiting request' })).toBeTruthy()
  })

  it('W4. a failed read (or no service role) → ONE banner, no chips, Fix stays ENABLED (the server answers alreadyWaiting)', async () => {
    pendingResult = { ok: false }
    await show(TWO())
    expect(screen.getAllByText(/Couldn.t check waiting correction requests/)).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /Fix requested/ })).toBeNull()
    const user = userEvent.setup()
    await openMenuOf(user, 'Ana Cruz')
    expect(fixItem()!.getAttribute('aria-disabled')).toBeNull()
    cleanup()
    hasAdmin = false
    pendingResult = { ok: true, items: [waitingFor('so-1')] }
    await show(TWO())
    expect(screen.getAllByText(/Couldn.t check waiting correction requests/)).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /Fix requested/ })).toBeNull()
  })

  it('W5. the tab bar carries the total when known, and nothing when not', async () => {
    pendingResult = { ok: true, items: [waitingFor('so-1'), waitingFor('so-9', 'corr-2')] }
    await show(TWO())
    expect(screen.getByRole('link', { name: 'Corrections (2)' })).toBeTruthy()
    cleanup()
    pendingResult = { ok: false }
    await show(TWO())
    expect(screen.getByRole('link', { name: 'Corrections' })).toBeTruthy()
  })
})
