import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import PsStoreShiftsClient from '../PsStoreShiftsClient'
import DashboardHeading from '../DashboardHeading'
import { buildAuthView, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import type { DqItem, ManpowerAgg, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { manhourDeviationHref } from '@/lib/store-shifts/manhour-deviation-href'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/d',
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))
vi.mock('@/components/dashboard/charts/HealthBarChart', () => ({ HealthBarChart: () => null }))
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))
// Only the dialog itself is stubbed (it is not under test); the rest of the module (controller hook, undo button, fillableSites) is real.
vi.mock('@/components/reports/BackfillWindowsDialog', async (orig) => ({ ...(await orig<object>()), default: () => null }))

const cell = (total: number) => ({ day: total, night: 0, total })
const rel = (total: number) => ({ ds: total, ns: 0, total })

// TODAY: 6 authorized posts, 72 authorized man-hours, 1.2 relievers
const agg = {
  manHours: [{ region: 'NCR', cell: cell(12) }, { region: 'Combined', cell: cell(12) }],
  manHoursTotal: 12,
  authManHours: [{ region: 'NCR', cell: cell(72) }, { region: 'Combined', cell: cell(72) }],
  authManHoursTotal: 72,
  relievers: [{ region: 'Combined', cell: rel(1.2) }], relieverTotal: 1.2, relieverByRatio: [{ ratio: '5:1', stores: 1, reliever: 1.2 }],
  slotsTotal: 6, slotsFilled: 5, vacancies: 1, idofPosts: [],
} as unknown as ManpowerAgg

const store: StoreRollup = {
  id: 'a', name: 'PS MOA', city: 'Pasay', region: 'NCR', area: 'NCR', saRefs: [], franchiseOwner: null, relieverRatio: '5:1',
  brand: 'Planet Sports', basis: 'window', dayHours: 12, nightHours: null, dayWindow: '08:00-20:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' },
  hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 6, authNightToday: 0, dayDrift: true, nightDrift: false,
  netRelieverDs: 1.2, netRelieverNs: 0, netRelieverTotal: 1.2, authManHoursDay: 72, authManHoursNight: 0,
  slotsTotal: 6, slotsFilled: 5, vacancies: 1, guards: [],
} as StoreRollup

const mkMatrix = (n: number): BrandMatrix => ({
  areas: ['NCR'], rows: [{ brand: 'Planet Sports', cells: { NCR: n }, total: n, siteCount: 1 }],
  areaTotals: { NCR: n }, grandTotal: n, totalSites: 1,
})
const trend: DashboardTrend = {
  range: { from: '2026-09-07', to: '2026-10-06' }, today: '2026-10-06', earliest: '2026-09-01', adjusted: false,
  clampedToEarliest: false, points: [], live: [],
}
const todayAuth = buildAuthView({ rollup: { agg, perStore: [store] }, idofsByDet: new Map(), asOf: '2026-10-06', isToday: true })
// AS OF Sep 1: 2 authorized posts, 24 man-hours, 0.4 relievers, store a authorized 2
const pastAuth: AuthAsOfView = {
  ...todayAuth, asOf: '2026-09-01', isToday: false,
  authManHours: [{ region: 'NCR', cell: cell(24) }, { region: 'Combined', cell: cell(24) }],
  relievers: [{ region: 'Combined', cell: rel(0.4) }], relieverTotal: 0.4, relieverByRatio: [{ ratio: '5:1', stores: 1, reliever: 0.4 }],
  stores: todayAuth.stores.map((s) => (s.id === 'a' ? { ...s, authDayToday: 2, authManHoursDay: 24 } : s)),
  closedSince: 1, undatedClosed: 2,
  temporary: { augment: 3, reduce: 1, stores: 2 },
}

