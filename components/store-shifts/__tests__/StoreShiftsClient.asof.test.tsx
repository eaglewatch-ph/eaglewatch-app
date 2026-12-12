import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import StoreShiftsClient, { type SummaryView } from '../StoreShiftsClient'
import type { IdofEntry } from '@/types/master-lists'
import { buildAuthView, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import { computeManpowerRollup, type DetachmentRollupInput, type ManpowerAgg, type StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import type { DqItem } from '@/lib/store-shifts/manpower-rollup'
import { manhourDeviationHref } from '@/lib/store-shifts/manhour-deviation-href'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/d',
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))
// recharts needs layout; the charts are not under test.
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))
// Only the dialog itself is stubbed (it is not under test); the rest of the module (controller hook, undo button, fillableSites) is real.
vi.mock('@/components/reports/BackfillWindowsDialog', async (orig) => ({ ...(await orig<object>()), default: () => null }))

const cell = (total: number) => ({ day: total, night: 0, total })
const rel = (total: number) => ({ ds: total, ns: 0, total })

// TODAY's scheduled side (the KPI tiles, the Scheduled columns): hand-set, never touched by the as-of date.
const agg = {
  manHours: [{ region: 'NCR', cell: cell(100) }, { region: 'Region 3', cell: cell(120) }, { region: 'Combined', cell: cell(220) }],
  manHoursTotal: 220,
  authManHours: [{ region: 'NCR', cell: cell(90) }, { region: 'Region 3', cell: cell(120) }, { region: 'Combined', cell: cell(210) }],
  authManHoursTotal: 210,
  relievers: [{ region: 'Combined', cell: rel(2) }], relieverTotal: 2, relieverByRatio: [{ ratio: '5:1', stores: 2, reliever: 2 }],
  slotsTotal: 3, slotsFilled: 2, vacancies: 1,
  idofPosts: [{ region: 'NCR', day: 3, night: 1 }, { region: 'Region 3', day: 3, night: 1 }, { region: 'Combined', day: 6, night: 2 }],
} as unknown as ManpowerAgg

const store = (id: string, region: string, area: string = region): StoreRollup => ({
  id, name: `Store ${id}`, city: 'Manila', region, area, saRefs: [], franchiseOwner: null, relieverRatio: '5:1', brand: null,
  basis: 'window', dayHours: 12, nightHours: null, dayWindow: '06:00-18:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' },
  hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 1, authNightToday: 0, dayDrift: false, nightDrift: false,
  netRelieverDs: 0.2, netRelieverNs: 0, netRelieverTotal: 0.2, authManHoursDay: 12, authManHoursNight: 0,
  slotsTotal: 1, slotsFilled: 1, vacancies: 0, guards: [],
}) as StoreRollup

const stores = [store('a', 'NCR'), store('b', 'Region 3', 'Pampanga')]
const summary: SummaryView = {
  clientName: 'McDonalds', hoursPresent: [12], totalPosts: 2, distinctStores: 2, dayPosts: 2, nightPosts: 0,
  regions: [
    { region: 'NCR', totalPosts: 1, cells: [{ hours: 12, day: 1, night: 0 }] },
    { region: 'Region 3', totalPosts: 1, cells: [{ hours: 12, day: 1, night: 0 }] },
    { region: 'Combined', totalPosts: 2, cells: [{ hours: 12, day: 2, night: 0 }] },
  ],
}
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}

