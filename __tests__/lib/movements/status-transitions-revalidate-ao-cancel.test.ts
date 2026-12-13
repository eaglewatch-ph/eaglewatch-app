// Cancelling an assignment_order walks its linked RBTD back (back_to_duty →
// approved_back_to_duty) inside the same gm_commit_transition call. The linked
// RBTD's own post-commit fan-out must inherit the outer `revalidate` choice —
// otherwise the queue's Cancel (revalidate: false, caller router.refresh()es)
// still pays a second render. Drives the success path and asserts the walk-back
// really was committed (RPC reply `linked: 'updated'`), so the no-revalidate
// assertion can't pass vacuously. A `not_found` walk-back fans out nothing.

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  // maybeSingle() answers, in call order: AO row load, linked-RBTD lookup, the
  // employees read for the walk-back's prior_status fallback.
  answers: [] as unknown[],
  plans: [] as Array<Record<string, any>>,
  rpcReply: { status: 'committed', linked: 'updated' } as Record<string, unknown>,
  // Replies for the commit RPC after the first one (the race retry); an empty queue repeats rpcReply.
  rpcReplies: [] as Array<{ data?: Record<string, unknown>; error?: Record<string, unknown> | null; status?: number }>,
  // Answer to the "another open RBTD for this guard" lookup (the awaited query filtered by review_status IN open set).
  otherOpen: { data: [], error: null } as { data: Array<{ id: string }> | null; error: unknown },
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { movement: { review: 'movement.review' } },
}))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: vi.fn(async () => undefined),
  movementNotificationEventForEdge: vi.fn(() => null),
}))

vi.mock('@/lib/supabase/server', () => {
  const builder: Record<string, unknown> = {}
  let openSetQuery = false
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'insert', 'update', 'neq']) {
    builder[m] = vi.fn(() => builder)
  }
  builder.in = vi.fn((col: string) => { if (col === 'review_status') openSetQuery = true; return builder })
  builder.maybeSingle = vi.fn(async () => ({ data: mocks.answers.shift() ?? null, error: null }))
  builder.then = (resolve: (v: unknown) => unknown) => {
    if (openSetQuery) { openSetQuery = false; return resolve(mocks.otherOpen) }
    return resolve({ data: [{ id: 'x' }], error: null })
  }
  return { createClient: vi.fn(async () => ({
    from: vi.fn(() => { openSetQuery = false; return builder }),
    rpc: vi.fn(async (_name: string, args: { p: Record<string, any> }) => {
      mocks.plans.push(args.p)
      const next = mocks.rpcReplies.shift()
      if (next) return { data: next.data ?? null, error: next.error ?? null, status: next.status ?? 200 }
      return { data: mocks.rpcReply, error: null, status: 200 }
    }),
  })) }
})

