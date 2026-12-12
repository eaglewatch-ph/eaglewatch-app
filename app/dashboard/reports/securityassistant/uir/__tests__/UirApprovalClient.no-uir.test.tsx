// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.no-uir.test.tsx
// The "No UIR" card + "Guards with no UIR" modal: one SQL row per guard (zero_days / one_days), a stable card key,
// reachability for 1-of-2-only results / a failed read / a bad range, and the modal's columns, checkbox and links.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
vi.mock('../actions', () => ({
  approveUirAction: vi.fn(), reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction: vi.fn(),
  setUirStatusBulk: vi.fn(), getUirSectionIds: vi.fn(), reassignUirs: vi.fn(),
}))
// The URL the page is "on" and the navigations the client writes (nuview / nuday / nuopen are server-read, so they navigate).
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, refresh: vi.fn(), replace: nav.replace }),
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('../UirViewSheet', () => ({ default: () => null }))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))

import UirApprovalClient from '../UirApprovalClient'
import { NO_UIR_LOAD_FAILED_TEXT, TODAY_NOT_COUNTED_TEXT } from '../NoUirGuardsModal'
import type { NoUirDayRow, NoUirShortfallRow, NoUirShortWindow } from '@/lib/uir/queue-filters'
import type { DeviationsLinkAccess } from '@/lib/uir/deviations-link'

const WIN: NoUirShortWindow = {
  from: '2026-11-01', to: '2026-11-12', isDefault: true, previousMonth: false,
  capped: false, todayExcluded: false, invalid: false, empty: false,
}
const row = (id: string, zero: number, one: number, last = '2026-11-10', det: string | null = 'd1', home: string | null = 'd1'): NoUirShortfallRow => ({
  guard_id: id, zero_days: zero, one_days: one, last_missed_date: last, last_store_id: null, last_detachment_id: det, home_detachment_id: home,
})
const NAMES = { g1: 'Aaa Guard', g2: 'Bbb Guard', g3: 'Ccc Guard' }

