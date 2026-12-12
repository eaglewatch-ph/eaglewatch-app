// Closed-store checks (3b-1 X3): the movement detail page shows a "Closed" chip beside the store of a PENDING movement whose store has
// since closed (with the closing day), and nothing for an open store or a movement that is no longer pending.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const state = vi.hoisted(() => ({
  movement: null as Record<string, unknown> | null,
  detachments: [] as Array<Record<string, unknown>>,
  detSelect: '' as string,
}))

function makeQuery(table: string) {
  const q: Record<string, unknown> = {}
  q.select = (s: string) => { if (table === 'detachments') state.detSelect = s; return q }
  q.eq = () => q
  q.in = () => q
  q.overlaps = () => q
  q.order = () => q
  q.maybeSingle = () => Promise.resolve({
    data: table === 'guard_movement_reports' ? state.movement : table === 'employees' ? { full_name: 'Juan Dela Cruz', guard_code: 'G-1', position: 'SG', status: 'on_duty' } : null,
    error: null,
  })
  q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve({ data: table === 'detachments' ? state.detachments : [], count: 0, error: null }).then(resolve, reject)
  return q
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => makeQuery(t) }) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isSuperAdmin: false, userId: 'u1' }),
  canEditDiscipline: () => false,
  canEditSection: () => true,
  canActOnAutoFiledResignation: () => false,
}))
vi.mock('@/lib/movements/resolve-user-names', () => ({ resolveUserNames: async () => new Map() }))
vi.mock('@/lib/awol/links', () => ({ getRelatedAwolCaseForMovement: async () => null, awolCaseHref: () => '', formatNoticeSequence: () => '' }))
vi.mock('@/lib/page-titles', () => ({ movementGuardNameForTitle: async () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0 }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('../AdminEditPanel', () => ({ default: () => null }))
vi.mock('../MovementTimeline', () => ({ default: () => null }))
vi.mock('../MovementStatusHistory', () => ({ default: () => null }))
vi.mock('@/components/movements/DeleteMovementButton', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementChip', () => ({ default: () => null }))
vi.mock('@/components/movements/SystemFiledBadge', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementStatusActions', () => ({ default: () => null }))
vi.mock('@/components/CopyLinkButton', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))

import MovementDetail from '../page'

const DETS = [
  { id: 'd-open', name: 'Open Store', status: 'operational', end_date: null },
  { id: 'd-closed', name: 'Closed Store', status: 'terminated', end_date: '2026-10-03' },
]
const movement = (over: Record<string, unknown>) => ({
  id: 'm1', guard_id: 'g1', movement_type: 'assignment_order', review_status: 'pending', detachment_id: 'd-closed',
  created_at: '2026-10-01T00:00:00Z', submitted_by: null, reviewer_id: null, edited_by: null, photo_urls: [], ...over,
})
async function renderPage() {
  const tree = await MovementDetail({ params: Promise.resolve({ id: 'm1' }) })
  return render(tree)
}

beforeEach(() => { state.detachments = DETS; state.detSelect = '' })
afterEach(cleanup)

describe('movement detail page: closed store chip (X3)', () => {
  it('reads status and end_date with the store list', async () => {
    state.movement = movement({})
    await renderPage()
    expect(state.detSelect).toMatch(/status/)
    expect(state.detSelect).toMatch(/end_date/)
  })

  it('pending movement on a closed store: the Closed chip with the closing day beside the store name', async () => {
    state.movement = movement({})
    await renderPage()
    expect(screen.getByText(/Closed Store/)).toBeTruthy()
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(document.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-03')
  })

  it('pending movement on an open store: no chip', async () => {
    state.movement = movement({ detachment_id: 'd-open' })
    await renderPage()
    expect(screen.queryByText('Closed')).toBeNull()
  })

  it('an acknowledged movement on a closed store: no chip', async () => {
    state.movement = movement({ review_status: 'acknowledged' })
    await renderPage()
    expect(screen.queryByText('Closed')).toBeNull()
  })
})
