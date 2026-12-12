// __tests__/lib/movements/status-transitions.test.ts
import { describe, it, expect, vi } from 'vitest'

// transitionMovement (tested in the last describe block) builds its own Supabase
// client via createClient(). Mock it so the funnel runs without a live DB: every
// `.from(...).select(...).eq(...).maybeSingle()` resolves to a request_back_to_duty
// row (no guard_id, so findDuplicateMovement short-circuits to null). This is
// enough for the RBTD→acknowledged guard, which returns before any write.
vi.mock('@/lib/supabase/server', () => {
  const rbtdRow = { data: { movement_type: 'request_back_to_duty' }, error: null }
  const builder: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'update', 'in']) {
    builder[m] = vi.fn(() => builder)
  }
  builder.maybeSingle = vi.fn(async () => rbtdRow)
  builder.single = vi.fn(async () => rbtdRow)
  return {
    createClient: vi.fn(async () => ({
      from: vi.fn(() => builder),
      rpc: vi.fn(async () => ({ data: false, error: null })),
    })),
  }
})

import {
  isAllowedMovementTransition,
  isRevertingTransition,
  transitionMovement,
} from '@/lib/movements/status-transitions'

describe('isAllowedMovementTransition', () => {
  // 'on_sick_leave' is a neutral leave type: keeps all base edges but has no
  // type-restricted targets (not RBTD, not borrowed), so it exercises the base
  // map without any carve-out interference.
  it('allows pending → acknowledged', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'acknowledged')).toBe(true)
  })
  it('allows pending → flagged', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'flagged')).toBe(true)
  })
  it('allows pending → cancelled', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'cancelled')).toBe(true)
  })
  it('allows flagged → pending (resubmit)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'flagged', 'pending')).toBe(true)
  })
  it('allows flagged → cancelled', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'flagged', 'cancelled')).toBe(true)
  })
  it('allows acknowledged → cancelled', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'acknowledged', 'cancelled')).toBe(true)
  })
  it('allows acknowledged → pending (undo my acknowledgment)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'acknowledged', 'pending')).toBe(true)
  })
  it('blocks cancelled → anything (terminal)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'cancelled', 'pending')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'cancelled', 'acknowledged')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'cancelled', 'flagged')).toBe(false)
  })
  it('allows acknowledged → flagged (lateral move between two applied states)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'acknowledged', 'flagged')).toBe(true)
  })
  it('allows flagged → acknowledged (symmetric lateral move)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'flagged', 'acknowledged')).toBe(true)
  })
  it('blocks no-op transitions', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'pending')).toBe(false)
  })
})

describe('RBTD lifecycle transitions (Phase 2)', () => {
  // approved_back_to_duty and back_to_duty are TYPE_RESTRICTED to
  // 'request_back_to_duty', so these assertions use that type.
  it('allows the approve path from pending and flagged', () => {
    expect(isAllowedMovementTransition('request_back_to_duty', 'pending', 'approved_back_to_duty')).toBe(true)
    expect(isAllowedMovementTransition('request_back_to_duty', 'flagged', 'approved_back_to_duty')).toBe(true)
  })
  it('allows undo-approval and cancel from approved_back_to_duty', () => {
    expect(isAllowedMovementTransition('request_back_to_duty', 'approved_back_to_duty', 'pending')).toBe(true)
    expect(isAllowedMovementTransition('request_back_to_duty', 'approved_back_to_duty', 'cancelled')).toBe(true)
  })
  it('allows the AO auto-advance and its reversal', () => {
    expect(isAllowedMovementTransition('request_back_to_duty', 'approved_back_to_duty', 'back_to_duty')).toBe(true)
    expect(isAllowedMovementTransition('request_back_to_duty', 'back_to_duty', 'approved_back_to_duty')).toBe(true)
  })
  it('keeps RBTD statuses out of the regular-leave edges', () => {
    // approved_back_to_duty → acknowledged: base map doesn't list it, so any type returns false.
    // back_to_duty → pending/cancelled: base map doesn't list them, so any type returns false.
    expect(isAllowedMovementTransition('on_sick_leave', 'approved_back_to_duty', 'acknowledged')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'back_to_duty', 'pending')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'back_to_duty', 'cancelled')).toBe(false)
  })
})

describe('needs_review transitions (Phase 3)', () => {
  it('offers the admin resolutions from needs_review', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'needs_review', 'acknowledged')).toBe(true)
    expect(isAllowedMovementTransition('on_sick_leave', 'needs_review', 'flagged')).toBe(true)
    expect(isAllowedMovementTransition('on_sick_leave', 'needs_review', 'pending')).toBe(true)
    expect(isAllowedMovementTransition('on_sick_leave', 'needs_review', 'cancelled')).toBe(true)
  })
  it('keeps flag→pending (un-flag) allowed and acknowledged↔flagged lateral moves allowed', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'flagged', 'pending')).toBe(true)
    expect(isAllowedMovementTransition('on_sick_leave', 'acknowledged', 'flagged')).toBe(true)
    expect(isAllowedMovementTransition('on_sick_leave', 'flagged', 'acknowledged')).toBe(true)
  })
  it('does not allow needs_review as a manual target from pending/acknowledged', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'needs_review')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'acknowledged', 'needs_review')).toBe(false)
  })
})

// Defense-in-depth: the allow-list permits every other caller to land on
// `acknowledged`, but a Request Back to Duty has its own approve lifecycle, so
// the funnel itself (not just the ⋯ menu / pill, which omit Acknowledge for
// RBTD rows) must reject the transition — proving no path (bulk-ack, keyboard,
// a future caller) can orphan the AWOL case the RBTD closes.
describe('transitionMovement — RBTD never enters acknowledged (central funnel guard)', () => {
  const base = { actorId: 'admin-uid', actorRole: 'admin' as const }

  it('rejects pending → acknowledged for a request_back_to_duty row', async () => {
    const r = await transitionMovement({ ...base, movementId: 'rbtd-1', fromStatus: 'pending', toStatus: 'acknowledged' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/Approve \(Back to Duty\)/)
  })

  it('rejects flagged → acknowledged (lateral that pre-loads no row, so the guard fetches the type)', async () => {
    const r = await transitionMovement({ ...base, movementId: 'rbtd-1', fromStatus: 'flagged', toStatus: 'acknowledged' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/cannot be acknowledged/)
  })
})

describe('deployed status (Spec A A2)', () => {
  it('allows deployed → cancelled (the only exit)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'deployed', 'cancelled')).toBe(true)
  })
  it('blocks every other deployed edge', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'deployed', 'pending')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'deployed', 'acknowledged')).toBe(false)
    expect(isAllowedMovementTransition('on_sick_leave', 'deployed', 'back_to_duty')).toBe(false)
  })
  it('treats deployed → cancelled as a reverting transition', () => {
    expect(isRevertingTransition('deployed', 'cancelled')).toBe(true)
  })
  it('is not reachable as a manual transition target from any status', () => {
    for (const from of ['pending', 'needs_review', 'flagged', 'acknowledged', 'approved_back_to_duty', 'back_to_duty'] as const) {
      expect(isAllowedMovementTransition('on_sick_leave', from, 'deployed')).toBe(false)
    }
  })
})