// The authorization view is built through the REAL pipeline (computeManpowerRollup -> buildAuthView) from a dated
// IDOF ledger, never patched after the fact. 2026-09-01 and 2026-10-06 are both Tuesdays.
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const MON_FRI = [0, 1, 1, 1, 1, 1, 0]
function idof(o: { counts?: number | number[]; shift?: 'ds' | 'ns'; post_type?: 'permanent' | 'temporary'; start_date?: string }): IdofEntry {
  const counts = Array.isArray(o.counts) ? o.counts : Array(7).fill(o.counts ?? 1)
  const shift = o.shift ?? 'ds'
  const row: Record<string, unknown> = {
    request_type: 'increase', post_type: o.post_type ?? 'permanent', start_date: o.start_date ?? '2026-01-01', end_date: null, hours_per_day: 12,
  }
  for (const s of ['ds', 'ns'] as const) DOW.forEach((d, i) => { row[`${d}_${s}_count`] = s === shift ? counts[i] : 0 })
  return row as unknown as IdofEntry
}
const det = (id: string, area: string, over: Partial<DetachmentRollupInput> = {}): DetachmentRollupInput => ({
  id, name: `Store ${id}`, city: null, area, status: 'single_post', ds_count: null, ns_count: null, start_date: null, franchise_owner: null, reliever_ratio: '5:1',
  shift_cutoff_time: null, ddo_shift_hours: null, duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: null, duty_ns_end: null, ...over,
})
function viewFor(
  dets: DetachmentRollupInput[], idofs: Record<string, IdofEntry[]>, asOf: string, isToday: boolean,
  extra: { closedOnById?: Map<string, string>; undatedClosed?: number; closedPeriod?: number } = {},
): AuthAsOfView {
  const idofsByDet = new Map(Object.entries(idofs))
  const rollup = computeManpowerRollup(dets, idofsByDet, new Map(), asOf, MCDO_CONFIG, undefined, { includeTerminated: !isToday })
  return buildAuthView({ rollup, idofsByDet, asOf, isToday, ...extra })
}

// N1: NCR, 1 day guard Mon-Fri.  N2: NCR, day + night posts that start Fri 2026-09-04 (weekly presence on Sep 1, not same-day).
// P1: Pampanga, 1 day guard (+ a temporary +2 line).  T1: Tarlac, 1 day guard, closed since Sep 20 (termination date known).
const ledger = {
  n1: [idof({ counts: MON_FRI })],
  n2: [idof({ start_date: '2026-09-04' }), idof({ start_date: '2026-09-04', shift: 'ns' })],
  p1: [idof({}), idof({ counts: 2, post_type: 'temporary' })],
  t1: [idof({})],
}
// AS OF Sep 1: same-day posts NCR 1 / R3 2 / Combined 3 (day), weekly NCR 2 day + 1 night / R3 2 / Combined 4 day + 1 night;
// authorized man-hours NCR 12 / R3 24 / Combined 36.
const pastAuth = viewFor(
  [det('n1', 'NCR'), det('n2', 'NCR'), det('p1', 'Pampanga'), det('t1', 'Tarlac', { status: 'terminated' })], ledger, '2026-09-01', false,
  { closedOnById: new Map([['t1', '2026-09-20']]), undatedClosed: 2 },
)
// TODAY: same-day = weekly here — NCR 2 day + 1 night, R3 1 day; authorized man-hours NCR 36 / R3 12 / Combined 48.
const todayAuth = viewFor([det('n1', 'NCR'), det('n2', 'NCR'), det('p1', 'Pampanga')], { ...ledger, p1: [idof({})] }, '2026-10-06', true)

function renderClient(auth: AuthAsOfView, authAdjusted = false, canViewDetachments = false, opts: { dq?: DqItem[]; stores?: StoreRollup[] } = {}) {
  return render(
    <StoreShiftsClient
      summary={summary} stores={opts.stores ?? stores} dq={opts.dq ?? []} agg={agg} auth={auth} authAdjusted={authAdjusted} trend={trend}
      shiftCounts={{} as never} canEditMasterLists={false} canViewEmployees={false} canEditClients={false} canViewDetachments={canViewDetachments} fixContext={null}
    />,
  )
}
const card = (title: string) => within(screen.getByRole('heading', { name: title }).closest('[data-slot="card"]') as HTMLElement)
const combinedRow = (c: ReturnType<typeof card>) => within(c.getByText('Combined').closest('tr') as HTMLElement)

const redClassCount = (title: string) => (screen.getByRole('heading', { name: title }).closest('[data-slot="card"]') as HTMLElement).querySelectorAll('.text-red-600').length

