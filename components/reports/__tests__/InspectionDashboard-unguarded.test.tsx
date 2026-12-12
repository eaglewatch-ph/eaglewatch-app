// "Unguarded Posts": when the page passes has_authorized (decided per store from the IDOF, CLAUDE.md invariant #3) it alone
// decides; the static-only check is the fallback when it is absent.
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/list' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspections: vi.fn() }))
vi.mock('../InspectionTable', () => ({ default: () => null }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))

import InspectionDashboard from '../InspectionDashboard'

const DEFAULT = { start: '2026-09-22', end: '2026-10-06' }
type Store = { id: string; name: string; ds_count: number; ns_count: number; augment_count: number; client_id: string | null; has_authorized?: boolean }
const store = (over: Partial<Store>): Store => ({
  id: 's1', name: 'Store 1', ds_count: 0, ns_count: 0, augment_count: 0, client_id: 'c1', ...over,
})
function renderWith(stores: Store[]) {
  return render(
    <InspectionDashboard
      allRecords={[]} isElevated stores={stores} clients={[{ id: 'c1', name: 'McDonalds' }]} employees={[]}
      saStoreAssignments={stores.map((s) => ({ sa_id: 'sa1', store_id: s.id }))} monthlyScores={{}}
      today="2026-10-06" range={DEFAULT} baselineRange={DEFAULT}
    />,
  )
}

describe('InspectionDashboard — Unguarded Posts source', () => {
  it('has_authorized=false is unguarded even with stale non-zero static counts (IDOF nets to 0)', () => {
    renderWith([store({ ds_count: 1, ns_count: 1, has_authorized: false })])
    expect(screen.getByText('Unguarded Post')).toBeTruthy()
  })
  it('has_authorized=true is guarded even with zero static counts', () => {
    renderWith([store({ has_authorized: true })])
    expect(screen.queryByText('Unguarded Post')).toBeNull()
  })
  it('no has_authorized: falls back to the static counts', () => {
    renderWith([store({})])
    expect(screen.getByText('Unguarded Post')).toBeTruthy()
  })
})
