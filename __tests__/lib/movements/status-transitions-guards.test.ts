// __tests__/lib/movements/status-transitions-guards.test.ts
//
// Funnel guards added / generalized by Batch A (post-#255 review hotfix)
// and Batch B (type-aware transitions):
//   1. Discipline-case RBTD approval (pending|flagged → approved_back_to_duty)
//      is rejected without a written note — every caller (pill, ⋯ menu,
//      keyboard, widget) flows through this one gate.
//   2. The row pre-load FAILS CLOSED for EVERY transition: when the pre-load
//      SELECT errors, the transition is rejected regardless of which edge
//      was requested (Batch B generalized Batch A's acknowledged-path fix
//      to all paths — no transition can proceed type-blind).
//
// Unlike status-transitions.test.ts (fixed mock row), this file's mock is
// configurable per test via setMockRow / setMockError.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  error: null as { message: string } | null,
}))

vi.mock('@/lib/supabase/server', () => {
  const builder: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update', 'in']) {
    builder[m] = vi.fn(() => builder)
  }
  builder.maybeSingle = vi.fn(async () => ({ data: mockState.row, error: mockState.error }))
  builder.single = vi.fn(async () => ({ data: mockState.row, error: mockState.error }))
  return {
    createClient: vi.fn(async () => ({
      from: vi.fn(() => builder),
      rpc: vi.fn(async () => ({ data: false, error: null })),
    })),
  }
})

import { MOVEMENT_READ_FAILED, transitionMovement } from '@/lib/movements/status-transitions'

const base = { actorId: 'admin-uid', actorRole: 'admin' as const, movementId: 'mv-1' }

const disciplineRbtd = {
  guard_id: 'g-1',
  movement_type: 'request_back_to_duty',
  detachment_id: null,
  effective_date: '2026-06-01',
  applied_to_status: false,
  prior_status: null,
  prior_detachment_id: null,
  rbtd_leave_type: 'suspended',
  rbtd_is_discipline_case: true,
  borrowed_to_detachment_id: null,
}

beforeEach(() => {
  mockState.row = null
  mockState.error = null
})

describe('discipline-case RBTD approval requires a written note', () => {
  it('rejects pending → approved_back_to_duty without a note', async () => {
    mockState.row = disciplineRbtd
    const r = await transitionMovement({
      ...base, fromStatus: 'pending', toStatus: 'approved_back_to_duty',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/discipline case/)
  })

  it('rejects flagged → approved_back_to_duty without a note', async () => {
    mockState.row = disciplineRbtd
    const r = await transitionMovement({
      ...base, fromStatus: 'flagged', toStatus: 'approved_back_to_duty',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/discipline case/)
  })

  it('rejects a whitespace-only note (not a real note)', async () => {
    mockState.row = disciplineRbtd
    const r = await transitionMovement({
      ...base, fromStatus: 'pending', toStatus: 'approved_back_to_duty', reason: '   ',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/discipline case/)
  })

  it('passes the gate when a note is supplied (fails later at the write lock, not the gate)', async () => {
    mockState.row = disciplineRbtd
    const r = await transitionMovement({
      ...base, fromStatus: 'pending', toStatus: 'approved_back_to_duty',
      reason: 'Reviewed with supervisor; suspension served.',
    })
    // The mock can't satisfy the optimistic-lock write, so the call still
    // fails — but past the gate (the error is NOT the discipline rejection).
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).not.toMatch(/discipline case/)
  })

  it('does not gate a NON-discipline RBTD approval without a note', async () => {
    mockState.row = { ...disciplineRbtd, rbtd_is_discipline_case: false }
    const r = await transitionMovement({
      ...base, fromStatus: 'pending', toStatus: 'approved_back_to_duty',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).not.toMatch(/discipline case/)
  })
})

describe('row pre-load fails closed for every transition', () => {
  it('rejects flagged → acknowledged when the row pre-load SELECT errors', async () => {
    mockState.row = null
    mockState.error = { message: 'connection reset' }
    const r = await transitionMovement({
      ...base, fromStatus: 'flagged', toStatus: 'acknowledged',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe(MOVEMENT_READ_FAILED) // fixed text, never the raw 'connection reset'
  })

  it('rejects flagged → acknowledged when the row is missing', async () => {
    mockState.row = null
    const r = await transitionMovement({
      ...base, fromStatus: 'flagged', toStatus: 'acknowledged',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/not found/)
  })

  it('still rejects flagged → acknowledged for an RBTD row (guard intact after the restructure)', async () => {
    mockState.row = disciplineRbtd
    const r = await transitionMovement({
      ...base, fromStatus: 'flagged', toStatus: 'acknowledged',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/cannot be acknowledged/)
  })

  it('rejects pending → cancelled when the row pre-load SELECT errors (previously DB-free path)', async () => {
    mockState.row = null
    mockState.error = { message: 'connection reset' }
    const r = await transitionMovement({
      ...base, fromStatus: 'pending', toStatus: 'cancelled', actorRole: 'admin', actorId: 'admin-uid', movementId: 'mv-1',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe(MOVEMENT_READ_FAILED) // fixed text, never the raw 'connection reset'
  })
})
