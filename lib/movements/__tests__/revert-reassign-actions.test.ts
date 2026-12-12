import { beforeEach, describe, expect, it, vi } from 'vitest'

// X2 on every Guard Movement revert surface (3b-1 App-D3): ONE server action, TWO steps, NOT one transaction. (a) is the SAME 3a
// closed-store revert the surface already runs (cancel / resubmit / withdraw, or Borrowed "Return now") with the unassign flag; only
// if (a) committed with the guard store-less, (b) an assignment_order through the shared helper. The four (b) outcomes are separate.

const m = vi.hoisted(() => ({
  gate: { ok: true } as { ok: boolean; error?: string },
  allowed: true,
  target: { id: 'd-open', name: 'Open Mall', status: 'operational' } as Record<string, unknown> | null,
  row: { id: 'mv-1', guard_id: 'g-1' } as Record<string, unknown> | null,
  a: { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: 'x' } as Record<string, unknown>,
  submit: { ok: true, id: 'mv-new', isDuplicate: false } as Record<string, unknown>,
  guardStore: [] as Array<string | null | 'ERR'>,
  calls: [] as string[],
  fd: [] as FormData[],
  opts: [] as Array<Record<string, unknown>>,
  aArgs: [] as Array<Record<string, unknown>>,
  returnFd: [] as FormData[],
  pre: { ok: true, check: { mode: 'enforce', posting: false, state: 'valid', date: null, canOverride: true, blocked: false, enforced: true } } as Record<string, unknown>,
  preArgs: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async (key: string) => { m.calls.push(`gate:${key}`); return m.gate }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: m.allowed })),
  rateLimitError: () => ({ message: 'Too many requests, try again later.' }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => {
  const step = (name: string) => vi.fn(async (a: Record<string, unknown>) => { m.calls.push(`revert:${name}`); m.aArgs.push(a); return m.a })
  return {
    cancelMovement: step('cancel'),
    resubmitMovement: step('resubmit'),
    withdrawMovement: step('withdraw'),
    returnBorrowedMovement: vi.fn(async (fd: FormData) => { m.calls.push('revert:return'); m.returnFd.push(fd); return m.a }),
  }
})
vi.mock('@/lib/movements/licence-gate', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/licence-gate')>()),
  precheckLicencePosting: vi.fn(async (_sb: unknown, guardId: string, patch: Record<string, unknown>) => { m.preArgs.push({ guardId, patch }); return m.pre }),
}))
vi.mock('@/lib/movements/submit', () => ({
  submitMovement: vi.fn(async (fd: FormData, o: Record<string, unknown>) => { m.calls.push('submit'); m.fd.push(fd); m.opts.push(o); return m.submit }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          if (table === 'detachments') return { data: m.target, error: null }
          if (table === 'guard_movement_reports') return { data: m.row, error: null }
          m.calls.push('reread')
          const next = m.guardStore.shift()
          return next === 'ERR' ? { data: null, error: { code: 'XX000' } } : { data: { detachment_id: next ?? null }, error: null }
        },
      }
      return q
    },
  }),
}))

import { revertMovementAndReassign } from '../revert-reassign-actions'

const input = (over: Record<string, unknown> = {}) => ({
  movementId: 'mv-1', kind: 'cancel' as const, fromStatus: 'acknowledged' as const, reason: null, detachmentId: 'd-open', ...over,
})