function renderIt(opts: {
  shortfalls?: NoUirShortfallRow[]; error?: boolean; win?: Partial<NoUirShortWindow>; access?: DeviationsLinkAccess
  uirsRequired?: boolean; byDay?: { rows: NoUirDayRow[]; error: boolean } | null; dayList?: { day: string; rows: NoUirShortfallRow[]; error: boolean } | null
} = {}) {
  return render(
    <UirApprovalClient
      pending={[]} forRevision={[]} rejected={[]} approved={[]}
      counts={{ pending: 0, for_revision: 0, rejected: 0, approved: 0, total: 7 }}
      pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
      filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
      sort={{ key: null, dir: 'asc' }}
      shortfalls={opts.shortfalls ?? []} shortfallError={opts.error ?? false} shortWindow={{ ...WIN, ...opts.win }}
      uirsRequired={opts.uirsRequired ?? true} shortfallByDay={opts.byDay ?? null} dayShortfalls={opts.dayList ?? null}
      guardNamesById={NAMES} detachmentNamesById={{ d1: 'Det One' }}
      isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{ d1: 'Sam SA' }}
      deviationsAccess={'access' in opts ? opts.access : { all: true, detachmentIds: [], guardIds: [] }}
      liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-11-13" aiReviewHint={false}
    />,
  )
}
const card = () => screen.getByText(/^No UIR \(/).closest('div')!.parentElement!
beforeEach(() => {
  nav.search = ''; nav.replace.mockClear(); nav.push.mockClear()
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

describe('No UIR card', () => {
  it('default window: label "this month", the effective dates, and a count of guards with a 0-UIR day', () => {
    renderIt({ shortfalls: [row('g1', 2, 1), row('g2', 0, 3)] })
    expect(screen.getByText('No UIR (this month)')).toBeTruthy()
    expect(within(card()).getByText('1')).toBeTruthy() // g2 has only 1-of-2 days
    expect(within(card()).getByText('Nov 1 – Nov 12')).toBeTruthy()
    expect(within(card()).getByText('+1 with 1 of 2')).toBeTruthy()
  })
  it('R1-F2: a covered-site (view-only) guard is listed in the modal but never counts in the viewer\'s own card numbers', () => {
    renderIt({ shortfalls: [row('g1', 2, 1), { ...row('g2', 3, 0), view_only: true }, { ...row('g3', 0, 2), view_only: true }] })
    expect(within(card()).getByText('1')).toBeTruthy() // g1 only
    expect(within(card()).queryByText(/with 1 of 2/)).toBeNull() // the view-only 1-of-2 guard is not the viewer's number either
  })
  it('a picked period relabels the card; the previous-month fallback says "last month"', () => {
    renderIt({ win: { isDefault: false } })
    expect(screen.getByText('No UIR (in period)')).toBeTruthy()
    cleanup()
    renderIt({ win: { previousMonth: true } })
    expect(screen.getByText('No UIR (last month)')).toBeTruthy()
  })
  it('1-of-2-only results: the card shows 0 but is clickable, and the modal opens with the checkbox ON and the guard listed', () => {
    renderIt({ shortfalls: [row('g2', 0, 3)] })
    expect(within(card()).getByText('0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /No UIR \(this month\)/ }))
    expect(screen.getByText('Guards with no UIR (0)')).toBeTruthy()
    const box = screen.getByRole('checkbox') as HTMLInputElement
    expect(box.checked).toBe(true)
    expect(screen.getByText('Bbb Guard')).toBeTruthy()
  })
  // Plan Rev 4 Task 7 / Fable P1-4: with the modal closed there is no duty signal, so the card is reachable whenever the window is counted and
  // the section has a required client (the calendar lives in the modal); a section with no required client shows its note and stays plain.
  it('no lacking guards but the section requires UIRs and the window is counted ⇒ still clickable (the calendar is reachable)', () => {
    renderIt()
    expect(screen.getByRole('button', { name: /No UIR \(this month\)/ })).toBeTruthy()
  })
  it('nothing counted yet (window empty) ⇒ plain, not clickable', () => {
    renderIt({ win: { empty: true } })
    expect(screen.queryByRole('button', { name: /No UIR/ })).toBeNull()
  })
  it('a section with no required client shows the section note, "—", and is not clickable', () => {
    renderIt({ uirsRequired: false })
    expect(screen.queryByRole('button', { name: /No UIR/ })).toBeNull()
    expect(within(card()).getByText("UIRs aren't required for McDonald's.")).toBeTruthy()
    expect(within(card()).getByText('—')).toBeTruthy()
  })
  it('a failed read shows "—", stays clickable, and the modal says so with fixed text', () => {
    renderIt({ error: true })
    const btn = screen.getByRole('button', { name: /No UIR \(this month\)/ })
    expect(within(btn).getByText('—')).toBeTruthy()
    fireEvent.click(btn)
    expect(screen.getByRole('alert').textContent).toBe(`Couldn't load this list. Refresh to try again.`)
  })
  it('an invalid range shows "—" and "Start date is after end date" on the card and in the modal', () => {
    renderIt({ win: { invalid: true, isDefault: false, from: '2026-11-10', to: '2026-11-01' } })
    const btn = screen.getByRole('button', { name: /No UIR \(in period\)/ })
    expect(within(btn).getByText('Start date is after end date')).toBeTruthy()
    fireEvent.click(btn)
    expect(screen.getAllByText('Start date is after end date').length).toBeGreaterThan(1)
  })
})

describe('NoUirGuardsModal', () => {
  const open = (shortfalls: NoUirShortfallRow[], win: Partial<NoUirShortWindow> = {}, access?: DeviationsLinkAccess) => {
    renderIt(access ? { shortfalls, win, access } : { shortfalls, win })
    fireEvent.click(screen.getByRole('button', { name: /No UIR \(/ }))
    return within(screen.getByRole('dialog'))
  }
  it('title count equals the card count; columns, period label and footnote are present', () => {
    const m = open([row('g1', 2, 1), row('g2', 0, 3), row('g3', 1, 0)])
    expect(m.getByText('Guards with no UIR (2)')).toBeTruthy()
    for (const h of ['Guard', 'Detachment', 'SA', '0 UIR days', '1 of 2 days', 'Last day missed']) expect(m.getByText(h)).toBeTruthy()
    expect(m.getByText(/This month \(/)).toBeTruthy()
    expect(m.getByText(/pick a period above for a longer range/)).toBeTruthy()
    expect(m.getByText(/Counted by duty day\. Night shift: UIRs up to 8 AM count for the night before\./)).toBeTruthy()
    expect(m.getByText(/Each day counts once here/)).toBeTruthy()
  })
  it('1-of-2-only guards are hidden until the checkbox is ticked; the checkbox starts OFF when someone has a 0-UIR day', () => {
    const m = open([row('g1', 2, 1), row('g2', 0, 3)])
    const box = m.getByRole('checkbox') as HTMLInputElement
    expect(box.checked).toBe(false)
    expect(m.queryByText('Bbb Guard')).toBeNull()
    fireEvent.click(box)
    expect(m.getByText('Bbb Guard')).toBeTruthy()
    expect(m.getByText('Guards with no UIR (1)')).toBeTruthy() // the title still counts 0-UIR guards only
  })
  it('sorts by 0-UIR days, then 1-of-2 days, then last missed day, then name', () => {
    const m = open([
      row('g3', 1, 0, '2026-11-12'), row('g2', 1, 2, '2026-11-01'), row('g1', 3, 0, '2026-11-02'),
    ])
    const names = m.getAllByRole('link').filter((a) => a.getAttribute('href')?.endsWith('/history')).map((a) => a.textContent)
    expect(names).toEqual(['Aaa Guard', 'Bbb Guard', 'Ccc Guard'])
  })
  it('each row links to the guard profile on the SAME window ("See days") and to the UIR history', () => {
    const m = open([row('g1', 2, 0)])
    const link = m.getByRole('link', { name: 'See days' })
    expect(link.getAttribute('href')).toBe('/dashboard/employees/g1/deviations?periodStart=2026-11-01&periodEnd=2026-11-12')
    expect(m.getByRole('link', { name: 'Aaa Guard' }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/uir/guards/g1/history')
  })
  it('"See days" only when the viewer can open the Deviations page; otherwise "See UIRs" to the history page (never a redirect-only link)', () => {
    // A plain SA whose direct detachments include d1 but not d2: g1 is homed at d1, g2 at d2, g3 has no home detachment.
    const m = open([row('g1', 2, 0, '2026-11-10', 'd1', 'd1'), row('g2', 2, 0, '2026-11-10', 'd1', 'd2'), row('g3', 2, 0, '2026-11-10', 'd1', null)],
      {}, { all: false, detachmentIds: ['d1'], guardIds: [] })
    const days = m.getAllByRole('link', { name: 'See days' })
    expect(days).toHaveLength(1)
    expect(days[0].getAttribute('href')).toBe('/dashboard/employees/g1/deviations?periodStart=2026-11-01&periodEnd=2026-11-12')
    const uirs = m.getAllByRole('link', { name: 'See UIRs' })
    expect(uirs.map((a) => a.getAttribute('href'))).toEqual([
      '/dashboard/reports/securityassistant/uir/guards/g2/history',
      '/dashboard/reports/securityassistant/uir/guards/g3/history',
    ])
  })
  it('an admin-tier viewer gets "See days" for every guard, including one with no home detachment', () => {
    const m = open([row('g1', 2, 0, '2026-11-10', 'd1', null)], {}, { all: true, detachmentIds: [], guardIds: [] })
    expect(m.getByRole('link', { name: 'See days' })).toBeTruthy()
    expect(m.queryByRole('link', { name: 'See UIRs' })).toBeNull()
  })
  it('a client that is not given the access (fails closed) offers only "See UIRs"', () => {
    renderIt({ shortfalls: [row('g1', 2, 0)], access: undefined })
    fireEvent.click(screen.getByRole('button', { name: /No UIR \(/ }))
    const m = within(screen.getByRole('dialog'))
    expect(m.queryByRole('link', { name: 'See days' })).toBeNull()
    expect(m.getByRole('link', { name: 'See UIRs' }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/uir/guards/g1/history')
  })
  it('notes a capped range and an excluded today', () => {
    const m = open([row('g1', 2, 0)], { isDefault: false, capped: true, todayExcluded: true })
    expect(m.getByText('Showing the last 366 days of the range')).toBeTruthy()
    expect(m.getByText(TODAY_NOT_COUNTED_TEXT)).toBeTruthy()
    expect(TODAY_NOT_COUNTED_TEXT).toMatch(/night shift's day closes at 8 AM/)
    expect(m.getByText(/^Period \(/)).toBeTruthy()
  })
})

describe('NoUirGuardsModal team calendar', () => {
  const DAYS: NoUirDayRow[] = [
    { report_date: '2026-11-03', duty_guards: 6, zero_guards: 2, one_guards: 1 },
    { report_date: '2026-11-04', duty_guards: 6, zero_guards: 0, one_guards: 0 },
  ]
  const open = (opts: Parameters<typeof renderIt>[0] = {}) => {
    renderIt(opts)
    fireEvent.click(screen.getByRole('button', { name: /No UIR \(/ }))
    return within(screen.getByRole('dialog'))
  }
  const lastQuery = () => new URLSearchParams(String(nav.replace.mock.calls.at(-1)?.[0]).split('?')[1] ?? '')

  it('the Calendar toggle navigates with nuview=calendar and keeps the modal open across the server re-render (nuopen=1)', () => {
    const m = open({ shortfalls: [row('g1', 2, 0)] })
    fireEvent.click(m.getByRole('button', { name: 'Calendar' }))
    expect(lastQuery().get('nuview')).toBe('calendar')
    expect(lastQuery().get('nuopen')).toBe('1')
  })
  it('after a reload with nuopen=1 the modal is open, and nuview=calendar draws the grid from shortfallByDay with the visible split', () => {
    nav.search = 'nuview=calendar&nuopen=1'
    renderIt({ byDay: { rows: DAYS, error: false } })
    const m = within(screen.getByRole('dialog'))
    expect(m.getByLabelText('3 Nov: 3 guards short (2 none, 1 one)')).toHaveTextContent('2·1')
    expect(m.getByLabelText('4 Nov: no guards short')).toBeTruthy()
  })
  it('picking a day navigates with nuday', () => {
    nav.search = 'nuview=calendar&nuopen=1'
    renderIt({ byDay: { rows: DAYS, error: false } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^3 Nov/ }))
    expect(lastQuery().get('nuday')).toBe('2026-11-03')
    expect(lastQuery().get('nuopen')).toBe('1')
  })
  it('a picked day: header "Guards with no UIR on 3 Nov", BOTH none and one guards listed (the hide-one-only default is off), and "Show whole period" clears nuday', () => {
    nav.search = 'nuview=calendar&nuday=2026-11-03&nuopen=1'
    renderIt({ shortfalls: [row('g1', 5, 0)], byDay: { rows: DAYS, error: false }, dayList: { day: '2026-11-03', rows: [row('g2', 1, 0, '2026-11-03'), row('g3', 0, 1, '2026-11-03')], error: false } })
    const m = within(screen.getByRole('dialog'))
    expect(m.getByText('Guards with no UIR on 3 Nov (1)')).toBeTruthy()
    expect(m.getByText('Bbb Guard')).toBeTruthy()
    expect(m.getByText('Ccc Guard')).toBeTruthy() // a 1-of-2 guard shows without ticking anything
    expect(m.queryByText('Aaa Guard')).toBeNull() // the whole-period list is not mixed in
    fireEvent.click(m.getByRole('button', { name: 'Show whole period' }))
    expect(lastQuery().has('nuday')).toBe(false)
    expect(lastQuery().get('nuview')).toBe('calendar')
  })
  it('a failed by-day read shows the fixed load-failed text, never an empty calendar', () => {
    nav.search = 'nuview=calendar&nuopen=1'
    renderIt({ byDay: { rows: [], error: true } })
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe(NO_UIR_LOAD_FAILED_TEXT)
  })
  it('each guard row links Calendar to the history page with the section and the month of the last missed day', () => {
    const m = open({ shortfalls: [row('g1', 2, 0, '2026-10-30')] })
    expect(m.getByRole('link', { name: 'Calendar' }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/uir/guards/g1/history?section=mcdonalds&month=2026-10')
  })
  it('closing the modal clears nuview, nuday and nuopen so the server stops reading by-day data', () => {
    nav.search = 'nuview=calendar&nuday=2026-11-03&nuopen=1'
    renderIt({ byDay: { rows: DAYS, error: false } })
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0])
    expect([...lastQuery().keys()].filter((k) => k.startsWith('nu'))).toEqual([])
  })
  // R1-B7: the URL has no nu* keys until the first navigation lands (the mock keeps nav.search empty = "not landed yet"); closing in that window
  // used to skip the clearing write, so the pending navigation committed nuopen=1 with the dialog closed and a reload reopened it.
  it('closing before the Calendar navigation has landed still clears nuview / nuopen', () => {
    const m = open({ shortfalls: [row('g1', 2, 0)] })
    fireEvent.click(m.getByRole('button', { name: 'Calendar' }))
    expect(lastQuery().get('nuopen')).toBe('1')
    const writes = nav.replace.mock.calls.length
    fireEvent.click(m.getAllByRole('button', { name: 'Close' })[0])
    expect(nav.replace.mock.calls.length).toBe(writes + 1)
    expect([...lastQuery().keys()].filter((k) => k.startsWith('nu'))).toEqual([])
  })
})
