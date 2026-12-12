import { describe, it, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import PsStoreShiftsClient from '../PsStoreShiftsClient'
import { buildAuthView, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import type { DqItem, ManpowerAgg, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { manhourDeviationHref } from '@/lib/store-shifts/manhour-deviation-href'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'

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

  it('a past date: man-hours Authorized + Δ, relievers and ratio badges are the as-of numbers', () => {
    renderClient(pastAuth, mkMatrix(2))
    const mh = within(card('Contracted man-hours / day').getByText('Combined').closest('tr') as HTMLElement)
    expect(mh.getAllByRole('cell').map((c) => c.textContent)).toEqual(['Combined', '12', '24', '-12'])
    // cross-date Δ is a comparison of two dates, not a drift: never red off-today
    expect(mh.getAllByRole('cell')[3].className).not.toContain('text-red-600')
    expect(within(card('Required relievers').getByText('Combined').closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Combined', '0.4'])
    expect(card('Required relievers').getByText('5:1: 1 sites → 0.4 relievers')).toBeTruthy()
  })

  it('scheduled == authorized: the man-hours Δ cell reads a muted 0 (not red, not a dash) today and on a past date', () => {
    const balanced = (a: AuthAsOfView): AuthAsOfView => ({
      ...a, authManHours: [{ region: 'NCR', cell: cell(12) }, { region: 'Combined', cell: cell(12) }],
    })
    for (const a of [balanced(todayAuth), balanced(pastAuth)]) {
      const { unmount } = renderClient(a, mkMatrix(2))
      const delta = within(card('Contracted man-hours / day').getByText('Combined').closest('tr') as HTMLElement).getAllByRole('cell')[3]
      expect(delta.textContent).toBe('0')
      expect(delta.className).toContain('text-gray-500')
      expect(delta.className).not.toContain('text-red-600')
      unmount()
    }
  })

  it('a past date: a region only the as-of cohort has (closed store in "Other") still gets a man-hours row, scheduled 0, and the rows sum to Combined', () => {
    const cohortAuth: AuthAsOfView = {
      ...pastAuth,
      authManHours: [{ region: 'NCR', cell: cell(24) }, { region: 'Other', cell: cell(12) }, { region: 'Combined', cell: cell(36) }],
    }
    renderClient(cohortAuth, mkMatrix(2))
    const body = card('Contracted man-hours / day').getByText('Combined').closest('tbody') as HTMLElement
    const rows = within(body).getAllByRole('row').map((r) => Array.from(r.querySelectorAll('td')).map((c) => c.textContent))
    expect(rows).toEqual([
      ['NCR', '12', '24', '-12'],
      ['Other', '0', '12', '-12'],
      ['Combined', '12', '36', '-24'],
    ])
    const authSum = rows.filter((r) => r[0] !== 'Combined').reduce((n, r) => n + Number(r[2]), 0)
    expect(authSum).toBe(Number(rows.find((r) => r[0] === 'Combined')![2]))
  })

  it('a past date: the recon Authorized column is the as-of count and the red drift colour (a today-only DQ flag) is off', () => {
    renderClient(pastAuth, mkMatrix(2))
    const row = card('Scheduled vs IDOF-authorized').getByText('PS MOA').closest('tr') as HTMLElement
    const authCell = within(row).getAllByRole('cell')[4]
    expect(authCell.textContent).toBe('2')
    expect(authCell.className).not.toContain('text-red-600')
  })

  it('today: the same drifted store IS coloured red, with today’s count', () => {
    renderClient(todayAuth, mkMatrix(6))
    const row = card('Scheduled vs IDOF-authorized').getByText('PS MOA').closest('tr') as HTMLElement
    const authCell = within(row).getAllByRole('cell')[4]
    expect(authCell.textContent).toBe('6')
    expect(authCell.className).toContain('text-red-600')
  })

  it('captions state the date; Scheduled headers say "(today)" with the explanatory note', () => {
    renderClient(pastAuth, mkMatrix(2))
    expect(screen.getByText('Authorized posts as of Sep 1, 2026 per brand and area. Click a cell to filter the store list below.')).toBeTruthy()
    expect(card('Contracted man-hours / day').getByText('Scheduled (duty windows) (today)')).toBeTruthy()
    expect(card('Contracted man-hours / day').getByText('Authorized man-hrs (IDOF ledger)')).toBeTruthy()
    expect(card('Scheduled vs IDOF-authorized').getByText('Window hrs (today)')).toBeTruthy()
    expect(screen.getByText(/Authorized figures are the IDOF ledger on Sep 1, 2026; scheduled figures are today.s duty windows/)).toBeTruthy()
  })

  it('today: captions say "as of today", no explanatory note, plain headers', () => {
    renderClient(todayAuth, mkMatrix(6))
    expect(screen.getByText('Authorized posts as of today (Oct 6, 2026) per brand and area. Click a cell to filter the store list below.')).toBeTruthy()
    expect(card('Contracted man-hours / day').getByText('Scheduled (duty windows)')).toBeTruthy()
    expect(screen.queryByText(/scheduled figures are today/i)).toBeNull()
    // today: the Δ IS a real drift, so it is red
    const mh = within(card('Contracted man-hours / day').getByText('Combined').closest('tr') as HTMLElement)
    expect(mh.getAllByRole('cell')[3].className).toContain('text-red-600')
    expect(within(card('Brand × Area').getByText('Brand').closest('tr') as HTMLElement).getByText('Sites')).toBeTruthy()
  })

  it('the Export PDF link carries asof only when it is not today; the print header names the date', () => {
    const { container, unmount } = renderClient(pastAuth, mkMatrix(2))
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).toContain('asof=2026-09-01')
    expect(container.querySelector('.print\\:block')?.textContent).toContain('IDOF authorization as of Sep 1, 2026')
    unmount()
    renderClient(todayAuth, mkMatrix(6))
    expect(screen.getByRole('link', { name: /Export PDF/ }).getAttribute('href')).not.toContain('asof')
  })

  // The store list's Authorized figure is TODAY's headcount; the label must not claim the as-of date.
  // (Store-list headers only: the windowed-sites reconciliation table carries its own plain header.)
  const authHeaders = (c: HTMLElement) => Array.from(c.querySelectorAll('th'))
    .filter((th) => !Array.from(th.closest('table')?.querySelectorAll('th') ?? []).some((h) => h.textContent?.startsWith('Window hrs')))
    .map((th) => th.textContent?.trim()).filter((t) => t?.startsWith('Authorized (permanent IDOF)'))
  it('a past date: the store-list Authorized header (screen + print table), sort option and mobile label say "(today)"', () => {
    const { container } = renderClient(pastAuth, mkMatrix(2))
    // on-screen table + print table
    expect(authHeaders(container)).toEqual(['Authorized (permanent IDOF) (today)', 'Authorized (permanent IDOF) (today)'])
    expect(within(screen.getByLabelText('Sort stores by')).getByRole('option', { name: 'Authorized (permanent IDOF) (today)' })).toBeTruthy()
    expect(container.textContent).toContain('Authorized (permanent IDOF) (today): 6')
  })

  it('today: the store-list Authorized header, sort option and mobile label stay plain', () => {
    const { container } = renderClient(todayAuth, mkMatrix(6))
    expect(authHeaders(container)).toEqual(['Authorized (permanent IDOF)', 'Authorized (permanent IDOF)'])
    expect(within(screen.getByLabelText('Sort stores by')).getByRole('option', { name: 'Authorized (permanent IDOF)' })).toBeTruthy()
    expect(container.textContent).toContain('Authorized (permanent IDOF): 6')
    expect(container.textContent).not.toContain('(today): 6')
  })

  // The SA drill-down sheet lists today's headcount per store — it carries the same label as the store list.
  const openSaSheet = () => {
    fireEvent.click(screen.getAllByRole('button', { name: /^View No SA assigned/ })[0])
    return within(screen.getByRole('dialog'))
  }

  it('a past date: the SA drill-down store line says "Authorized (permanent IDOF) (today)"', () => {
    renderClient(pastAuth, mkMatrix(2))
    const sheet = openSaSheet()
    expect(sheet.getByText(/Authorized \(permanent IDOF\) \(today\):/)).toBeTruthy()
  })

  it('today: the SA drill-down store line says "Authorized (permanent IDOF)" with no "(today)"', () => {
    renderClient(todayAuth, mkMatrix(6))
    const sheet = openSaSheet()
    expect(sheet.getByText(/^Authorized \(permanent IDOF\):/)).toBeTruthy()
    expect(sheet.queryByText(/\(today\):/)).toBeNull()
  })

  it('KPI tile, windowed-sites and store-list headers say "permanent IDOF" and carry the headcount tooltip', () => {
    const { container } = renderClient(todayAuth, mkMatrix(6))
    expect(screen.getByText('permanent IDOF · guards / weekday')).toBeTruthy()
    const tip = "Permanent IDOF only. Manpower's 'Required Guards' also counts temporary IDOFs."
    expect(screen.getByText('Authorized posts').closest(`[title="${tip}"]`)).not.toBeNull()
    const ths = Array.from(container.querySelectorAll('th')).filter((th) => th.textContent?.trim() === 'Authorized (permanent IDOF)')
    expect(ths).toHaveLength(3) // store list (screen + print) + windowed-sites table
    expect(ths.filter((th) => th.getAttribute('title') === tip)).toHaveLength(2) // screen store-list + windowed-sites headers; the print table carries none
    expect(card('Scheduled vs IDOF-authorized').getByText('Authorized (permanent IDOF)').getAttribute('title')).toBe(tip)
  })

  it('the temporary-IDOF note renders under the man-hours table when set, and not when there are none', () => {
    const { unmount } = renderClient(pastAuth, mkMatrix(2))
    expect(card('Contracted man-hours / day').getByText('Not included: +3 temporary augmentation (tenant-paid) · −1 temporary reduction · 2 stores')).toBeTruthy()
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

  it('the relievers hint, staffing footnote and an expanded store row use the permanent wording', () => {
    renderClient(pastAuth, mkMatrix(2))
    expect(screen.getByText('Net Required Reliever = daily authorized regular (permanent) ÷ work-rest ratio (per store). Authorized as of Sep 1, 2026.')).toBeTruthy()
    expect(screen.getByText('Relievers = daily authorized regular (permanent) ÷ work-rest ratio (per store); deployed = filled roster slots.')).toBeTruthy()
    fireEvent.click(screen.getAllByText('PS MOA')[0])
    expect(screen.getAllByText(AUTH_LABELS.authorizedToday).length).toBeGreaterThan(0)
  })

  it('Export CSV carries an "Authorized today" column = today day + night headcount per store', async () => {
    const created: Blob[] = []
    const url = URL as unknown as { createObjectURL: (b: Blob) => string; revokeObjectURL: (u: string) => void }
    const prev = { c: url.createObjectURL, r: url.revokeObjectURL }
    url.createObjectURL = (b: Blob) => { created.push(b); return 'blob:csv' }
    url.revokeObjectURL = () => {}
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      renderClient(pastAuth, mkMatrix(2), false, [], [{ ...store, authDayToday: 6, authNightToday: 2 } as StoreRollup])
      fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
      expect(created).toHaveLength(1)
      const [header, row] = (await created[0].text()).split('\r\n')
      const cols = header.split(',')
      const at = cols.indexOf(AUTH_LABELS.authorizedTodayCsv)
      expect(at).toBeGreaterThan(-1)
      expect(row.split(',')[at]).toBe('8') // today's 6 day + 2 night, not the as-of 2
    } finally {
      click.mockRestore()
      url.createObjectURL = prev.c
      url.revokeObjectURL = prev.r
    }
  })

  it('an expanded store row links to Manhour Deviation for that store and the trend range (no shift chips on a day-only client)', () => {
    renderClient(todayAuth, mkMatrix(6))
    fireEvent.click(screen.getAllByText('PS MOA')[0])
    const hrefs = screen.getAllByRole('link', { name: /Manhour Deviation/ }).map((a) => a.getAttribute('href'))
    const expected = manhourDeviationHref('planet-sports', { periodStart: trend.range.from, periodEnd: trend.range.to, det: 'a' })
    expect(expected).toBe('/dashboard/reports/securityassistant/planet-sports/manhour-deviation?periodStart=2026-09-07&periodEnd=2026-10-06&det=a')
    expect(hrefs).toContain(expected)
    expect(hrefs.some((h) => h?.includes('shift='))).toBe(false)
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