beforeEach(() => {
  m.gate = { ok: true }
  m.allowed = true
  m.target = { id: 'd-open', name: 'Open Mall', status: 'operational' }
  m.row = { id: 'mv-1', guard_id: 'g-1' }
  m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: 'x' }
  m.submit = { ok: true, id: 'mv-new', isDuplicate: false }
  m.guardStore = []
  m.calls = []; m.fd = []; m.opts = []; m.aArgs = []; m.returnFd = []; m.preArgs = []
  m.pre = { ok: true, check: { mode: 'enforce', posting: false, state: 'valid', date: null, canOverride: true, blocked: false, enforced: true } }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('revertMovementAndReassign', () => {
  it('success: ONE revert with the unassign flag, then ONE assignment order to the picked store through submitMovement', async () => {
    const r = await revertMovementAndReassign(input({ reason: 'wrong store' }))
    expect(r).toMatchObject({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    expect(m.calls).toEqual(['gate:deployment', 'revert:cancel', 'submit'])
    expect(m.aArgs).toEqual([{ id: 'mv-1', fromStatus: 'acknowledged', reason: 'wrong store', confirmClosedStore: true }])
    const fd = m.fd[0]
    expect(fd.get('guardId')).toBe('g-1')
    expect(fd.get('movementType')).toBe('assignment_order')
    expect(fd.get('detachmentId')).toBe('d-open')
    expect(fd.get('effectiveDate')).toBe('2026-11-14')
    // R1-B1: the filing expects the status step (a) restored AND no store (checked under the guard's lock by gm_file_movement_if_unassigned)
    expect(m.opts[0]).toMatchObject({ audience: 'admin', revalidate: false, expectedGuardStatus: 'on_duty', requireNoStore: true })
  })

  it('R2-F1: step (a)\'s other warnings (RBTD not reversed, ...) ride every step (b) outcome as revertWarning; the no-store sentence does not', async () => {
    const RBTD = 'The assignment order was cancelled but its linked back-to-duty request could not be reversed.'
    m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: `${RBTD}; The guard was restored without a store — reassign them.`, otherFollowUp: RBTD }
    const applied = await revertMovementAndReassign(input())
    expect(applied).toMatchObject({ ok: true, outcome: 'reassigned', revertWarning: RBTD })
    expect(JSON.stringify(applied)).not.toContain('restored without a store')
    m.submit = { ok: false, guardChanged: true, error: 'changed' }
    expect(await revertMovementAndReassign(input())).toMatchObject({ outcome: 'guard_changed', revertWarning: RBTD })
    m.submit = { ok: false, error: 'closed' }
    expect(await revertMovementAndReassign(input())).toMatchObject({ outcome: 'store_less', revertWarning: RBTD })
    m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'suspended', otherFollowUp: RBTD }
    expect(await revertMovementAndReassign(input())).toMatchObject({ outcome: 'store_less', revertWarning: RBTD }) // status that cannot take an order
    m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: 'x' }
    m.submit = { ok: true, id: 'mv-new', isDuplicate: false }
    expect(await revertMovementAndReassign(input())).not.toHaveProperty('revertWarning')
  })

  it('resubmit and withdraw run their own existing action with the flag', async () => {
    expect(await revertMovementAndReassign(input({ kind: 'resubmit', fromStatus: 'flagged' }))).toMatchObject({ outcome: 'reassigned' })
    expect(m.calls).toContain('revert:resubmit')
    expect(m.aArgs[0]).toEqual({ id: 'mv-1', fromStatus: 'flagged', reason: undefined, confirmClosedStore: true })
    m.calls = []; m.aArgs = []
    expect(await revertMovementAndReassign(input({ kind: 'withdraw', fromStatus: undefined, reason: 'filed twice' }))).toMatchObject({ outcome: 'reassigned' })
    expect(m.calls).toEqual(['gate:deployment', 'revert:withdraw', 'submit'])
    expect(m.aArgs).toEqual([{ id: 'mv-1', reason: 'filed twice', confirmClosedStore: true }])
  })

  it('R1-F3: a cancel that restored a suspended guard files NOTHING (the revert stands), and the Reassign step reads the status from step (a)', async () => {
    m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, restoredStatus: 'suspended', followUp: 'x' }
    const r = await revertMovementAndReassign(input())
    expect(r).toMatchObject({ ok: true, outcome: 'store_less' })
    expect(m.calls).toEqual(['gate:deployment', 'revert:cancel'])
  })

  it('R1-F3: step (a) that does not name the restored status fails closed (no filing); Borrowed "Return now" is on_duty by construction', async () => {
    m.a = { ok: true, revertedToPriorState: true, restoredWithoutStore: true, followUp: 'x' }
    expect(await revertMovementAndReassign(input())).toMatchObject({ outcome: 'store_less' })
    expect(m.calls).not.toContain('submit')
    m.calls = []
    m.a = { ok: true, followUp: 'x', restoredWithoutStore: true }
    expect(await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined }))).toMatchObject({ outcome: 'reassigned' })
    expect(m.opts.at(-1)).toMatchObject({ expectedGuardStatus: 'on_duty', requireNoStore: true })
  })

  it('Borrowed "Return now" runs returnBorrowedMovement with movementId + confirmClosedStore=true, then the order', async () => {
    m.a = { ok: true, followUp: 'x', restoredWithoutStore: true }
    const r = await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined }))
    expect(r).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.calls).toEqual(['gate:deployment', 'revert:return', 'submit'])
    expect(m.returnFd[0].get('movementId')).toBe('mv-1')
    expect(m.returnFd[0].get('confirmClosedStore')).toBe('true')
  })

  it('#2435: the editor\'s licence reason reaches step (a) of every revert kind AND the assignment order', async () => {
    // Failure caught: the movement reassign shortcut re-asked the licence block with no reason, dropping one the editor already typed.
    for (const kind of ['cancel', 'resubmit', 'withdraw'] as const) {
      m.aArgs = []
      await revertMovementAndReassign(input({ kind, licenceOverrideReason: 'covering a gap' }))
      expect(m.aArgs[0]).toMatchObject({ id: 'mv-1', licenceOverrideReason: 'covering a gap' })
    }
    await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined, licenceOverrideReason: 'covering a gap' }))
    expect(m.returnFd[0].get('licenceOverrideReason')).toBe('covering a gap')
    expect(m.opts.length).toBe(4)
    for (const o of m.opts) expect(o).toMatchObject({ licenceOverrideReason: 'covering a gap' })
  })

  it('#2435: a licence refusal of step (a) comes back WITH the licenceBlocked flag (so the screen asks for the reason) and files nothing', async () => {
    // Failure caught: the flag was dropped at the `!reverted.ok` line, leaving the admin a toast and no reason box.
    const lic = { state: 'expired', date: '2026-11-01', canOverride: true, unprovable: false }
    for (const kind of ['cancel', 'return'] as const) {
      m.a = { ok: false, error: 'The licence expired on 1 Nov 2026.', licenceBlocked: lic }
      expect(await revertMovementAndReassign(input({ kind, ...(kind === 'return' ? { fromStatus: undefined } : {}) })))
        .toEqual({ ok: false, error: 'The licence expired on 1 Nov 2026.', licenceBlocked: lic })
    }
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  it('R1-B1: when only step (b) is licence-blocked, the reason is asked for BEFORE step (a) commits, and the retry with the reason runs both steps', async () => {
    // Failure caught: a borrowed return (not a posting) committed, then the assignment order's licence refusal was flattened into store_less, leaving the guard store-less and never asking for the reason.
    m.pre = { ok: true, check: { mode: 'enforce', posting: true, state: 'expired', date: '2026-11-01', canOverride: true, blocked: true, enforced: true } }
    for (const kind of ['cancel', 'resubmit', 'withdraw', 'return'] as const) {
      m.calls = []
      expect(await revertMovementAndReassign(input({ kind, ...(kind === 'return' ? { fromStatus: undefined } : {}) })))
        .toMatchObject({ ok: false, licenceBlocked: { state: 'expired', date: '2026-11-01', canOverride: true, unprovable: false } })
      expect(m.calls).toEqual(['gate:deployment'])
    }
    expect(m.preArgs[0]).toEqual({ guardId: 'g-1', patch: { status: 'on_duty', detachment_id: 'd-open' } })
    m.calls = []
    expect(await revertMovementAndReassign(input({ licenceOverrideReason: 'covering a gap' }))).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.calls).toEqual(['gate:deployment', 'revert:cancel', 'submit'])
  })

  it('R2-B1: the picked store is the guard\'s CURRENT store (precheck says posting:false for that row), yet an expired licence is still asked for BEFORE step (a)', async () => {
    // Failure caught: a borrowed guard returned and kept at the host store read as "not a posting", step (a) cleared the store, and step (b) (no store -> store) was refused after the commit.
    m.pre = { ok: true, check: { mode: 'enforce', posting: false, state: 'expired', date: '2026-11-01', canOverride: true, blocked: false, enforced: false } }
    expect(await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined })))
      .toMatchObject({ ok: false, licenceBlocked: { state: 'expired', canOverride: true } })
    expect(m.calls).toEqual(['gate:deployment'])
    m.pre = { ok: true, check: { mode: 'report', posting: false, state: 'expired', date: '2026-11-01', canOverride: true, blocked: false, enforced: false } }
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
  })

  it('R2-B2: an overlength licence reason (> 500) is not "in hand": an enforced block is asked for again before step (a), with nothing changed', async () => {
    // Failure caught: the 501-character reason skipped the check, the return committed, then SQL refused the assignment order.
    m.pre = { ok: true, check: { mode: 'enforce', posting: true, state: 'expired', date: '2026-11-01', canOverride: true, blocked: true, enforced: true } }
    expect(await revertMovementAndReassign(input({ licenceOverrideReason: 'x'.repeat(501) })))
      .toMatchObject({ ok: false, licenceBlocked: { state: 'expired' } })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('R1-B1: report mode never refuses, and a failed licence check fails closed with nothing changed', async () => {
    m.pre = { ok: true, check: { mode: 'report', posting: true, state: 'expired', date: '2026-11-01', canOverride: true, blocked: true, enforced: false } }
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
    m.calls = []
    m.pre = { ok: false, message: 'Could not check the licence.' }
    expect(await revertMovementAndReassign(input())).toEqual({ ok: false, error: 'Could not check the licence.' })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('authorization: the admin + deployment gate runs first; a denial reverts and files nothing', async () => {
    m.gate = { ok: false, error: 'Only admins can reassign guards' }
    expect(await revertMovementAndReassign(input())).toEqual({ ok: false, error: 'Only admins can reassign guards' })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('the rate limit refuses before anything changes', async () => {
    m.allowed = false
    expect(await revertMovementAndReassign(input())).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('a target that is not an active store is refused BEFORE the revert (nothing changes)', async () => {
    m.target = { id: 'd-open', name: 'Old', status: 'terminated' }
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: false })
    m.target = null
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: false })
    expect(m.calls.filter((c) => c.startsWith('revert'))).toEqual([])
  })

  it('no store picked, an unknown movement, or a missing fromStatus are refused before the revert', async () => {
    expect(await revertMovementAndReassign(input({ detachmentId: '' }))).toMatchObject({ ok: false })
    expect(await revertMovementAndReassign(input({ fromStatus: undefined }))).toMatchObject({ ok: false })
    m.row = null
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: false })
    expect(m.calls.filter((c) => c.startsWith('revert'))).toEqual([])
  })

  it('(a) refused or unknown: the error comes back and step (b) is NOT attempted', async () => {
    m.a = { ok: false, error: 'We could not confirm the return. Check before trying again.', outcomeUnknown: true }
    // R4-F1: the lost-reply flag rides along so the client can repaint once; a plain refusal (next) carries none.
    expect(await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined })))
      .toEqual({ ok: false, error: 'We could not confirm the return. Check before trying again.', outcomeUnknown: true })
    // R5-F2: the same for the transition-backed kinds (cancel / resubmit / withdraw), whose flag comes from transitionMovement.
    for (const kind of ['cancel', 'resubmit', 'withdraw'] as const) {
      m.a = { ok: false, error: 'Outcome unknown — open the movement to check', outcomeUnknown: true }
      expect(await revertMovementAndReassign(input({ kind })))
        .toEqual({ ok: false, error: 'Outcome unknown — open the movement to check', outcomeUnknown: true })
    }
    m.a = { ok: false, error: 'That movement was already updated.' }
    expect(await revertMovementAndReassign(input())).toEqual({ ok: false, error: 'That movement was already updated.' })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  it('(a) committed but the guard did not end store-less (the store reopened, a stamped loan, a legacy row): not_needed, no order', async () => {
    m.a = { ok: true, revertedToPriorState: true }
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: true, outcome: 'not_needed' })
    m.a = { ok: true, revertedToPriorState: false }
    const legacy = await revertMovementAndReassign(input())
    expect(legacy).toMatchObject({ ok: true, outcome: 'not_needed' })
    expect((legacy as { message: string }).message).toMatch(/prior status was not on file/)
    m.a = { ok: true, notice: 'The loan was closed; the guard was not moved.' }
    expect(await revertMovementAndReassign(input({ kind: 'return', fromStatus: undefined })))
      .toMatchObject({ ok: true, outcome: 'not_needed', message: 'The loan was closed; the guard was not moved.' })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  // #1752 A3. Failure caught: a record-only / already-there cancel files an Assignment Order for a guard the cancel deliberately did NOT move
  // (or shows the legacy "prior status was not on file" wording). leftAsIs is terminal even next to a restoredWithoutStore flag.
  it('A3: a record-only / already-there result (leftAsIs) is not_needed with its own sentence, never an order, never the legacy warning', async () => {
    m.a = { ok: true, revertedToPriorState: false, leftAsIs: { status: 'on_duty', reason: 'already_there' }, followUp: 'Juan was already On Duty, so nothing needed putting back.', restoredWithoutStore: true, restoredStatus: 'on_duty' }
    const r = await revertMovementAndReassign(input())
    expect(r).toEqual({ ok: true, outcome: 'not_needed', message: 'Juan was already On Duty, so nothing needed putting back.' })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  it('(b) proven refusal (the picked store closed meanwhile): reverted, the guard is store-less, the toast says so and links the anomaly', async () => {
    m.submit = { ok: false, error: 'Open Mall, which closed on November 14, 2026, can\'t take this guard.' }
    expect(await revertMovementAndReassign(input())).toMatchObject({
      ok: true, outcome: 'store_less',
      message: 'Reverted; the guard has no store yet: the assignment order to Open Mall could not be filed. Pick a store from the list of guards with no store.',
      link: { label: 'Open the list', href: '/dashboard/admin/anomalies/active-guards-no-store' },
    })
    expect(m.calls).not.toContain('reread')
  })

  it('(b) duplicate that did NOT move the guard: "already exists", never "reassigned", with a link to the movement', async () => {
    m.submit = { ok: true, id: 'mv-old', isDuplicate: true }
    m.guardStore = [null]
    const r = await revertMovementAndReassign(input())
    expect(r).toMatchObject({
      ok: true, outcome: 'duplicate_pending',
      link: { label: 'Open the movement', href: '/dashboard/admin/deployment/guard-movement/mv-old' },
    })
    expect((r as { message: string }).message).not.toMatch(/reassigned/i)
  })

  it('(b) duplicate whose earlier order already moved the guard: applied', async () => {
    m.submit = { ok: true, id: 'mv-old', isDuplicate: true }
    m.guardStore = ['d-open']
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
  })

  it('(b) lost reply where the order committed: applied after ONE re-read, no second filing', async () => {
    m.submit = { ok: false, error: 'x', outcomeUnknown: true }
    m.guardStore = ['d-open']
    expect(await revertMovementAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.calls.filter((c) => c === 'submit')).toHaveLength(1)
    expect(m.calls.filter((c) => c === 'reread')).toHaveLength(1)
  })

  it('(b) lost reply where the order did not commit (or the re-read fails): "couldn\'t confirm", a link to the guard, no retry', async () => {
    m.submit = { ok: false, error: 'x', outcomeUnknown: true }
    for (const reread of [null, 'ERR'] as const) {
      m.calls = []
      m.guardStore = [reread]
      expect(await revertMovementAndReassign(input())).toMatchObject({
        ok: true, outcome: 'unconfirmed',
        link: { label: 'Open the guard', href: '/dashboard/admin/human-resources/employees/g-1' },
      })
      expect(m.calls.filter((c) => c === 'submit')).toHaveLength(1)
      expect(m.calls.filter((c) => c === 'reread')).toHaveLength(1)
    }
  })

  it('the messages carry no raw error text', async () => {
    m.submit = { ok: false, error: 'duplicate key value violates constraint "pg_secret"' }
    expect(JSON.stringify(await revertMovementAndReassign(input()))).not.toContain('pg_secret')
  })
})
