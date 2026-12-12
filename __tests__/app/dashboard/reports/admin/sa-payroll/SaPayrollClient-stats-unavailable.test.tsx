// @vitest-environment jsdom
// The queue's metric strip: a stat whose count could not be read (null) is "—" flagged unavailable, never a 0 and never a
// tone; a real 0 stays 0; and the filter-list failure flags reach the filters slot.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

const h = vi.hoisted(() => ({ config: null as unknown, filterProps: null as unknown, sections: [] as Array<{ loadFailed?: boolean }> }))

vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: unknown; sections: Array<{ loadFailed?: boolean }> }) => { h.config = p.config; h.sections = p.sections; return null },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/admin/sa-payroll',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({
  transitionSaPayrollDmc: vi.fn(), bulkReviewSaPayrollDmcs: vi.fn(), resolveSaPayrollApproveIds: vi.fn(), recountSaPayrollSelection: vi.fn(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/export-actions', () => ({ exportSaPayrollRows: vi.fn(async () => []) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/SaPayrollFilters', () => ({
  default: (p: unknown) => { h.filterProps = p; return null },
}))

import SaPayrollClient from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollClient'
import { SA_PAYROLL_SECTIONS, parseSaPayrollFilter } from '@/lib/sa-payroll/queue'

let lastConfig: QueuePageConfig<never> | null = null
type CP = React.ComponentProps<typeof SaPayrollClient>
type Stats = CP['stats']
const OK_STATS: Stats = { pending: 3, drafts: 2, overdueDrafts: 0, oldestPendingSubmittedAt: null, oldestPendingUnavailable: false }

function mount(stats: Stats, listsUnavailable = { periods: false, sas: false, reviewers: false }, over: Partial<CP> = {}) {
  render(
    <SaPayrollClient
      sections={SA_PAYROLL_SECTIONS.map((statusId) => ({ statusId, rows: [], totalRows: 0, page: 1 }))}
      perPage={25} sortRaw={null} filter={parseSaPayrollFilter({})} todayPht="2026-10-02" canReview ownSaIds={[]}
      periods={[]} sas={[]} reviewers={[]} periodCounts={{}} saCounts={{}} lensCounts={{}}
      listsUnavailable={listsUnavailable} grandTotal={0} pendingMatching={0} stats={stats} provisionalTruncated={0} pendingUnavailable={false}
      exportParams={{}} membershipKey="{}" exportFilename="sa-payroll.csv"
      {...over}
    />,
  )
  const config = h.config as QueuePageConfig<never>
  // The filters slot is a React element; rendering it hands its props to the stub above.
  render(<>{config.filterConfig?.extraSlots}</>)
  lastConfig = config
  return Object.fromEntries(config.metricConfig!.metrics.map((m) => [m.label, m]))
}
afterEach(() => { cleanup(); h.config = null; h.filterProps = null })

