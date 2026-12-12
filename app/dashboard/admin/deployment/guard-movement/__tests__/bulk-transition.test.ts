import { beforeEach, describe, expect, it, vi } from 'vitest'

// bulkTransitionMovements: ONE chunked status read, the shared eligibility check per row,
// and the funnel's post-commit flags copied onto each row's result.

const mocks = vi.hoisted(() => ({
  transitionMovement: vi.fn(),
  gate: vi.fn(),
  rows: [] as Array<Record<string, unknown>>,
  readError: null as null | { message: string; code?: string },
  selects: [] as string[],
  inCalls: [] as string[][],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/status-transitions', () => ({
  transitionMovement: mocks.transitionMovement,
  statusForMovement: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: mocks.gate,
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(), canViewSection: vi.fn(), canEditSection: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: {},
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      if (table !== 'guard_movement_reports') throw new Error(`unexpected table ${table}`)
      let chunk: string[] = []
      const q: Record<string, unknown> = {}
      q.select = (cols: string) => {
        mocks.selects.push(cols)
        return q
      }
      q.in = (_c: string, ids: string[]) => {
        chunk = ids
        mocks.inCalls.push(ids)
        return q
      }
      q.order = () => q
      q.range = async (from: number, to: number) => {
        if (mocks.readError) return { data: null, error: mocks.readError }
        return { data: mocks.rows.filter((r) => chunk.includes(r.id as string)).slice(from, to + 1), error: null }
      }
      return q
    },
  }),
}))

import { bulkTransitionMovements } from '../actions'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { ROSTER_IMPORT_NOTES_PREFIX, SYSTEM_FILED_IMPORT_RETURN_REFUSAL } from '@/lib/movements/system-filed'

const ao = (id: string, over: Record<string, unknown> = {}) => ({
  id, review_status: 'pending', movement_type: 'assignment_order', rbtd_is_discipline_case: false, ...over,
})
const okResult = { ok: true, movementId: 'x', appliedToStatus: true, flaggedAsDuplicate: false, revertedToPriorState: false }

