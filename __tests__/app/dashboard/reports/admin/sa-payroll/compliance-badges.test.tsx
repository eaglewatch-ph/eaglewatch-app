// @vitest-environment jsdom
// Page-level: the REAL Compliance page + the REAL client matrix + the REAL loaders / scan / view builder, against the
// in-memory Supabase double (only auth, the clock and next/* are mocked).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { uuid, twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'

const replace = vi.fn(), push = vi.fn()
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, refresh: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll/compliance',
  useSearchParams: () => new URLSearchParams(),
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
let db: unknown
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db) }))
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: vi.fn(async () => ({ userId: 'admin-1' })) }))
let seeLinks = true
let canEdit = true
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: () => canEdit }))
let adminOn = true
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => adminOn, createAdminClient: () => db }))
vi.mock('@/lib/admin-rbac/require', () => ({ canSeeSectionLink: (_a: unknown, key: string) => key === 'reports-sa' && seeLinks }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-08-20T04:00:00Z'),
  getRequestTodayPHT: () => '2026-08-20',
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({ nudgeSaAllOwed: vi.fn(async () => ({ ok: true, message: 'sent' })) }))
const exportComplianceRows = vi.fn(async (..._a: unknown[]) => [{ saName: 'Ana Cruz' }])
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportComplianceRows: (...a: unknown[]) => exportComplianceRows(...a) }))
const downloadCSV = vi.fn()
vi.mock('@/lib/dashboard/csv-export', async (orig) => ({ ...(await orig<typeof import('@/lib/dashboard/csv-export')>()), downloadCSV: (...a: unknown[]) => downloadCSV(...a) }))
vi.spyOn(console, 'error').mockImplementation(() => {})

import Page from '@/app/dashboard/reports/admin/sa-payroll/compliance/page'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { nudgeSaAllOwed } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'