describe('SaPayrollClient metric strip - unreadable counts', () => {
  it('readable counts: real values, none flagged unavailable', () => {
    const m = mount(OK_STATS)
    expect([m['Pending review'].value, m['Drafts'].value, m['Never submitted, past deadline'].value]).toEqual([3, 2, 0])
    expect(Object.values(m).some((x) => x.unavailable)).toBe(false)
  })
  it.each([
    ['pending', 'Pending review'],
    ['drafts', 'Drafts'],
    ['overdueDrafts', 'Never submitted, past deadline'],
  ] as const)('%s count unreadable: "—", flagged, neutral tone (not a red/yellow 0), the others untouched', (key, label) => {
    const m = mount({ ...OK_STATS, [key]: null })
    expect(m[label]).toMatchObject({ value: '—', unavailable: true, tone: 'neutral' })
    const others = Object.entries(m).filter(([l]) => l !== label && l !== 'Oldest pending')
    expect(others.every(([, x]) => !x.unavailable)).toBe(true)
  })
  it('oldest-pending unreadable: flagged; readable-but-none is "—" WITHOUT the flag', () => {
    expect(mount({ ...OK_STATS, oldestPendingUnavailable: true })['Oldest pending']).toMatchObject({ value: '—', unavailable: true })
    cleanup()
    expect(mount(OK_STATS)['Oldest pending']).toMatchObject({ value: '—' })
    expect(mount(OK_STATS)['Oldest pending'].unavailable).toBeFalsy()
  })
  it('the filter-list failure flags are handed to the filters', () => {
    mount(OK_STATS, { periods: true, sas: false, reviewers: true })
    expect((h.filterProps as { unavailable: unknown }).unavailable).toEqual({ periods: true, sas: false, reviewers: true })
  })

  it('a section whose read failed is passed to the shell as loadFailed (not as an empty section)', () => {
    mount(OK_STATS, undefined, {
      sections: SA_PAYROLL_SECTIONS.map((statusId, i) => ({ statusId, rows: [], totalRows: 0, page: 1, loadFailed: i === 0 })),
    })
    expect(h.sections.map((s) => !!s.loadFailed)).toEqual(SA_PAYROLL_SECTIONS.map((_, i) => i === 0))
    // the result summary must not present the summed total as the whole count
    expect((h.config as { resultSummary: { incomplete?: boolean } }).resultSummary.incomplete).toBe(true)
  })
  it('pendingMatching null: select-all-matching is not offered; a number offers it', () => {
    mount(OK_STATS, undefined, { pendingMatching: null })
    expect(lastConfig!.bulkActions!.selectAllMatching).toBeUndefined()
    cleanup()
    mount(OK_STATS, undefined, { pendingMatching: 5 })
    expect(lastConfig!.bulkActions!.selectAllMatching!.totalMatching).toBe(5)
  })
  it('an unreadable grand total and lens count: no denominator, no pill number', () => {
    mount(OK_STATS, undefined, { grandTotal: undefined, lensCounts: { current_period: 3, overdue: undefined } })
    expect(lastConfig!.resultSummary!.grandTotal).toBeUndefined()
    const pills = lastConfig!.filterConfig!.typePills!
    expect(pills.find((p) => p.id === 'overdue')!.count).toBeUndefined()
    expect(pills.find((p) => p.id === 'current_period')!.count).toBe(3)
  })
})

describe('SaPayrollClient - waiting correction requests unreadable', () => {
  const slotText = () => { const { container } = render(<>{lastConfig!.preSectionsSlot}</>); return container.textContent ?? '' }
  it('pendingUnavailable → ONE amber line above the table', () => {
    mount(OK_STATS, undefined, { pendingUnavailable: true })
    expect(slotText().match(/Couldn.t check waiting correction requests/g)).toHaveLength(1)
  })
  it('a known read → no line', () => {
    mount(OK_STATS)
    expect(lastConfig!.preSectionsSlot).toBeUndefined()
  })
})

describe('SaPayrollClient - applied fixes unreadable', () => {
  const slotText = () => { const { container } = render(<>{lastConfig!.preSectionsSlot}</>); return container.textContent ?? '' }
  const rowWith = (id: string, fixesUnavailable: boolean) => ({ id, fixesApplied: 0, fixesUnavailable })
  it('fixesUnavailable on a row -> ONE amber line "Couldn\'t check applied fixes"', () => {
    const sections = SA_PAYROLL_SECTIONS.map((statusId, i) => ({ statusId, rows: i === 0 ? [rowWith('a', true), rowWith('b', true)] : [rowWith('c', false)], totalRows: 0, page: 1 }))
    mount(OK_STATS, undefined, { sections: sections as never })
    expect(slotText().match(/Couldn.t check applied sound-off fixes/g)).toHaveLength(1)
  })
  it('no row unavailable -> no line', () => {
    const sections = SA_PAYROLL_SECTIONS.map((statusId) => ({ statusId, rows: [rowWith('a', false)], totalRows: 0, page: 1 }))
    mount(OK_STATS, undefined, { sections: sections as never })
    expect(lastConfig!.preSectionsSlot).toBeUndefined()
  })
})
