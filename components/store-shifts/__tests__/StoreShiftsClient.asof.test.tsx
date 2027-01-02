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
import DashboardHeading from '../DashboardHeading'
import { territoriesHref } from '@/lib/sa-territories/dashboard-links'
import { TERRITORY_CLIENTS } from '@/lib/sa-territories/clients'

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
const combinedRow = (c: ReturnType<typeof card>) => within(c.getByText('All regions').closest('tr') as HTMLElement)
// Cells after the row heading: day sched / auth, night sched / auth, man-hours sched / auth / difference / week, relievers, unfilled.
const cells = (tr: HTMLElement) => Array.from(tr.querySelectorAll('td'))
const texts = (tr: HTMLElement) => cells(tr).map((c) => c.textContent)
const rowOf = (label: string) => card('By region').getByText(label).closest('tr') as HTMLElement
const allRegions = () => rowOf('All regions')
const open = (label: string) => fireEvent.click(card('By region').getByRole('button', { name: label }))

const redClassCount = (title: string) => (screen.getByRole('heading', { name: title }).closest('[data-slot="card"]') as HTMLElement).querySelectorAll('.text-red-600').length

describe('StoreShiftsClient — IDOF authorization as of', () => {
  it('a past date: the man-hours Authorized cell is the as-of ledger while the tiles stay today', () => {
    renderClient(pastAuth)
    const tile = screen.getByText('Man-hours / day').closest('[data-slot="card"]') as HTMLElement
    expect(within(tile).getByText('220')).toBeTruthy()
    // Scheduled 220 (today), Authorized 36 (permanent ledger on Sep 1), difference +184
    expect(texts(allRegions()).slice(4, 7)).toEqual(['220', '36', '+184 (does not match)'])
    expect(within(screen.getByText('Net relievers').closest('[data-slot="card"]') as HTMLElement).getByText('2')).toBeTruthy()
  })

  it('a past date: a region only the as-of cohort has (closed store in "Other") still gets a row, scheduled 0, and the rows sum to All regions', () => {
    const cohortAuth: AuthAsOfView = {
      ...pastAuth,
      authManHours: [
        { region: 'NCR', cell: cell(12) }, { region: 'Region 3', cell: cell(24) }, { region: 'Other', cell: cell(12) },
        { region: 'Combined', cell: cell(48) },
      ],
    }
    renderClient(cohortAuth)
    const body = allRegions().closest('tbody') as HTMLElement
    const authorized = Array.from(body.querySelectorAll('tr')).map((r) => Number(cells(r as HTMLElement)[5].textContent))
    expect(texts(rowOf('Other')).slice(4, 6)).toEqual(['0', '12'])
    expect(authorized.slice(0, -1).reduce((a, b) => a + b, 0)).toBe(authorized.at(-1))
  })

  // Print while the skeleton (or an analytics error) is showing prints the app chrome: there is no report to isolate.
  it('Print works only while the report is on the page', () => {
    render(<DashboardHeading client="mcdonalds" today="2026-10-06" asOf="2026-10-06" />)
    const print = screen.getByRole('button', { name: 'Print' })
    expect(print.hasAttribute('disabled')).toBe(true)
    const report = renderClient(todayAuth)
    expect(print.hasAttribute('disabled')).toBe(false)
    report.unmount()
    expect(print.hasAttribute('disabled')).toBe(true)
  })

  // Territories reads a region no store of today's has as "All": a link on a closed area would open every store.
  it('an area only the as-of cohort has is plain text; an area with a store today still links', () => {
    renderClient(pastAuth)
    open('Region 3 (Central Luzon)')
    expect(within(rowOf('Pampanga')).getByRole('link', { name: 'Pampanga' }).getAttribute('href')).toContain('region=Pampanga')
    expect(within(rowOf('Tarlac')).queryByRole('link')).toBeNull()
  })

  it('a past date: relievers read the as-of view, split by day and night in the opened row', () => {
    renderClient(pastAuth)
    const combined = pastAuth.relievers.find((r) => r.region === 'Combined')!.cell
    // 3 same-day day guards on 5:1 stores (n1, p1, t1) = 0.6 relievers; today's tile figure is 2
    expect(combined.total).toBeCloseTo(0.6, 5)
    expect(texts(allRegions())[8]).toBe('0.6')
    open('All regions')
    expect(screen.getByText('Relievers: Day 0.6 · Night 0')).toBeTruthy()
    expect(screen.getByText('5:1 · 4 stores · 0.6 relievers')).toBeTruthy() // all 4 cohort stores, closed-since t1 included
  })

  it('off-today the headers say "(today)" and differences are bold but not red; today they are red', () => {
    const { unmount } = renderClient(pastAuth)
    expect(card('By region').getByText('Scheduled a day (today)')).toBeTruthy()
    expect(card('By region').getByText('Scheduled a week (today)')).toBeTruthy()
    expect(cells(allRegions())[6].className).toContain('font-bold')
    expect(cells(allRegions())[6].className).not.toContain('text-red-600')
    unmount()
    renderClient(todayAuth)
    expect(card('By region').getByText('Scheduled a day')).toBeTruthy()
    expect(card('By region').queryByText('Scheduled a day (today)')).toBeNull()
    expect(cells(allRegions())[6].className).toContain('text-red-600')
  })

  it('scheduled == authorized: the difference reads a muted 0, not bold, today and on a past date', () => {
    const balanced = (a: AuthAsOfView): AuthAsOfView => ({
      ...a,
      authManHours: [{ region: 'NCR', cell: cell(100) }, { region: 'Region 3', cell: cell(120) }, { region: 'Combined', cell: cell(220) }],
    })
    for (const a of [balanced(todayAuth), balanced(pastAuth)]) {
      const { unmount } = renderClient(a)
      const delta = cells(allRegions())[6]
      expect(delta.textContent).toBe('0')
      expect(delta.className).toContain('text-gray-500')
      expect(delta.className).not.toContain('font-bold')
      unmount()
    }
  })

  it('a past date: the man-hours hint uses the shared wording and the temporary note names what was left out', () => {
    renderClient(pastAuth)
    expect(screen.getByText(/Authorized = permanent IDOF lines on Sep 1, 2026: guards × each line's hours/)).toBeTruthy()
    expect(pastAuth.temporary).toEqual({ augment: 2, reduce: 0, stores: 1 })
    expect(screen.getByText('Not included: +2 temporary augmentation (tenant-paid) · 1 store')).toBeTruthy()
  })

  it('no temporary lines → no "Not included" note', () => {
    renderClient(todayAuth)
    expect(todayAuth.temporary).toEqual({ augment: 0, reduce: 0, stores: 0 })
    expect(screen.queryByText(/Not included/)).toBeNull()
  })

  it("a past date: an opened region's areas join today's Scheduled to the as-of cohort's Authorized (closed-since store included)", () => {
    renderClient(pastAuth)
    open('Region 3 (Central Luzon)')
    // Pampanga: 12 scheduled (store b's window today) vs 12 authorized; Tarlac closed since → authorized only, no posts
    expect(texts(rowOf('Pampanga')).slice(4, 8)).toEqual(['12', '12', '0', '84'])
    expect(texts(rowOf('Tarlac')).slice(0, 8)).toEqual(['—', '—', '—', '—', '0', '12', '-12 (does not match)', '0'])
    expect(texts(rowOf('Region 3 (Central Luzon)'))[5]).toBe('24')
  })

  it('a past date: the Authorized post columns are the WEEKLY presence, bold and neutral, with the week wording', () => {
    renderClient(pastAuth)
    // weekly presence (NCR 2 day + 1 night, R3 2 day, All 4 + 1) — not the same-day 1 / 2 / 3
    expect(texts(allRegions()).slice(0, 4).map((t) => t!.replace(' (does not match scheduled)', ''))).toEqual(['2', '4', '0', '1'])
    expect(texts(rowOf('NCR')).slice(0, 4).map((t) => t!.replace(' (does not match scheduled)', ''))).toEqual(['1', '2', '0', '1'])
    expect(cells(allRegions())[1].className).toContain('font-bold')
    expect(cells(allRegions())[1].className).not.toContain('text-danger-fg')
    expect(screen.getByText(/IDOF posts in the week of Sep 1, 2026\. A difference here compares two dates and is not a drift to fix\./)).toBeTruthy()
  })

  it('today: a post mismatch is red, a match is plain, with the contractual-source wording', () => {
    renderClient(todayAuth)
    expect(cells(allRegions())[1].textContent).toBe('3 (does not match scheduled)')
    expect(cells(allRegions())[1].className).toContain('text-danger-fg')
    expect(cells(rowOf('Region 3 (Central Luzon)'))[1].className).not.toContain('font-bold')
    expect(screen.getByText(/IDOF posts in the week of Oct 6, 2026 = a net-positive IDOF post on any day that week \(the contractual source\)\./)).toBeTruthy()
  })

  it('the opened All regions row shows the posts ON the as-of day (not the weekly ones) and names the date', () => {
    renderClient(pastAuth)
    open('All regions')
    expect(screen.getByText('IDOF posts on Sep 1, 2026: Day 3 · Night 0 · Total 3')).toBeTruthy()
  })

  // A wrong key in the address opens Territories unfiltered, or on other stores than the count just clicked.
  it('a shift-length count links to Territories on that region, shift and length; a 0 is plain text', () => {
    renderClient(todayAuth)
    open('NCR')
    const href = card('By region').getByRole('link', { name: '1 day posts of 12 hours in NCR: open on Territories' }).getAttribute('href')
    expect(href).toBe(territoriesHref(TERRITORY_CLIENTS.mcdo, { region: { kind: 'value', value: 'NCR' }, shift: 'day', hours: 12 }, trend.range))
    expect(href).toContain('region=NCR')
    expect(href).toContain('shift=day')
    expect(href).toContain('hrs=12')
    expect(card('By region').queryByRole('link', { name: /night posts/ })).toBeNull()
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
    expect(screen.queryByText(/Scheduled a day \(today\)/)).toBeNull()
    expect(screen.queryByText(/scheduled figures are today/i)).toBeNull()
    expect(screen.queryByText(/closed since this date/)).toBeNull()
  })

  // The PDF link moved to the page heading: a lost `asof` would export today's authorization under a past date's screen.
  it('the Export PDF link carries asof only when it is not today', () => {
    const base = '/dashboard/reports/securityassistant/mcdonalds'
    const { unmount } = render(<DashboardHeading client="mcdonalds" today="2026-10-06" asOf="2026-09-01" />)
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).toBe(`${base}/store-shifts/pdf?asof=2026-09-01`)
    unmount()
    render(<DashboardHeading client="mcdonalds" today="2026-10-06" asOf="2026-10-06" />)
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).toBe(`${base}/store-shifts/pdf`)
  })

  it('the print header names the authorization date', () => {
    const { container } = renderClient(pastAuth)
    expect(container.querySelector('.print\\:block')?.textContent).toContain('IDOF authorization as of Sep 1, 2026')
  })

  // Manhour Deviation links carry the Dashboard's trend range as the period, the store as det, and the uppercase shift. Every anchor is matched by exact href so a wrong store / range / shift fails.
  const mhdHrefs = () => screen.getAllByRole('link', { name: /Manhour Deviation/ }).map((a) => a.getAttribute('href'))
  const range = { periodStart: trend.range.from, periodEnd: trend.range.to }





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
