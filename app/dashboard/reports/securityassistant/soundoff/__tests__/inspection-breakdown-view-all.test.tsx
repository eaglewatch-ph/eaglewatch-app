// The expanded inspection breakdown under a SA duty's "N reports" pill offers
// "View all" links to the client lists: one line for a single-client duty, one
// line PER client for a duty that covered both McDonald's and Planet Sports.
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
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import type { InspectionStoreBucket } from '@/lib/soundoff/inspection-links'

const ANA = '11111111-1111-4111-8111-111111111111'
const START_AT = '2026-10-04T01:00:00Z'
const NEXT_START = '2026-10-04T13:00:00Z'

const bucket = (p: Partial<InspectionStoreBucket>): InspectionStoreBucket => ({
  name: 'Store', count: 1, storeId: 'st-1', client: 'mcdo', singleInspectionId: null, avgScore: null, visitedAfterEnd: 0, ...p,
})

function renderDuty(byStore: InspectionStoreBucket[]) {
  const row: PairedRow = {
    start: {
      id: 's1', sa_id: ANA, shift: 'day', submitted_at: START_AT, status: 'on_duty',
      sa: { full_name: 'Ana Reyes', area: null },
    },
    end: null,
    missingPriorEnd: false,
    nextStartTime: NEXT_START,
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
  // The mobile card and the desktop table each render the pill; both read the
  // same lifted expanded state, so one click opens both.
  fireEvent.click(screen.getAllByRole('button', { name: /Show inspected stores/ })[0])
}

const windowQuery = (list: string) => {
  const q = new URLSearchParams({ sa_id: ANA, from: START_AT, to: NEXT_START })
  return `${list}?${q.toString()}`
}
const hrefsOf = (name: RegExp) =>
  screen.queryAllByRole('link', { name }).map((a) => a.getAttribute('href'))

describe('InspectionBreakdown "View all" links', () => {
  it('a mixed McDo + Planet Sports duty gets one link per client, with that client\'s count', () => {
    renderDuty([
      bucket({ name: 'Mcdo A', storeId: 'a', client: 'mcdo', count: 2 }),
      bucket({ name: 'Mcdo B', storeId: 'b', client: 'mcdo', count: 1 }),
      bucket({ name: 'PS Det', storeId: 'p', client: 'planet_sports', count: 1, singleInspectionId: 'ps-rep' }),
    ])
    // Mobile card + desktop table both render, so each link shows twice.
    expect(hrefsOf(/^View 3 McDonald's (reports|inspections) →$/)).toEqual(
      Array(2).fill(windowQuery(INSPECTION_LIST_PATH.mcdo)),
    )
    // A client with a single report still gets its line (singular wording).
    expect(hrefsOf(/^View 1 Planet Sports (report|inspection) →$/)).toEqual(
      Array(2).fill(windowQuery(INSPECTION_LIST_PATH.planet_sports)),
    )
    expect(screen.queryAllByRole('link', { name: /^View all/ })).toHaveLength(0)
  })

  it('a single-client duty keeps the one "View all N reports" link', () => {
    renderDuty([
      bucket({ name: 'Mcdo A', storeId: 'a', client: 'mcdo', count: 2 }),
      bucket({ name: 'Mcdo B', storeId: 'b', client: 'mcdo', count: 1 }),
    ])
    expect(hrefsOf(/^View all 3 (reports|inspections) →$/)).toEqual(
      Array(2).fill(windowQuery(INSPECTION_LIST_PATH.mcdo)),
    )
    expect(screen.queryAllByRole('link', { name: /^View \d+ (McDonald's|Planet Sports)/ })).toHaveLength(0)
  })

  it('a single-client duty with one report has no "View all" (its store link is enough)', () => {
    renderDuty([bucket({ name: 'Mcdo A', storeId: 'a', client: 'mcdo', count: 1, singleInspectionId: 'r1' })])
    expect(screen.queryAllByRole('link', { name: /^View (all )?\d+ / })).toHaveLength(0)
  })
})