const OPEN = '/dashboard/reports/admin/sa-payroll/open-duties'
const sa = (id: string, name: string) => ({ position: 'Security Assistant', employees: { id, full_name: name, user_id: null, employee_type: 'sa', status: 'on_duty' } })
const so = (id: string, saId: string, at: string, type: 'start' | 'end') => ({ id, sa_id: saId, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
// Ana: filed a paired Start/End on 2026-01-05 (so every window since is owed, not pre-data), an orphan End on 2026-08-05 (inside k=1,
// Aug 1-15 -> 1 open duty) and a DRAFT DMC on k=2 (Jul 16-31). Her last sound-off is that orphan End: 15 days before 2026-08-20.
// Ben has never filed: no pre-data exemption, nothing to scan, last sound-off "—".
const baseTables = (extra: { soundoffs?: Record<string, unknown>[] } = {}) => ({
  detachment_supervisors: [sa('sa-1', 'Ana Cruz'), sa('sa-2', 'Ben Rodel')],
  payroll_periods: twinRows(30),
  v_sa_payroll_dmc_rows: [{ id: 'dmc-9', sa_id: 'sa-1', period_start: '2026-07-16', period_end: '2026-07-31', review_status: 'draft', submitted_at: null, reviewed_at: null }],
  sa_soundoff_corrections: [] as Record<string, unknown>[],
  sa_soundoffs: [
    so('s-a', 'sa-1', '2026-01-05T00:00:00Z', 'start'), so('s-b', 'sa-1', '2026-01-05T08:00:00Z', 'end'),
    so('e-orphan', 'sa-1', '2026-08-05T02:00:00Z', 'end'),
    ...(extra.soundoffs ?? []),
  ],
})
const SCAN_FAILS: InjectedFailure = { table: 'sa_soundoffs', when: ({ filters }) => filters.some(([op]) => op === 'gte') }
// The first-sound-off anchor (loadComplianceInputs) is the batched `sa_first_soundoff_dates` RPC (FIRST_SOUNDOFF_FAILS); the
// last-sound-off read (the page, afterwards) is a per-SA `eq` read ordered newest-first.
const LAST_SOUNDOFF_FAILS = (): InjectedFailure => ({
  table: 'sa_soundoffs',
  when: ({ filters, orders }) => filters.some(([op]) => op === 'eq') && orders[0]?.[0] === 'submitted_at' && orders[0][1] === false,
})
const show = async (opts: { tables?: Record<string, Record<string, unknown>[]>; fail?: InjectedFailure[]; sp?: Record<string, string> } = {}) => {
  db = memorySupabase(opts.tables ?? baseTables(), { fail: opts.fail }).client
  render(await Page({ searchParams: Promise.resolve(opts.sp ?? {}) }))
}
const bodyRow = (name: string) => screen.getAllByRole('row').find((r) => within(r).queryByText(name))!
const hrefs = () => [...document.querySelectorAll('a')].map((a) => a.getAttribute('href'))   // (a `?` in an attribute selector trips jsdom)

beforeEach(() => { seeLinks = true; canEdit = true; adminOn = true })
afterEach(() => { cleanup(); vi.clearAllMocks() })

const SA_CORR = '/dashboard/reports/admin/sa-payroll/corrections?sa=sa-1&status=requested'
const fixReq = (id: string, saId: string, targetAt: string | null) => ({
  id, sa_id: saId, soundoff_id: 'so-' + id, kind: 'add_end', status: 'requested', requested_at: '2026-08-10T00:00:00Z', target_snapshot: targetAt ? { submitted_at: targetAt } : {},
})
const withCorrections = (rows: Record<string, unknown>[]) => ({ ...baseTables(), sa_soundoff_corrections: rows })

describe('Compliance page — waiting correction requests', () => {
  // Ana: k=1 is Aug 1-15 (an owed MISSING/draft cell with the orphan End), k=2 is Jul 16-31 (her DRAFT DMC). Ben has never filed.
  it('an owed cell whose period holds the request target shows a "Fix requested" chip linking to the Corrections tab filtered by SA', async () => {
    await show({ tables: withCorrections([fixReq('a', 'sa-1', '2026-08-05T02:00:00Z')]) })
    const chip = within(bodyRow('Ana Cruz')).getByRole('link', { name: 'Fix requested' })
    expect(chip.getAttribute('href')).toBe(SA_CORR)
    expect(within(bodyRow('Ben Rodel')).queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
    expect(within(bodyRow('Ana Cruz')).getAllByRole('link', { name: /fix(es)? requested/i })).toHaveLength(1)   // only the cell the target is in
  })
  it('the chip sits beside the open-duty badge in the same cell; a draft cell gets it too; two requests read "2 fixes requested"', async () => {
    await show({ tables: withCorrections([fixReq('a', 'sa-1', '2026-08-05T02:00:00Z'), fixReq('b', 'sa-1', '2026-08-06T02:00:00Z'), fixReq('c', 'sa-1', '2026-07-20T02:00:00Z')]) })
    const row = bodyRow('Ana Cruz')
    const badge = within(row).getByRole('link', { name: '1 open' })
    expect(badge.parentElement!.contains(within(row).getByRole('link', { name: '2 fixes requested' }))).toBe(true)
    expect(within(row).getByRole('link', { name: 'Fix requested' })).toBeTruthy()   // the Jul 16-31 DRAFT cell
  })
  it('16 Jul 00:30 PHT (15 Jul 16:30 UTC) is in the Jul 16-31 cell (Ana\'s draft), not the Jul 1-15 one', async () => {
    await show({ tables: withCorrections([fixReq('edge', 'sa-1', '2026-07-15T16:30:00Z')]) })
    const chip = within(bodyRow('Ana Cruz')).getByRole('link', { name: 'Fix requested' })
    const draftCell = [...bodyRow('Ana Cruz').querySelectorAll('td')].find((c) => c.querySelector('a[href$="/dmc-9"]'))!
    expect(draftCell.contains(chip)).toBe(true)
  })
  it.each([
    ['submitted (waiting for review)', { review_status: 'pending', submitted_at: '2026-08-01T01:00:00Z', reviewed_at: null }],
    ['approved', { review_status: 'approved', submitted_at: '2026-08-01T01:00:00Z', reviewed_at: '2026-08-02T01:00:00Z' }],
  ])('a %s cell gets NO chip even when a request targets it (the chip is for owed - draft / missing - cells only)', async (_label, dmc) => {
    const tables: Record<string, Record<string, unknown>[]> = withCorrections([fixReq('s', 'sa-1', '2026-07-20T02:00:00Z')])   // the target sits in Jul 16-31
    tables.v_sa_payroll_dmc_rows = [{ id: 'dmc-9', sa_id: 'sa-1', period_start: '2026-07-16', period_end: '2026-07-31', ...dmc }]
    await show({ tables })
    expect(within(bodyRow('Ana Cruz')).queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
    expect(screen.queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
  })
  it('the same request DOES chip the cell while its DMC is still a draft (control for the two above)', async () => {
    await show({ tables: withCorrections([fixReq('s', 'sa-1', '2026-07-20T02:00:00Z')]) })
    expect(within(bodyRow('Ana Cruz')).getByRole('link', { name: 'Fix requested' })).toBeTruthy()
  })
  it('a request with no recorded target time is on no cell', async () => {
    await show({ tables: withCorrections([fixReq('n', 'sa-1', null)]) })
    expect(screen.queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
  })
  it('a failed read → ONE banner and no chips (unknown, never none); no admin client is the same', async () => {
    await show({ tables: withCorrections([fixReq('a', 'sa-1', '2026-08-05T02:00:00Z')]), fail: [{ table: 'sa_soundoff_corrections' }] })
    expect(screen.getAllByText(/Couldn.t check waiting correction requests/)).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
    cleanup()
    adminOn = false
    await show({ tables: withCorrections([fixReq('a', 'sa-1', '2026-08-05T02:00:00Z')]) })
    expect(screen.getAllByText(/Couldn.t check waiting correction requests/)).toHaveLength(1)
    expect(screen.queryByRole('link', { name: /fix(es)? requested/i })).toBeNull()
  })
  it('a known read shows no banner; the tab bar carries the total (and nothing when unknown)', async () => {
    await show({ tables: withCorrections([fixReq('a', 'sa-1', '2026-08-05T02:00:00Z'), fixReq('b', 'sa-2', '2026-08-05T02:00:00Z')]) })
    expect(screen.queryByText(/Couldn.t check waiting correction requests/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Corrections (2)' })).toBeTruthy()
    cleanup()
    adminOn = false
    await show()
    expect(screen.getByRole('link', { name: 'Corrections' })).toBeTruthy()
  })
})

describe('Compliance page — open-duty badges', () => {
  it('a cell with an open duty renders a "N open" link into the Open duties tab (sa + canonical period id)', async () => {
    await show()
    const link = within(bodyRow('Ana Cruz')).getByRole('link', { name: '1 open' })
    expect(link.getAttribute('href')).toBe(`${OPEN}?sa=sa-1&period=${uuid(1)}`)
    expect(within(bodyRow('Ben Rodel')).queryByRole('link', { name: /open$/ })).toBeNull()
  })

  it('summary card: "1 open sound-off blocking 1 period"; the Last sound-off column shows days / — ', async () => {
    await show()
    expect(screen.getByText('1 open sound-off blocking 1 period')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Last sound-off' })).toBeTruthy()
    expect(within(bodyRow('Ana Cruz')).getByText('15 days ago')).toBeTruthy()
    expect(within(bodyRow('Ben Rodel')).getByText('—')).toBeTruthy()
  })

  it('cell glyphs: a draft links to its admin DMC; a MISSING cell links to the SA payroll page with the canonical period id', async () => {
    await show()
    const h = hrefs()
    expect(h).toContain('/dashboard/reports/admin/sa-payroll/dmc-9')
    expect(h).toContain(`/dashboard/reports/securityassistant/payroll?sa=sa-2&period=${uuid(1)}`)
  })

  it('RESTRICTED ADMIN (no reports-sa): the missing-cell glyph is plain text with a title; the DMC link and badge links are unaffected', async () => {
    seeLinks = false
    await show()
    expect(hrefs().some((h) => h?.includes('securityassistant/payroll'))).toBe(false)
    expect(document.querySelectorAll('[title="Your admin role can\'t open Security Assistant reports"]').length).toBeGreaterThan(0)
    expect(hrefs()).toContain('/dashboard/reports/admin/sa-payroll/dmc-9')
    expect(hrefs()).toContain(`${OPEN}?sa=sa-1&period=${uuid(1)}`)
  })

  it('a scan that fails: "?" badges with a title, a role=alert banner, "Open duties unknown", never "0 open"', async () => {
    await show({ fail: [SCAN_FAILS] })
    expect(screen.getByRole('alert').textContent).toContain("Couldn't read sound-offs")
    expect(document.querySelectorAll('[title="Couldn\'t read sound-offs"]').length).toBeGreaterThan(0)
    expect(within(bodyRow('Ana Cruz')).getAllByText('?').length).toBeGreaterThan(0)
    expect(screen.getByText('Open duties unknown')).toBeTruthy()
    expect(screen.queryByText(/ open sound-offs? blocking/)).toBeNull()
    expect(screen.queryByRole('link', { name: /\d+ open$/ })).toBeNull()
    expect(screen.getByRole('table')).toBeTruthy()                       // the matrix itself still renders (its inputs are fine)
  })

  it('inputs unavailable (the first-sound-off read fails): an alert, NO matrix, no empty-state message, no rate', async () => {
    await show({ fail: [FIRST_SOUNDOFF_FAILS] })
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load payroll data right now")
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByText(/No payroll period has finished/)).toBeNull()
    expect(screen.queryByText(/submission rate/i)).toBeNull()
    expect(screen.queryByText(/No Security Assistants/)).toBeNull()
  })

  it('the last-sound-off read failing shows "unknown", not "—" (never filed)', async () => {
    await show({ fail: [LAST_SOUNDOFF_FAILS()] })
    expect(within(bodyRow('Ana Cruz')).getByText('unknown')).toBeTruthy()
    expect(within(bodyRow('Ben Rodel')).getByText('unknown')).toBeTruthy()
    expect(screen.queryByText('—', { selector: 'td' })).toBeNull()
  })

  it('"Only SAs with open duties" pill toggles ?open=1 (aria-pressed)', async () => {
    const user = userEvent.setup()
    await show()
    const pill = screen.getByRole('button', { name: /Only SAs with open duties/ })
    expect(pill.getAttribute('aria-pressed')).toBe('false')
    await user.click(pill)
    expect(replace.mock.calls.concat(push.mock.calls).some(([u]) => String(u).includes('open=1'))).toBe(true)
  })

  it('?open=1 filters the rows server-side: Ben (nothing open) is hidden, Ana stays, and the pill is pressed', async () => {
    await show({ sp: { open: '1' } })
    expect(screen.queryByText('Ben Rodel')).toBeNull()
    expect(screen.getByText('Ana Cruz')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Only SAs with open duties/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('blocking duties in the CURRENT period are one linked line, not in the matrix summary', async () => {
    await show({ tables: baseTables({ soundoffs: [so('e-now', 'sa-1', '2026-08-18T02:00:00Z', 'end')] }) })
    const note = screen.getByRole('link', { name: '1 more blocking in the current period' })
    expect(note.getAttribute('href')).toBe(`${OPEN}?period=${uuid(0)}`)   // lands on the current period, not the unfiltered tab
    expect(screen.getByText('1 open sound-off blocking 1 period')).toBeTruthy()     // still only the elapsed period
  })

  it('no note when the current period has nothing blocking', async () => {
    await show()
    expect(screen.queryByText(/more blocking in the current period/)).toBeNull()
  })

  it('only the current period exists (nothing finished): the "no payroll period has finished" message, no matrix', async () => {
    await show({ tables: { ...baseTables(), payroll_periods: twinRows(1) } })
    expect(screen.getByText(/No payroll period has finished yet/)).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('the Compliance menu downloads the CSV through exportComplianceRows with the on-screen params and the dated filename', async () => {
    await show({ sp: { window: '12', gaps: '1' } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Compliance actions' }))
    await user.click(screen.getByRole('menuitem', { name: /Download CSV/ }))
    await waitFor(() => expect(downloadCSV).toHaveBeenCalledTimes(1))
    expect(exportComplianceRows).toHaveBeenCalledWith({ window: '12', gaps: '1' })
    const [filename, rows, columns] = downloadCSV.mock.calls[0] as [string, unknown[], { label: string }[]]
    expect(filename).toBe('sa-payroll-compliance-2026-08-20.csv')
    expect(rows).toEqual([{ saName: 'Ana Cruz' }])
    expect(columns.map((c) => c.label)[0]).toBe('Security Assistant')
  })
})

describe('Compliance page — "Remind SAs with open duties →" (the bulk reminder itself lives on the Open duties tab)', () => {
  it('links to the Open duties tab, carrying the window (the Open duties default, 12, is left off); gaps / open filters are not carried', async () => {
    await show({ sp: { window: '24', gaps: '1', open: '1' } })
    expect(screen.getByRole('link', { name: /Remind SAs with open duties/ }).getAttribute('href')).toBe(`${OPEN}?window=24`)
    cleanup()
    await show({ sp: { window: '12' } })
    expect(screen.getByRole('link', { name: /Remind SAs with open duties/ }).getAttribute('href')).toBe(OPEN)
    cleanup()
    await show()                                 // Compliance's own default window is 6: carried as-is
    expect(screen.getByRole('link', { name: /Remind SAs with open duties/ }).getAttribute('href')).toBe(`${OPEN}?window=6`)
  })
  it('is not offered while the scan is unavailable (the tab it leads to cannot answer either)', async () => {
    await show({ fail: [SCAN_FAILS] })
    expect(screen.queryByRole('link', { name: /Remind SAs with open duties/ })).toBeNull()
  })
  it('is not shown to a viewer who cannot nudge, and Compliance holds no bulk dialog of its own', async () => {
    canEdit = false
    await show()
    expect(screen.queryByRole('link', { name: /Remind SAs with open duties/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Remind SAs with open duties/ })).toBeNull()
  })
})

// Rule S: server actions REJECT (a deploy invalidates the action ids baked into an open tab). An uncaught rejection inside a
// transition goes to the nearest error boundary and replaces the whole page with the error screen.
describe('Compliance page — a rejected Nudge', () => {
  it('shows a fixed message (never the exception text), leaves a breadcrumb, re-enables the button and keeps the page', async () => {
    vi.mocked(nudgeSaAllOwed).mockRejectedValueOnce(new Error('SECRET-stack-text'))
    await show()
    const btn = within(bodyRow('Ana Cruz')).getByRole('button', { name: /Nudge/ })
    await userEvent.setup().click(btn)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe('Reminder failed — check your connection and try again. It may already have been sent.')
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('SECRET')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'sa-payroll:compliance-nudge')
    // The transition's isPending flips back a render AFTER the catch has toasted, so the button re-enables a beat later.
    await waitFor(() => expect(btn).not.toBeDisabled())
    expect(screen.getByText('Ana Cruz')).toBeTruthy()
  })
})
