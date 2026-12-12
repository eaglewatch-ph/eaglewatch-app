/** @vitest-environment jsdom */
//
// Golden: the Overview tiles print exactly what the shared headline builder (headlines.ts) says, on the same
// synthetic fixture headlines.test.ts uses. The one deliberate difference from the tiles before the builder was
// extracted: with an awaiting day BEFORE a covered day, "Through D" names the contiguous covered prefix, not the
// last covered day.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import { PERIOD, goldenRows, stateFor } from '@/lib/deployment-stats/__tests__/headlines-fixture'
import { OverviewTab } from '../tabs/OverviewTab'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('@/components/admin/deployment-stats/HandoverPanel', () => ({ HandoverPanel: () => null }))
vi.mock('@/components/admin/deployment-stats/DataCoveragePanel', () => ({ DataCoveragePanel: () => null }))
vi.mock('@/components/admin/deployment-stats/StatStackedChart', () => ({ StatStackedChart: () => null }))
vi.mock('@/components/admin/deployment-stats/StatEraLineChart', () => ({ StatEraLineChart: () => null }))

afterEach(cleanup)

const RANGE: ResolvedRange = {
  preset: 'custom', ...PERIOD, granularity: 'day', defaultGranularity: 'day',
  today: '2026-10-30', yesterday: '2026-10-29', todayClamped: false,
}
const LABELS = [
  'Active workforce', 'IDOF deployed / authorized', 'Net movement', 'Temporary out', 'Lacking relievers (4:1 / 6:1)', 'Exits this period',
]
const tileText = (label: string) => (screen.getByText(label).closest('div.relative') as HTMLElement).textContent!
const draw = (awaitingDays: string[]) =>
  render(<OverviewTab rows={goldenRows()} range={RANGE} coverageSummary={[]} importState={stateFor(awaitingDays)} />)

describe('OverviewTab tiles = headline builder (golden)', () => {
  it('nothing awaiting', () => {
    draw([])
    expect(LABELS.map(tileText)).toEqual([
      'Active workforceApp-computed179910 more guards than the previous period ↑',
      'IDOF deployed / authorizedApp-computed1700 / 175050 below authorized ↓',
      'Net movementApp-computed≈10≈10 higher than the previous period ↑',
      'Temporary outApp-computed405 more out than the previous period ↑',
      'Lacking relievers (4:1 / 6:1)App-computed12 / 83 fewer lacking than the previous period ↓',
      'Exits this periodApp-computed111 more exit than the previous period ↑',
    ])
  })

  it('the loan headline figures (PR 4b) are for the digest and the PDF only: the Overview still shows exactly its six tiles', () => {
    render(
      <OverviewTab
        rows={[...goldenRows(), { day: '2026-10-21', metric_key: 'loans_started', dim: 'total', value: 4, source: 'app' }]}
        range={RANGE} coverageSummary={[]} importState={stateFor([])}
      />,
    )
    expect(screen.queryByText('Loans started')).toBeNull()
    expect(screen.queryByText('Loans returned')).toBeNull()
    expect(LABELS.map((l) => screen.getAllByText(l).length)).toEqual([1, 1, 1, 1, 1, 1])
  })

  it('an awaiting day before a covered day: the one deliberate difference is the net note', () => {
    draw(['2026-10-22', '2026-10-28', '2026-10-29'])
    expect(LABELS.map(tileText)).toEqual([
      'Active workforceApp-computed179910 more guards than the previous period ↑',
      'IDOF deployed / authorizedApp-computed1700 / 175050 below authorized ↓',
      // before the builder: "... Through 27 Oct · 3 days awaiting import" (the last covered day, across the 22 Oct gap)
      'Net movementApp-computed≈7≈7 higher than the previous period ↑ (7 matched covered days of 10)Through 21 Oct · 3 days awaiting import',
      'Temporary outApp-computed405 more out than the previous period ↑',
      'Lacking relievers (4:1 / 6:1)App-computed12 / 83 fewer lacking than the previous period ↓',
      'Exits this periodApp-computed7No change from the previous period → (7 matched covered days of 10)+4 so far in 3 awaiting days',
    ])
  })
})
