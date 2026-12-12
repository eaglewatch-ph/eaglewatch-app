// A dated report whose visit started after the End of the duty it sits under gets an amber "Visited after this duty ended" hint:
// under the report-count pill (visible without expanding, mobile card + desktop cell) and on the store once expanded. A duty with
// no such report shows nothing; the counts and links are untouched.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('../SoundoffNewItemsBanner', () => ({ SoundoffNewItemsBanner: () => null }))
vi.mock('@/components/TamperRiskBadge', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))

import SoundoffDashboard, { type PairedRow } from '../SoundoffDashboard'
import type { InspectionStoreBucket } from '@/lib/soundoff/inspection-links'

const ANA = '11111111-1111-4111-8111-111111111111'

const bucket = (p: Partial<InspectionStoreBucket>): InspectionStoreBucket => ({
  name: 'Store', count: 1, storeId: 'st-1', client: 'mcdo', singleInspectionId: 'r1', avgScore: null, visitedAfterEnd: 0, ...p,
})

function renderDuty(byStore: InspectionStoreBucket[]) {
  const row: PairedRow = {
    start: {
      id: 's1', sa_id: ANA, shift: 'day', submitted_at: '2026-10-04T01:00:00Z', status: 'on_duty',
      sa: { full_name: 'Ana Reyes', area: null },
    },
    end: {
      id: 'e1', sa_id: ANA, shift: 'day', submitted_at: '2026-10-04T10:00:00Z', status: 'off_duty',
      sa: { full_name: 'Ana Reyes', area: null },
    },
    missingPriorEnd: false,
    nextStartTime: '2026-10-04T13:00:00Z',
    inspectionCount: byStore.reduce((n, b) => n + b.count, 0),
    inspectionsByStore: byStore,
    inspectionAvgScore: null,
  }
  render(
    <SoundoffDashboard
      pairedRows={[row]}
      dayRows={[]}
      saOptions={[{ id: ANA, full_name: 'Ana Reyes' }]}
      missingSAs={[]}
      isAdmin
      currentUserId="u-admin"
      today="2026-10-05"
      nowMs={Date.parse('2026-10-05T00:00:00Z')}
    />,
  )
}

// The mobile card and the desktop cell each render the breakdown, so every line shows twice.
const SINGULAR = /^Visited after this duty ended$/
const plural = (n: number) => new RegExp(`^${n} visited after this duty ended$`)

describe('InspectionBreakdown "Visited after this duty ended" hint', () => {
  it('one such report on the whole duty: singular wording under the pill, visible without expanding', () => {
    renderDuty([bucket({ name: 'Mcdo A', visitedAfterEnd: 1 }), bucket({ name: 'Mcdo B', storeId: 'b', singleInspectionId: 'r2' })])
    expect(screen.getAllByText(SINGULAR)).toHaveLength(2)
    expect(screen.queryAllByText(/^\d+ visited after/)).toHaveLength(0)
  })

  it('several such reports (across stores): "N visited after this duty ended"', () => {
    renderDuty([
      bucket({ name: 'Mcdo A', count: 2, singleInspectionId: null, visitedAfterEnd: 2 }),
      bucket({ name: 'Mcdo B', storeId: 'b', singleInspectionId: 'r3', visitedAfterEnd: 1 }),
    ])
    expect(screen.getAllByText(plural(3))).toHaveLength(2)
    expect(screen.queryAllByText(SINGULAR)).toHaveLength(0)
  })

  it('expanded: the affected store is marked too, and only that store', () => {
    renderDuty([bucket({ name: 'Mcdo A', visitedAfterEnd: 1 }), bucket({ name: 'Mcdo B', storeId: 'b', singleInspectionId: 'r2' })])
    fireEvent.click(screen.getAllByRole('button', { name: /Show inspected stores/ })[0])
    // pill hint + store mark, on each of the two surfaces
    expect(screen.getAllByText(SINGULAR)).toHaveLength(4)
    const marked = screen.getAllByRole('listitem').filter((li) => SINGULAR.test(li.querySelector('p')?.textContent ?? ''))
    expect(marked).toHaveLength(2)
    for (const li of marked) expect(li.textContent).toContain('Mcdo A')
  })

  it('one store on the duty: the pill hint shows, the per-store line is not repeated when expanded', () => {
    renderDuty([bucket({ name: 'Mcdo A', visitedAfterEnd: 1 })])
    // pill hint on each of the two surfaces
    expect(screen.getAllByText(SINGULAR)).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: /Show inspected stores/ })[0])
    expect(screen.getAllByText(SINGULAR)).toHaveLength(2)
    const marked = screen.getAllByRole('listitem').filter((li) => SINGULAR.test(li.querySelector('p')?.textContent ?? ''))
    expect(marked).toHaveLength(0)
  })

  it('a duty with no such report shows no hint, collapsed or expanded', () => {
    renderDuty([bucket({ name: 'Mcdo A' })])
    expect(screen.queryAllByText(/visited after this duty ended/i)).toHaveLength(0)
    fireEvent.click(screen.getAllByRole('button', { name: /Show inspected stores/ })[0])
    expect(screen.queryAllByText(/visited after this duty ended/i)).toHaveLength(0)
  })
})
