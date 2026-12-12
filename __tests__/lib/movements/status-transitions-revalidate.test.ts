// transitionMovement's revalidatePath fan-out is opt-out via `revalidate: false`
// (the queue actions router.refresh() themselves; a revalidatePath in an action
// adds a second full render). Drives the SUCCESS path (pending → withdrawn on a
// plain row) twice and asserts ok both times, so a never-reached success can't
// pass vacuously.

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { movement: { review: 'movement.review' } },
}))

const ROW = {
  guard_id: 'g-1',
  movement_type: 'on_sick_leave',
  detachment_id: null,
  effective_date: '2026-06-01',
  applied_to_status: false,
  prior_status: null,
  prior_detachment_id: null,
  rbtd_leave_type: null,
  rbtd_is_discipline_case: false,
  borrowed_to_detachment_id: null,
}

vi.mock('@/lib/supabase/server', () => {
  const builder: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update', 'in', 'insert']) {
    builder[m] = vi.fn(() => builder)
  }
  builder.maybeSingle = vi.fn(async () => ({ data: ROW, error: null }))
  // (writes no longer go through the builder; kept for any awaited read)
  builder.then = (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'mv-1' }], error: null })
  // every write rides the single gm_commit_transition RPC
  return { createClient: vi.fn(async () => ({
    from: vi.fn(() => builder),
    rpc: vi.fn(async () => ({ data: { status: 'committed', linked: null }, error: null, status: 200 })),
  })) }
})

import { transitionMovement } from '@/lib/movements/status-transitions'

const args = {
  movementId: 'mv-1',
  fromStatus: 'pending' as const,
  toStatus: 'withdrawn' as const,
  actorId: 'admin-uid',
  actorRole: 'admin' as const,
  reason: 'filed by mistake',
}

beforeEach(() => {
  mocks.revalidatePath.mockClear()
})

describe('transitionMovement revalidate flag', () => {
  it('default: fans out revalidatePath to queue, detail and roster', async () => {
    const r = await transitionMovement(args)
    expect(r.ok).toBe(true)
    expect(mocks.revalidatePath.mock.calls.map((c) => c[0])).toEqual([
      '/dashboard/admin/deployment/guard-movement',
      '/dashboard/admin/deployment/guard-movement/mv-1',
      '/dashboard/supervisors-portal/roster',
    ])
  })

  it('revalidate: true behaves like the default', async () => {
    const r = await transitionMovement({ ...args, revalidate: true })
    expect(r.ok).toBe(true)
    expect(mocks.revalidatePath).toHaveBeenCalledTimes(3)
  })

  it('revalidate: false skips the fan-out and still succeeds', async () => {
    const r = await transitionMovement({ ...args, revalidate: false })
    expect(r.ok).toBe(true)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