function renderClient(auth: AuthAsOfView, authMatrix: BrandMatrix, authAdjusted = false, dq: DqItem[] = [], rows: StoreRollup[] = [store]) {
  return render(
    <PsStoreShiftsClient
      stores={rows} dq={dq} agg={agg} matrix={mkMatrix(6)} authMatrix={authMatrix} auth={auth} authAdjusted={authAdjusted}
      kpis={{ distinctStores: 1 }} trend={trend} shiftCounts={{} as never} canEditMasterLists={false} canViewEmployees={false} canEditClients={false} canViewDetachments={false} fixContext={null}
    />,
  )
}
const card = (title: string) => within(screen.getByRole('heading', { name: title }).closest('[data-slot="card"]') as HTMLElement)
// Cells after the row heading: man-hours sched / auth / difference, relievers, unfilled.
const areaCells = (label = 'All areas') => Array.from((card('By area').getByText(label).closest('tr') as HTMLElement).querySelectorAll('td'))
const windowedRow = () => {
  fireEvent.click(card('By area').getByRole('button', { name: 'NCR' }))
  return card('By area').getByText('PS MOA').closest('tr') as HTMLElement
}

describe('PsStoreShiftsClient — IDOF authorization as of', () => {
  it('a past date: Brand × Area shows the as-of total while the KPI tile + staffing gap stay today', () => {
    renderClient(pastAuth, mkMatrix(2))
    // table footer "All brands" row: as-of 2
    const foot = within(card('Brand × Area').getByText('All brands').closest('tr') as HTMLElement)
    expect(foot.getAllByRole('cell').map((c) => c.textContent)).toEqual(['All brands', '2', '2', '1'])
    // the sites column names its date off-today (the cohort is that day's stores, not today's)
    expect(within(card('Brand × Area').getByText('Brand').closest('tr') as HTMLElement).getByText('Sites on Sep 1, 2026')).toBeTruthy()
    // KPI tile "Authorized posts" = today's 6
    expect(within(screen.getByText('Authorized posts').closest('[data-slot="card"]') as HTMLElement).getByText('6')).toBeTruthy()
    // staffing headline = today's 6 posts + 1.2 relievers
    expect(screen.getByText('Staffing requirement').closest('div')!.textContent).toContain('6 posts')
  })

  // A report that does not announce itself would leave Print off for good on this Dashboard.
  it('turns the heading Print button on', () => {
    render(<DashboardHeading client="planet-sports" today="2026-10-06" asOf="2026-10-06" />)
    const print = screen.getByRole('button', { name: 'Print' })
    expect(print.hasAttribute('disabled')).toBe(true)
    renderClient(todayAuth, mkMatrix(6))
    expect(print.hasAttribute('disabled')).toBe(false)
  })

  // Territories reads an area or brand no store of today's has as "All": such a cell's link would open unrelated stores.
  it('a Brand × Area cell with no store today is plain text, not a link', () => {
    const authMatrix: BrandMatrix = {
      areas: ['NCR', 'Davao'],
      rows: [
        { brand: 'Planet Sports', cells: { NCR: 2, Davao: 3 }, total: 5, siteCount: 2 },
        { brand: 'Closed Brand', cells: { NCR: 4 }, total: 4, siteCount: 1 },
      ],
      areaTotals: { NCR: 6, Davao: 3 }, grandTotal: 9, totalSites: 3,
    }
    renderClient(pastAuth, authMatrix)
    const links = card('Brand × Area').getAllByRole('link').map((a) => a.getAttribute('aria-label'))
    expect(links).toEqual(['Open Planet Sports in NCR on Territories'])
    const closed = card('Brand × Area').getByText('Closed Brand').closest('tr') as HTMLElement
    expect(within(closed).getByText('4', { selector: 'td:nth-child(2)' })).toBeTruthy()
  })

  it('a past date: man-hours Authorized + difference, relievers and ratio badges are the as-of numbers', () => {
    renderClient(pastAuth, mkMatrix(2))
    expect(areaCells().slice(0, 4).map((c) => c.textContent)).toEqual(['12', '24', '-12 (does not match)', '0.4'])
    // two dates compared is not a drift: never red off-today
    expect(areaCells()[2].className).not.toContain('text-red-600')
    expect(screen.getByText('5:1: 1 sites → 0.4 relievers')).toBeTruthy()
  })

  it('scheduled == authorized: the difference reads a muted 0 (not red, not a dash) today and on a past date', () => {
    const balanced = (a: AuthAsOfView): AuthAsOfView => ({
      ...a, authManHours: [{ region: 'NCR', cell: cell(12) }, { region: 'Combined', cell: cell(12) }],
    })
    for (const a of [balanced(todayAuth), balanced(pastAuth)]) {
      const { unmount } = renderClient(a, mkMatrix(2))
      expect(areaCells()[2].textContent).toBe('0')
      expect(areaCells()[2].className).toContain('text-gray-500')
      unmount()
    }
  })

  it('a past date: an area only the as-of cohort has still gets a row, scheduled 0, and the rows sum to All areas', () => {
    const cohortAuth: AuthAsOfView = {
      ...pastAuth,
      authManHours: [{ region: 'NCR', cell: cell(24) }, { region: 'Other', cell: cell(12) }, { region: 'Combined', cell: cell(36) }],
    }
    renderClient(cohortAuth, mkMatrix(2))
    expect(areaCells('Other').slice(0, 2).map((c) => c.textContent)).toEqual(['0', '12'])
    expect(Number(areaCells('NCR')[1].textContent) + Number(areaCells('Other')[1].textContent)).toBe(Number(areaCells()[1].textContent))
  })

  it('a past date: the windowed store shows the as-of count, with the today-only drift colour off', () => {
    renderClient(pastAuth, mkMatrix(2))
    const authCell = within(windowedRow()).getAllByRole('cell')[3]
    expect(authCell.textContent).toBe('2')
    expect(authCell.className).not.toContain('text-danger-fg')
  })

  it('today: the same drifted store IS coloured red, with today’s count', () => {
    renderClient(todayAuth, mkMatrix(6))
    const authCell = within(windowedRow()).getAllByRole('cell')[3]
    expect(authCell.textContent).toBe('6 (hours differ from IDOF)')
    expect(authCell.className).toContain('text-danger-fg')
  })

  it('captions state the date; Scheduled headers say "(today)" with the explanatory note', () => {
    renderClient(pastAuth, mkMatrix(2))
    expect(screen.getByText('Authorized posts as of Sep 1, 2026 per brand and area. A cell opens those stores on Territories.')).toBeTruthy()
    expect(card('By area').getByText('Scheduled a day (today)')).toBeTruthy()
    windowedRow()
    expect(card('By area').getByText('Window hrs (today)')).toBeTruthy()
    expect(screen.getByText(/Authorized figures are the IDOF ledger on Sep 1, 2026; scheduled figures are today.s duty windows/)).toBeTruthy()
  })

  it('today: captions say "as of today", no explanatory note, plain headers, red difference', () => {
    renderClient(todayAuth, mkMatrix(6))
    expect(screen.getByText('Authorized posts as of today (Oct 6, 2026) per brand and area. A cell opens those stores on Territories.')).toBeTruthy()
    expect(card('By area').getByText('Scheduled a day')).toBeTruthy()
    expect(screen.queryByText(/scheduled figures are today/i)).toBeNull()
    expect(areaCells()[2].className).toContain('text-red-600')
    expect(within(card('Brand × Area').getByText('Brand').closest('tr') as HTMLElement).getByText('Sites')).toBeTruthy()
  })

  it('the print header names the date', () => {
    const { container } = renderClient(pastAuth, mkMatrix(2))
    expect(container.querySelector('.print\\:block')?.textContent).toContain('IDOF authorization as of Sep 1, 2026')
  })

  // The printed list's Authorized figure is TODAY's headcount; its header must not claim the as-of date.
  const printHeaders = (c: HTMLElement) => Array.from(c.querySelectorAll('.store-print th')).map((th) => th.textContent)
  it('the printed store list labels its headcount "(today)" only when the as-of date is another day', () => {
    const { container, unmount } = renderClient(pastAuth, mkMatrix(2))
    expect(printHeaders(container)).toContain('Authorized (permanent IDOF) (today)')
    unmount()
    expect(printHeaders(renderClient(todayAuth, mkMatrix(6)).container)).toContain('Authorized (permanent IDOF)')
  })

  it('the KPI tile and the windowed-sites header say "permanent IDOF" and carry the headcount tooltip', () => {
    renderClient(todayAuth, mkMatrix(6))
    expect(screen.getByText('permanent IDOF · guards / weekday')).toBeTruthy()
    const tip = "Permanent IDOF only. Manpower's 'Required Guards' also counts temporary IDOFs."
    expect(screen.getByText('Authorized posts').closest(`[title="${tip}"]`)).not.toBeNull()
    windowedRow()
    expect(card('By area').getByText('Authorized (permanent IDOF)').getAttribute('title')).toBe(tip)
  })

  it('the temporary-IDOF note renders under the By area table when set, and not when there are none', () => {
    const { unmount } = renderClient(pastAuth, mkMatrix(2))
    expect(card('By area').getByText('Not included: +3 temporary augmentation (tenant-paid) · −1 temporary reduction · 2 stores')).toBeTruthy()
    unmount()
    renderClient({ ...pastAuth, temporary: { augment: 0, reduce: 0, stores: 0 } }, mkMatrix(2))
    expect(screen.queryByText(/Not included:/)).toBeNull()
  })

  it('the as-of bar and the Brand × Area footnote state the closed-store counts (off-today only)', () => {
    const { unmount } = renderClient(pastAuth, mkMatrix(2))
    const fixed = 'Includes 1 store closed since this date. 2 closed stores have no termination date and are left out.'
    const hits = screen.getAllByText(fixed)
    expect(hits).toHaveLength(2) // AuthAsOfBar line + Brand × Area footnote
    expect(card('Brand × Area').getByText(fixed)).toBeTruthy()
    expect(screen.getByText(/Cells count permanent IDOF headcount as of Sep 1, 2026/)).toBeTruthy()
    unmount()
    // today the cohort is today's own stores: even if counts were present, nothing is 'closed since'
    renderClient({ ...todayAuth, closedSince: 1, undatedClosed: 1 }, mkMatrix(6))
    expect(screen.queryByText(/closed since this date/)).toBeNull()
  })

  it('the closed-period line shows on the bar and the Brand × Area footnote', () => {
    renderClient({ ...pastAuth, closedPeriod: 1 }, mkMatrix(2))
    const line = '1 store was closed on that date (it reopened later) and is left out.'
    expect(screen.getAllByText(new RegExp(line.replace(/[()]/g, '\\$&'))).length).toBeGreaterThanOrEqual(2)
  })

  it('the relievers hint and staffing footnote use the permanent wording', () => {
    renderClient(pastAuth, mkMatrix(2))
    expect(screen.getByText('Net Required Reliever = daily authorized regular (permanent) ÷ work-rest ratio (per store). Authorized as of Sep 1, 2026.')).toBeTruthy()
    expect(screen.getByText('Relievers = daily authorized regular (permanent) ÷ work-rest ratio (per store); deployed = filled roster slots.')).toBeTruthy()
  })



  it('an hours_drift DQ item links its store + shift into Manhour Deviation; other kinds do not', () => {
    const dq: DqItem[] = [
      { detId: 'a', store: 'PS MOA', region: 'NCR', shift: 'day', kind: 'hours_drift', detail: 'Day window 12h ≠ authorized IDOF 8h', saRefs: [] },
      { detId: 'b', store: 'PS Store 149', region: 'NCR', shift: 'day', kind: 'window_no_idof', detail: 'Window but no IDOF', saRefs: [] },
    ]
    renderClient(todayAuth, mkMatrix(6), false, dq)
    const hrefs = screen.getAllByRole('link', { name: /Manhour Deviation/ }).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual([manhourDeviationHref('planet-sports', { periodStart: trend.range.from, periodEnd: trend.range.to, det: 'a', shift: 'day' })])
  })

  it('the trend region select reads "All areas"', () => {
    const t: DashboardTrend = {
      ...trend,
      points: ['2026-10-05', '2026-10-06'].flatMap((date) => ['Combined', 'NCR'].map((region) => ({ date, region }))) as never,
    }
    render(
      <PsStoreShiftsClient
        stores={[store]} dq={[]} agg={agg} matrix={mkMatrix(6)} authMatrix={mkMatrix(6)} auth={todayAuth} authAdjusted={false}
        kpis={{ distinctStores: 1 }} trend={t} shiftCounts={{} as never} canEditMasterLists={false} canViewEmployees={false} canEditClients={false} canViewDetachments={false} fixContext={null}
      />,
    )
    const options = Array.from((screen.getByLabelText('Trend region') as HTMLSelectElement).options).map((o) => o.textContent)
    expect(options[0]).toBe('All areas')
  })
})