describe('StoreShiftsClient — IDOF authorization as of', () => {
  it('a past date: the man-hours Authorized cell is the as-of ledger while the KPI tile stays today', () => {
    renderClient(pastAuth)
    // KPI tile = today's scheduled man-hours (220), untouched
    const tile = screen.getByText('Man-hours / day').closest('[data-slot="card"]') as HTMLElement
    expect(within(tile).getByText('220')).toBeTruthy()
    // man-hours table: Scheduled 220 (today) but Authorized 36 (permanent ledger on Sep 1), Δ +184
    const cells = combinedRow(card('Contracted man-hours / day')).getAllByRole('cell').map((c) => c.textContent)
    expect(cells.slice(0, 4)).toEqual(['Combined', '220', '36', '+184'])
    // KPI Net relievers stays today's 2
    expect(within(screen.getByText('Net relievers').closest('[data-slot="card"]') as HTMLElement).getByText('2')).toBeTruthy()
  })

  it('a past date: a region only the as-of cohort has (closed store in "Other") still gets a man-hours row, scheduled 0, and the rows sum to Combined', () => {
    const cohortAuth: AuthAsOfView = {
      ...pastAuth,
      authManHours: [
        { region: 'NCR', cell: cell(12) }, { region: 'Region 3', cell: cell(24) }, { region: 'Other', cell: cell(12) },
        { region: 'Combined', cell: cell(48) },
      ],
    }
    renderClient(cohortAuth)
    const body = combinedRow(card('Contracted man-hours / day')).getAllByRole('cell')[0].closest('tbody') as HTMLElement
    const rows = within(body).getAllByRole('row').map((r) => Array.from(r.querySelectorAll('td')).slice(0, 3).map((c) => c.textContent))
    expect(rows).toEqual([['NCR', '100', '12'], ['Region 3', '120', '24'], ['Other', '0', '12'], ['Combined', '220', '48']])
    const authSum = rows.filter((r) => r[0] !== 'Combined').reduce((n, r) => n + Number(r[2]), 0)
    expect(authSum).toBe(Number(rows.find((r) => r[0] === 'Combined')![2]))
  })

  it('a past date: relievers read the as-of view', () => {
    renderClient(pastAuth)
    const rv = card('Required relievers')
    const combined = pastAuth.relievers.find((r) => r.region === 'Combined')!.cell
    // 3 same-day day guards on 5:1 stores (n1, p1, t1) = 0.6 relievers; today's KPI figure is 2
    expect(combined.total).toBeCloseTo(0.6, 5)
    expect(combinedRow(rv).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Combined', '0.6', '0', '0.6'])
    expect(rv.getByText('5:1 · 4 stores · 0.6 relievers')).toBeTruthy() // all 4 cohort stores, closed-since t1 included
  })

  it('man-hours headers carry the shared labels; off-today the Δ cells are neutral, today they stay red', () => {
    const { unmount } = renderClient(pastAuth)
    let mh = card('Contracted man-hours / day')
    expect(mh.getByText('Scheduled (duty windows) (today)')).toBeTruthy()
    expect(mh.getByText('Authorized man-hrs (IDOF ledger)')).toBeTruthy()
    expect(mh.getByText('Sched. / week (today)')).toBeTruthy()
    // the Δ is a cross-date comparison — Combined's +184 is not red, and neither is anything else in the table
    expect(combinedRow(mh).getAllByRole('cell')[3].className).not.toContain('text-red-600')
    expect(redClassCount('Contracted man-hours / day')).toBe(0)
    unmount()
    renderClient(todayAuth)
    mh = card('Contracted man-hours / day')
    expect(mh.getByText('Scheduled (duty windows)')).toBeTruthy()
    expect(mh.queryByText('Scheduled (duty windows) (today)')).toBeNull()
    expect(mh.queryByText('Sched. / week (today)')).toBeNull()
    expect(combinedRow(mh).getAllByRole('cell').map((c) => c.textContent).slice(0, 4)).toEqual(['Combined', '220', '48', '+172'])
    expect(combinedRow(mh).getAllByRole('cell')[3].className).toContain('text-red-600')
  })

  it('scheduled == authorized: the Δ cell reads a muted 0 (not red) today and on a past date', () => {
    const balanced = (a: AuthAsOfView): AuthAsOfView => ({
      ...a,
      authManHours: [{ region: 'NCR', cell: cell(100) }, { region: 'Region 3', cell: cell(120) }, { region: 'Combined', cell: cell(220) }],
    })
    for (const a of [balanced(todayAuth), balanced(pastAuth)]) {
      const { unmount } = renderClient(a)
      const delta = combinedRow(card('Contracted man-hours / day')).getAllByRole('cell')[3]
      expect(delta.textContent).toBe('0')
      expect(delta.className).toContain('text-gray-500')
      expect(delta.className).not.toContain('text-red-600')
      expect(redClassCount('Contracted man-hours / day')).toBe(0)
      unmount()
    }
  })

  it('a past date: the man-hours hint uses the shared wording and the temporary note names what was left out', () => {
    renderClient(pastAuth)
    const mh = card('Contracted man-hours / day')
    expect(mh.getByText(/Authorized = permanent IDOF lines on Sep 1, 2026: guards × each line's hours/)).toBeTruthy()
    expect(pastAuth.temporary).toEqual({ augment: 2, reduce: 0, stores: 1 })
    const note = mh.getByText('Not included: +2 temporary augmentation (tenant-paid) · 1 store')
    expect(note.className).toContain('border-t')
  })

  it('no temporary lines → no "Not included" note', () => {
    renderClient(todayAuth)
    expect(todayAuth.temporary).toEqual({ augment: 0, reduce: 0, stores: 0 })
    expect(screen.queryByText(/Not included/)).toBeNull()
  })

  it("a past date: the Region 3 area sub-rows join today's Scheduled to the as-of cohort's Authorized by area (closed-since store included)", () => {
    renderClient(pastAuth)
    const mh = card('Contracted man-hours / day')
    fireEvent.click(mh.getByRole('button', { name: 'Expand Region 3 into areas' }))
    const subs = (area: string) => within(mh.getByText(new RegExp('↳ ' + area)).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    // Pampanga: 12 scheduled (store b's window today) vs 12 authorized; Tarlac closed since → authorized only
    expect(subs('Pampanga')).toEqual(['↳ Pampanga', '12', '12', '0', '84'])
    expect(subs('Tarlac')).toEqual(['↳ Tarlac', '0', '12', '-12', '0'])
    expect(redClassCount('Contracted man-hours / day')).toBe(0)
    // the Authorized column of the sub-rows sums to the Region 3 parent row (24)
    expect(within(mh.getByText('Region 3').closest('tr') as HTMLElement).getAllByRole('cell')[2].textContent).toBe('24')
  })

  it('a past date: the reconciliation IDOF columns are the WEEKLY presence, neutral, with the week wording; Scheduled stays today', () => {
    renderClient(pastAuth)
    const recon = card('Scheduled vs IDOF-authorized')
    const row = (label: string) => within(recon.getByText(label).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    // weekly presence (NCR 2 day + 1 night, R3 2 day, Combined 4 + 1) — not the same-day 1 / 2 / 3
    expect(row('Combined')).toEqual(['Combined', '2(4 IDOF)', '4', '0(1 IDOF)', '1'])
    expect(row('NCR')).toEqual(['NCR', '1(2 IDOF)', '2', '0(1 IDOF)', '1'])
    expect(row('Region 3')).toEqual(['Region 3', '1(2 IDOF)', '2', '0', '0'])
    const hint = within(screen.getByRole('heading', { name: 'Scheduled vs IDOF-authorized' }).parentElement as HTMLElement)
    expect(hint.getByText(/IDOF posts in the week of Sep 1, 2026\. A difference here compares two dates and is not a drift to fix\./)).toBeTruthy()
    // a mismatch exists, and it is NOT red
    const badge = combinedRow(recon).getByText('(4 IDOF)')
    expect(badge.className).toContain('text-gray-500')
    expect(redClassCount('Scheduled vs IDOF-authorized')).toBe(0)
    expect(recon.getByText('Sched. day (today)')).toBeTruthy()
  })

  it('today: the reconciliation keeps its red mismatch hint and the contractual-source wording', () => {
    renderClient(todayAuth)
    const recon = card('Scheduled vs IDOF-authorized')
    expect(combinedRow(recon).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Combined', '2(3 IDOF)', '3', '0(1 IDOF)', '1'])
    expect(combinedRow(recon).getByText('(3 IDOF)').className).toContain('text-red-600')
    // a matching row has no hint at all
    expect(within(recon.getByText('Region 3').closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Region 3', '1', '1', '0', '0'])
    const hint = within(screen.getByRole('heading', { name: 'Scheduled vs IDOF-authorized' }).parentElement as HTMLElement)
    expect(hint.getByText(/IDOF posts in the week of Oct 6, 2026 = a net-positive IDOF post on any day that week \(the contractual source\)\./)).toBeTruthy()
  })

  // Shift-count matrix, IDOF basis: Day / Night / Total are the SAME-DAY permanent posts (windows view is untouched).
  const idofBasis = () => fireEvent.click(screen.getByRole('button', { name: 'IDOF' }))
  const matrixRow = (label: string) => within(card('Shift count').getByText(label).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)

  it('a past date: the Shift-count IDOF basis shows the same-day posts (not the weekly ones) and names the date', () => {
    renderClient(pastAuth)
    idofBasis()
    expect(matrixRow('NCR')).toEqual(['NCR', '1', '0', '1'])
    expect(matrixRow('Region 3 (Central Luzon)')).toEqual(['Region 3 (Central Luzon)', '2', '0', '2'])
    expect(matrixRow('Combined')).toEqual(['Combined', '3', '0', '3'])
    expect(screen.getByText('IDOF posts on Sep 1, 2026 — permanent IDOF headcount on that day (no shift-length dimension). Click-to-filter is available on the Windows view.')).toBeTruthy()
  })

  it('today: the Shift-count IDOF basis shows today’s Day / Night / Total', () => {
    renderClient(todayAuth)
    idofBasis()
    expect(matrixRow('NCR')).toEqual(['NCR', '2', '1', '3'])
    expect(matrixRow('Combined')).toEqual(['Combined', '3', '1', '4'])
    expect(screen.getByText(/^IDOF posts on Oct 6, 2026 — permanent IDOF headcount on that day/)).toBeTruthy()
  })

  it('the relievers hint states the date; Scheduled figures say "(today)" and the bar explains the split', () => {
    renderClient(pastAuth)
    expect(screen.getByText(/ratio \(per store\)\. Authorized as of Sep 1, 2026\./)).toBeTruthy()
    expect(screen.getByText(/Authorized figures are the IDOF ledger on Sep 1, 2026; scheduled figures are today.s duty windows\. Covers stores active on Sep 1, 2026\./)).toBeTruthy()
  })

  it('a past date: the bar reports the closed-since stores, and links to Data Completeness only for a viewer who can open it', () => {
    const { unmount } = renderClient(pastAuth)
    expect(screen.getByText(/Includes 1 store closed since this date\. 2 closed stores have no termination date and are left out\./)).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Add termination dates' })).toBeNull()
    unmount()
    renderClient(pastAuth, false, true)
    expect(screen.getByRole('link', { name: 'Add termination dates' }).getAttribute('href'))
      .toBe('/dashboard/admin/clients/detachments/maintenance/data-completeness')
  })

  it('a past date: the bar says how many stores were left out for a recorded closed period', () => {
    renderClient({ ...pastAuth, closedPeriod: 2 })
    expect(screen.getByText(/2 stores were closed on that date \(they reopened later\) and are left out\./)).toBeTruthy()
  })

  it('today: captions say "as of today", plain headers, no explanatory note', () => {
    renderClient(todayAuth)
    expect(screen.getByText(/Authorized as of today \(Oct 6, 2026\)\./)).toBeTruthy()
    expect(screen.queryByText(/Scheduled \(duty windows\) \(today\)/)).toBeNull()
    expect(screen.queryByText(/scheduled figures are today/i)).toBeNull()
    expect(screen.queryByText(/closed since this date/)).toBeNull()
  })

  it('the Export PDF link carries asof only when it is not today', () => {
    const { unmount } = renderClient(pastAuth)
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).toContain('asof=2026-09-01')
    unmount()
    renderClient(todayAuth)
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).not.toContain('asof')
  })

  it('the print header names the authorization date', () => {
    const { container } = renderClient(pastAuth)
    expect(container.querySelector('.print\\:block')?.textContent).toContain('IDOF authorization as of Sep 1, 2026')
  })

  // Manhour Deviation links carry the Dashboard's trend range as the period (periodStart / periodEnd), the store as det,
  // and the page's uppercase shift. Every anchor is matched by exact href so a wrong store / range / shift fails.
  const mhdHrefs = () => screen.getAllByRole('link', { name: /Manhour Deviation/ }).map((a) => a.getAttribute('href'))
  const range = { periodStart: trend.range.from, periodEnd: trend.range.to }

  it('an expanded store row links to Manhour Deviation for that store and the trend range (single-shift: no DS/NS chips)', () => {
    renderClient(todayAuth)
    fireEvent.click(screen.getAllByText('Store a')[0])
    const expected = manhourDeviationHref('mcdonalds', { ...range, det: 'a' })
    expect(expected).toBe('/dashboard/reports/securityassistant/mcdonalds/manhour-deviation?periodStart=2026-09-07&periodEnd=2026-10-06&det=a')
    expect(mhdHrefs()).toContain(expected)
    expect(mhdHrefs().some((h) => h?.includes('shift='))).toBe(false)
    expect(screen.queryByRole('link', { name: 'DS' })).toBeNull()
  })

  it('the expanded store row labels its headcount from AUTH_LABELS (today, even off-today)', () => {
    renderClient(pastAuth)
    fireEvent.click(screen.getAllByText('Store a')[0])
    expect(screen.getAllByText(AUTH_LABELS.authorizedToday).length).toBeGreaterThan(0)
  })

  it('Export CSV carries an "Authorized today" column = today day + night headcount per store', async () => {
    const both = { ...store('a', 'NCR'), authDayToday: 2, authNightToday: 1 } as StoreRollup
    const created: Blob[] = []
    const url = URL as unknown as { createObjectURL: (b: Blob) => string; revokeObjectURL: (u: string) => void }
    const prev = { c: url.createObjectURL, r: url.revokeObjectURL }
    url.createObjectURL = (b: Blob) => { created.push(b); return 'blob:csv' }
    url.revokeObjectURL = () => {}
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      renderClient(pastAuth, false, false, { stores: [both, store('b', 'Region 3', 'Pampanga')] })
      fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
      expect(created).toHaveLength(1)
      const [header, rowA, rowB] = (await created[0].text()).split('\r\n')
      const cols = header.split(',')
      expect(cols).toContain(AUTH_LABELS.authorizedTodayCsv)
      const at = cols.indexOf(AUTH_LABELS.authorizedTodayCsv)
      expect(rowA.split(',')[at]).toBe('3') // 2 day + 1 night
      expect(rowB.split(',')[at]).toBe('1')
    } finally {
      click.mockRestore()
      url.createObjectURL = prev.c
      url.revokeObjectURL = prev.r
    }
  })

  it('a two-shift store gets DS and NS chips carrying the uppercase shift', () => {
    const both = { ...store('a', 'NCR'), nightHours: 12, nightWindow: '18:00-06:00', hasNightPostIdof: true } as StoreRollup
    renderClient(todayAuth, false, false, { stores: [both, store('b', 'Region 3', 'Pampanga')] })
    fireEvent.click(screen.getAllByText('Store a')[0])
    expect(screen.getAllByRole('link', { name: 'DS' })[0].getAttribute('href')).toBe(manhourDeviationHref('mcdonalds', { ...range, det: 'a', shift: 'day' }))
    expect(screen.getAllByRole('link', { name: 'NS' })[0].getAttribute('href')).toBe(manhourDeviationHref('mcdonalds', { ...range, det: 'a', shift: 'night' }))
    expect(screen.getAllByRole('link', { name: 'NS' })[0].getAttribute('href')).toContain('shift=NS')
  })

  it('the footnote link carries the period only; an hours_drift DQ item links its store + shift, other kinds do not', () => {
    const dq: DqItem[] = [
      { detId: 'a', store: 'Store a', region: 'NCR', shift: 'night', kind: 'hours_drift', detail: 'Night window 10h ≠ authorized IDOF 12h', saRefs: [] },
      { detId: 'b', store: 'Store b', region: 'Region 3', shift: 'day', kind: 'window_no_idof', detail: 'Window but no IDOF', saRefs: [] },
    ]
    renderClient(todayAuth, false, false, { dq })
    expect(mhdHrefs()).toContain(manhourDeviationHref('mcdonalds', range))
    const drift = manhourDeviationHref('mcdonalds', { ...range, det: 'a', shift: 'night' })
    expect(mhdHrefs().filter((h) => h === drift)).toHaveLength(1)
    // only the hours_drift item adds a per-store link: footnote + that one = 2 anchors, none for store b
    expect(mhdHrefs()).toHaveLength(2)
  })

  it('the date bar sits on the page and reports the server adjustment', () => {
    renderClient(pastAuth, true)
    expect(screen.getByText('IDOF authorization as of')).toBeTruthy()
    expect(screen.getByText(/invalid or in the future/)).toBeTruthy()
  })
})