import { transitionMovement, FOLLOW_UP_RBTD_NOT_REVERSED, ONE_OPEN_RBTD_REOPEN_MESSAGE, COMMIT_REFUSED_MESSAGE, OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/status-transitions'

const baseRow = {
  guard_id: 'g-1',
  detachment_id: null,
  effective_date: '2026-06-01',
  applied_to_status: false,
  prior_status: null,
  prior_detachment_id: null,
  rbtd_leave_type: null,
  rbtd_is_discipline_case: false,
  borrowed_to_detachment_id: null,
}

function queueAoCancelWithLinkedRbtd() {
  mocks.answers.push(
    { ...baseRow, movement_type: 'assignment_order' },
    { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: 'on_sick_leave' },
  )
}

const cancelAo = {
  movementId: 'ao-1',
  fromStatus: 'pending' as const,
  toStatus: 'cancelled' as const,
  actorId: 'admin-uid',
  actorRole: 'admin' as const,
}

beforeEach(() => {
  mocks.revalidatePath.mockClear()
  mocks.answers.length = 0
  mocks.plans.length = 0
  mocks.rpcReplies.length = 0
  mocks.otherOpen = { data: [], error: null }
  mocks.rpcReply = { status: 'committed', linked: 'updated' }
})

describe('transitionMovement AO cancel → linked RBTD walk-back inherits revalidate', () => {
  it('revalidate: false — neither the AO nor the linked RBTD walk-back revalidates', async () => {
    queueAoCancelWithLinkedRbtd()
    const r = await transitionMovement({ ...cancelAo, revalidate: false })
    expect(r.ok).toBe(true)
    // The walk-back was committed in the same call: one RPC whose linked part writes approved_back_to_duty.
    expect(mocks.plans).toHaveLength(1)
    expect(mocks.plans[0]).not.toHaveProperty('linked') // the database derives the walk-back from the stored link
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('default — both levels fan out (the RBTD detail path included)', async () => {
    queueAoCancelWithLinkedRbtd()
    const r = await transitionMovement(cancelAo)
    expect(r.ok).toBe(true)
    const paths = mocks.revalidatePath.mock.calls.map((c) => c[0])
    expect(paths).toContain('/dashboard/admin/deployment/guard-movement/ao-1')
    expect(paths).toContain('/dashboard/admin/deployment/guard-movement/rbtd-1')
  })

  it('linked not_found — only the AO fans out (no effects for a walk-back that wrote nothing)', async () => {
    queueAoCancelWithLinkedRbtd()
    mocks.rpcReply = { status: 'committed', linked: 'not_found' }
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true })
    const paths = mocks.revalidatePath.mock.calls.map((c) => c[0])
    expect(paths).toContain('/dashboard/admin/deployment/guard-movement/ao-1')
    expect(paths).not.toContain('/dashboard/admin/deployment/guard-movement/rbtd-1')
  })
})

// #2609 PR 3a: the database allows ONE open back-to-duty request per guard (index gmr_one_open_rbtd_per_guard), so the walk-back that reopens the
// closed request is skipped when another is open (spec 9.5: the cancel still succeeds).
const INDEX_REPLY = { error: { code: '23505', message: 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"' }, status: 409 }
describe('transitionMovement AO cancel — one open back-to-duty request per guard', () => {
  // Catches the walk-back being sent while another request is open: the whole cancel would fail with 23505.
  it('another open RBTD → the commit carries no linked, the cancel succeeds with the not-reversed follow-up', async () => {
    queueAoCancelWithLinkedRbtd()
    mocks.otherOpen = { data: [{ id: 'rbtd-2' }], error: null }
    mocks.rpcReply = { status: 'committed', linked: 'skipped' } // what the database answers when the one-open index refuses the walk-back
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true })
    expect((r as { followUp?: string }).followUp).toContain(FOLLOW_UP_RBTD_NOT_REVERSED)
    expect(mocks.plans).toHaveLength(1)
    expect(mocks.plans[0]).not.toHaveProperty('linked')
  })
  // Catches a failed look reading as "none open" (fails open).
  it('a failed lookup behaves the same (never assumes none)', async () => {
    queueAoCancelWithLinkedRbtd()
    mocks.otherOpen = { data: null, error: { message: 'boom' } }
    mocks.rpcReply = { status: 'committed', linked: 'skipped' }
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true })
    expect((r as { followUp?: string }).followUp).toContain(FOLLOW_UP_RBTD_NOT_REVERSED)
    expect(mocks.plans[0]).not.toHaveProperty('linked')
  })
  // Catches "try the cancel again" advice when no walk-back was sent (e.g. a resubmit of a row retyped into a request).
  it('23505 naming the index with NO linked → the reopen sentence, one call', async () => {
    mocks.answers.push({ ...baseRow, movement_type: 'assignment_order' })
    mocks.rpcReplies.push(INDEX_REPLY)
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: false, error: ONE_OPEN_RBTD_REOPEN_MESSAGE })
    expect(mocks.plans).toHaveLength(1)
  })
  // Catches every unique violation being worded as the open-request rule.
  it('a different 23505 → the generic refusal', async () => {
    queueAoCancelWithLinkedRbtd()
    mocks.rpcReplies.push({ error: { code: '23505', message: 'duplicate key value violates unique constraint "other_idx"' }, status: 409 })
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(mocks.plans).toHaveLength(1)
  })
})