beforeEach(() => {
  mocks.transitionMovement.mockReset().mockResolvedValue(okResult)
  mocks.gate.mockReset().mockResolvedValue({ ok: true })
  mocks.rows = []
  mocks.readError = null
  mocks.selects = []
  mocks.inCalls = []
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('bulkTransitionMovements', () => {
  it('a failed status/discipline read writes NOTHING (even when a reason is supplied)', async () => {
    mocks.rows = [ao('a'), ao('b')]
    mocks.readError = { message: 'boom', code: 'XX000' }
    for (const input of [
      { ids: ['a', 'b'], toStatus: 'acknowledged' as const },
      { ids: ['a', 'b'], toStatus: 'approved_back_to_duty' as const, reason: 'because' },
      { ids: ['a', 'b'], toStatus: 'cancelled' as const, reason: 'because' },
    ]) {
      expect(await bulkTransitionMovements(input)).toEqual({
        ok: false,
        error: 'Could not read the movements. Nothing was changed.',
      })
    }
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('reads every row in ONE select for 3 ids (no per-row status query)', async () => {
    mocks.rows = [ao('a'), ao('b'), ao('c')]
    const r = await bulkTransitionMovements({ ids: ['a', 'b', 'c'], toStatus: 'acknowledged' })
    expect(r).toEqual({ ok: true, results: [{ id: 'a', ok: true }, { id: 'b', ok: true }, { id: 'c', ok: true }] })
    expect(mocks.selects).toEqual(['id, review_status, movement_type, rbtd_is_discipline_case, submitted_by, notes'])
    expect(mocks.inCalls).toEqual([['a', 'b', 'c']])
    // each row goes with its OWN status as fromStatus
    expect(mocks.transitionMovement.mock.calls.map((c) => c[0].fromStatus)).toEqual(['pending', 'pending', 'pending'])
  })

  it.each(['acknowledged', 'approved_back_to_duty', 'flagged', 'cancelled'] as const)(
    'a roster-import return is skipped with the fixed reason for %s, and no transition is attempted',
    async (toStatus) => {
      mocks.rows = [
        ao('a'),
        ao('imp', { submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)` }),
      ]
      const r = await bulkTransitionMovements({ ids: ['a', 'imp'], toStatus, reason: 'because' })
      expect(r).toMatchObject({ ok: true })
      if (!r.ok) return
      expect(r.results[1]).toEqual({ id: 'imp', ok: false, skipped: true, error: SYSTEM_FILED_IMPORT_RETURN_REFUSAL })
      expect(mocks.transitionMovement.mock.calls.map((c) => c[0].movementId)).not.toContain('imp')
    },
  )

  it('a missing row is "Movement not found" and nothing is attempted for it', async () => {
    mocks.rows = [ao('a')]
    const r = await bulkTransitionMovements({ ids: ['a', 'gone'], toStatus: 'acknowledged' })
    expect(r).toEqual({ ok: true, results: [{ id: 'a', ok: true }, { id: 'gone', ok: false, error: 'Movement not found' }] })
    expect(mocks.transitionMovement).toHaveBeenCalledTimes(1)
  })

  it('an ineligible row (Acknowledge on an RBTD) is skipped with the reason, no transition', async () => {
    mocks.rows = [ao('a'), ao('r', { movement_type: 'request_back_to_duty' })]
    const r = await bulkTransitionMovements({ ids: ['a', 'r'], toStatus: 'acknowledged' })
    expect(r).toMatchObject({ ok: true })
    if (!r.ok) return
    expect(r.results[0]).toEqual({ id: 'a', ok: true })
    expect(r.results[1]).toMatchObject({ id: 'r', ok: false, skipped: true })
    expect(r.results[1].error).toMatch(/can't be acknowledged in bulk/)
    expect(mocks.transitionMovement).toHaveBeenCalledTimes(1)
  })

  it('a discipline-case RBTD is skipped with the per-verb note (acknowledge and approve)', async () => {
    mocks.rows = [ao('d', { movement_type: 'request_back_to_duty', rbtd_is_discipline_case: true })]
    const ack = await bulkTransitionMovements({ ids: ['d'], toStatus: 'acknowledged' })
    const app = await bulkTransitionMovements({ ids: ['d'], toStatus: 'approved_back_to_duty' })
    expect(ack.ok && ack.results[0]).toEqual({
      id: 'd', ok: false, skipped: true,
      error: 'Discipline-case RBTDs must be acknowledged individually with a written note.',
    })
    expect(app.ok && app.results[0]).toEqual({
      id: 'd', ok: false, skipped: true,
      error: 'Discipline-case RBTDs must be approved individually with a written note.',
    })
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('approving a flagged RBTD uses its own status as the from-status', async () => {
    mocks.rows = [ao('r', { movement_type: 'request_back_to_duty', review_status: 'flagged' })]
    const r = await bulkTransitionMovements({ ids: ['r'], toStatus: 'approved_back_to_duty' })
    expect(r).toEqual({ ok: true, results: [{ id: 'r', ok: true }] })
    expect(mocks.transitionMovement.mock.calls[0][0]).toMatchObject({ fromStatus: 'flagged', toStatus: 'approved_back_to_duty' })
  })

  it('a caller-supplied fromStatus wins over the row status', async () => {
    mocks.rows = [ao('a')]
    await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged', fromStatus: 'pending' })
    expect(mocks.transitionMovement.mock.calls[0][0].fromStatus).toBe('pending')
  })

  it('copies `outcomeUnknown` and keeps the funnel\'s fixed message', async () => {
    mocks.rows = [ao('a')]
    mocks.transitionMovement.mockResolvedValue({
      ok: false, error: 'Outcome unknown — open the movement to check', outcomeUnknown: true,
    })
    const r = await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged' })
    expect(r).toEqual({
      ok: true,
      results: [{ id: 'a', ok: false, error: 'Outcome unknown — open the movement to check', outcomeUnknown: true }],
    })
  })

  it('a plain failure carries neither flag', async () => {
    mocks.rows = [ao('a')]
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'Row changed' })
    const r = await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged' })
    expect(r).toEqual({ ok: true, results: [{ id: 'a', ok: false, error: 'Row changed' }] })
  })

  it('an ok transition that parked the row as a duplicate reports flaggedAsDuplicate', async () => {
    mocks.rows = [ao('a')]
    mocks.transitionMovement.mockResolvedValue({ ...okResult, flaggedAsDuplicate: true })
    const r = await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged' })
    expect(r).toEqual({ ok: true, results: [{ id: 'a', ok: true, flaggedAsDuplicate: true }] })
  })

  it('an ok transition with a followUp carries it onto the row', async () => {
    mocks.rows = [ao('a')]
    mocks.transitionMovement.mockResolvedValue({ ...okResult, followUp: 'Linked back-to-duty request was not reversed — open it to reconcile' })
    const r = await bulkTransitionMovements({ ids: ['a'], toStatus: 'cancelled', reason: 'dup' })
    expect(r).toEqual({
      ok: true,
      results: [{ id: 'a', ok: true, followUp: 'Linked back-to-duty request was not reversed — open it to reconcile' }],
    })
  })

  it('more than GM_CHUNK * 2 ids is refused before anything is read', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `id${i}`)
    expect(await bulkTransitionMovements({ ids, toStatus: 'acknowledged' })).toEqual({
      ok: false, error: 'Too many rows in one request.',
    })
    expect(mocks.selects).toEqual([])
    // exactly 50 is fine and is read in one chunk (<= 50 ids per .in())
    mocks.rows = ids.slice(0, 50).map((i) => ao(i))
    const r = await bulkTransitionMovements({ ids: ids.slice(0, 50), toStatus: 'acknowledged' })
    expect(r.ok && r.results.length).toBe(50)
    expect(mocks.inCalls.every((c) => c.length <= 50)).toBe(true)
  })

  it('the too-many-rows check runs AFTER the gate: a denied caller gets the gate error', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'No access' })
    const ids = Array.from({ length: 51 }, (_, i) => `id${i}`)
    expect(await bulkTransitionMovements({ ids, toStatus: 'acknowledged' })).toEqual({ ok: false, error: 'No access' })
  })

  it('an unsupported target is refused', async () => {
    mocks.rows = [ao('a')]
    expect(await bulkTransitionMovements({ ids: ['a'], toStatus: 'withdrawn' })).toEqual({
      ok: false, error: 'Unsupported bulk transition.',
    })
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('a denied gate reads and writes nothing', async () => {
    mocks.gate.mockResolvedValue({ ok: false, error: 'No access' })
    mocks.rows = [ao('a')]
    expect(await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged' })).toEqual({ ok: false, error: 'No access' })
    expect(mocks.selects).toEqual([])
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('still demands a reason to flag', async () => {
    expect(await bulkTransitionMovements({ ids: ['a'], toStatus: 'flagged', reason: '  ' })).toEqual({
      ok: false, error: 'Bulk flag requires a non-empty reason.',
    })
  })
})

describe('bulkTransitionMovements: the closed-store guard (#1778)', () => {
  const closed = {
    kind: 'revert' as const, canConfirm: true, detachmentId: 'd-closed', detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic',
  }

  it('never forwards a confirm: no call carries confirmClosedStore, even if the input smuggles one', async () => {
    mocks.rows = [ao('a', { review_status: 'acknowledged' })]
    await bulkTransitionMovements({ ids: ['a'], toStatus: 'cancelled', reason: 'x', confirmClosedStore: true } as never)
    expect(mocks.transitionMovement.mock.calls[0][0]).not.toHaveProperty('confirmClosedStore')
  })

  it('a storeClosed refusal is a SKIPPED row ("needs your decision"), the rest of the batch still runs, counts intact', async () => {
    mocks.rows = [ao('a', { review_status: 'acknowledged' }), ao('b', { review_status: 'acknowledged' }), ao('c', { review_status: 'acknowledged' })]
    mocks.transitionMovement
      .mockResolvedValueOnce(okResult)
      .mockResolvedValueOnce({ ok: false, error: 'Juan Synthetic would go back to Alpha Mall, which closed on October 31, 2026. Reopen the store first, or confirm to put the guard back without a store.', storeClosed: closed })
      .mockResolvedValueOnce(okResult)
    const r = await bulkTransitionMovements({ ids: ['a', 'b', 'c'], toStatus: 'cancelled', reason: 'x' })
    expect(r).toMatchObject({ ok: true })
    if (!r.ok) return
    expect(r.results).toHaveLength(3)
    expect(r.results[0]).toEqual({ id: 'a', ok: true })
    expect(r.results[1]).toMatchObject({ id: 'b', ok: false, skipped: true, storeClosed: true })
    expect(r.results[1].error).toBe(
      "Juan Synthetic would go back to Alpha Mall, which closed on October 31, 2026. This one needs your decision: use its row menu to undo it on its own, then choose to restore the guard without a store.",
    )
    expect(r.results[1]).not.toHaveProperty('outcomeUnknown')
    expect(r.results[2]).toEqual({ id: 'c', ok: true })
    expect(mocks.transitionMovement).toHaveBeenCalledTimes(3)
  })

  it('an apply-kind refusal keeps the funnel text (pick an open store) and is also a skip', async () => {
    mocks.rows = [ao('a')]
    mocks.transitionMovement.mockResolvedValueOnce({
      ok: false,
      error: "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement.",
      storeClosed: { ...closed, kind: 'apply', canConfirm: false },
    })
    const r = await bulkTransitionMovements({ ids: ['a'], toStatus: 'acknowledged' })
    if (!r.ok) throw new Error('unexpected')
    expect(r.results[0]).toEqual({
      id: 'a', ok: false, skipped: true, storeClosed: true,
      error: "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement.",
    })
  })
})
