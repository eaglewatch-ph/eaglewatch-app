import { beforeEach, describe, expect, it, vi } from 'vitest'

// X2 (3b-1, plan P2-5): "Reassign to an open store" on the closed-store revert confirm. ONE server action: (a) the revert with the
// unassign flag, then, only if (a) committed with the guard store-less, (b) an assignment_order through submitMovement. Not one
// transaction; the four step-(b) outcomes are separate, and an unknown step (a) never reaches step (b).

const m = vi.hoisted(() => ({
  gate: { ok: true } as { ok: boolean; error?: string },
  allowed: true,
  exhausted: null as string | null,   // the one quota name that refuses (every other gate passes)
  gateNames: [] as string[],
  target: { id: 'd-open', name: 'Open Mall', status: 'operational' } as Record<string, unknown> | null,
  req: { id: 'req-1', subject_guard_id: 'g-1' } as Record<string, unknown> | null,
  cancel: { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: 'x' } as Record<string, unknown>,
  unapprove: { ok: true, data: { id: 'req-1', rolledBack: true }, restoredWithoutStore: true, restoredStatus: 'on_duty' } as Record<string, unknown>,
  submit: { ok: true, id: 'mv-new', isDuplicate: false } as Record<string, unknown>,
  guardStore: [] as Array<string | null | 'ERR'>,   // successive re-reads of employees.detachment_id
  calls: [] as string[],
  fd: [] as FormData[],
  opts: [] as Array<Record<string, unknown>>,
  cancelArgs: [] as Array<Record<string, unknown>>,
  unapproveArgs: [] as Array<Record<string, unknown>>,
  pre: { ok: true, check: { mode: 'enforce', posting: false, state: 'valid', date: null, canOverride: true, blocked: false, enforced: true } } as Record<string, unknown>,
  preArgs: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async (key: string) => { m.calls.push(`gate:${key}`); return m.gate }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async (name: string) => { m.gateNames.push(name); return { allowed: m.allowed && m.exhausted !== name } }),
  rateLimitError: () => ({ message: 'Too many requests, try again later.' }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('../actions', () => ({
  cancelRequest: vi.fn(async (a: Record<string, unknown>) => { m.calls.push('revert'); m.cancelArgs.push(a); return m.cancel }),
  unapproveRequest: vi.fn(async (a: Record<string, unknown>) => { m.calls.push('revert'); m.unapproveArgs.push(a); return m.unapprove }),
}))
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
        select: (cols: string) => { q.cols = cols; return q },
        eq: () => q,
        maybeSingle: async () => {
          if (table === 'detachments') return { data: m.target, error: null }
          if (table === 'guard_requests') return { data: m.req, error: null }
          if (q.cols === 'status') { m.calls.push('status-read'); return { data: { status: 'reserve' }, error: null } }   // #3116 R3: step (b) never reads the status (a stale or concurrent value would be trusted)
          m.calls.push('reread')
          const next = m.guardStore.shift()
          return next === 'ERR' ? { data: null, error: { code: 'XX000' } } : { data: { detachment_id: next ?? null }, error: null }
        },
      }
      return q
    },
  }),
}))

import { revertRequestAndReassign } from '../revert-reassign-actions'

const input = (over: Record<string, unknown> = {}) => ({ request_id: 'req-1', kind: 'cancel' as const, reason: null, detachmentId: 'd-open', ...over })

beforeEach(() => {
  m.gate = { ok: true }
  m.allowed = true
  m.exhausted = null
  m.gateNames = []
  m.target = { id: 'd-open', name: 'Open Mall', status: 'operational' }
  m.req = { id: 'req-1', subject_guard_id: 'g-1' }
  m.cancel = { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: 'x' }
  m.unapprove = { ok: true, data: { id: 'req-1', rolledBack: true }, restoredWithoutStore: true, restoredStatus: 'on_duty' }
  m.submit = { ok: true, id: 'mv-new', isDuplicate: false }
  m.guardStore = []
  m.calls = []; m.fd = []; m.opts = []; m.cancelArgs = []; m.unapproveArgs = []; m.preArgs = []
  m.pre = { ok: true, check: { mode: 'enforce', posting: false, state: 'valid', date: null, canOverride: true, blocked: false, enforced: true } }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('revertRequestAndReassign', () => {
  it('success: ONE revert with the unassign flag, then ONE assignment order to the picked store through submitMovement', async () => {
    const r = await revertRequestAndReassign(input({ reason: 'wrong store' }))
    expect(r).toMatchObject({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    expect(m.calls).toEqual(['gate:deployment', 'revert', 'submit'])
    expect(m.cancelArgs).toEqual([{ request_id: 'req-1', reason: 'wrong store', confirmClosedStore: true }])
    const fd = m.fd[0]
    expect(fd.get('guardId')).toBe('g-1')
    expect(fd.get('movementType')).toBe('assignment_order')
    expect(fd.get('detachmentId')).toBe('d-open')
    expect(fd.get('effectiveDate')).toBe('2026-11-14')
    expect(m.opts[0]).toMatchObject({ audience: 'admin', revalidate: false })
  })

  it('R2-B1: step (a)\'s kept-movement warning rides every step (b) outcome as revertWarning; the no-store sentence does not', async () => {
    const KEPT = "The request was cancelled, and the guard's record was restored, but the guard movement is still on the list and has to be deleted by hand."
    m.cancel = { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_duty', followUp: `${KEPT} The guard was restored without a store — reassign them.`, otherFollowUp: KEPT }
    const applied = await revertRequestAndReassign(input())
    expect(applied).toMatchObject({ ok: true, outcome: 'reassigned', revertWarning: KEPT })
    expect(JSON.stringify(applied)).not.toContain('restored without a store')
    m.submit = { ok: false, guardChanged: true, error: 'changed' }
    expect(await revertRequestAndReassign(input())).toMatchObject({ outcome: 'guard_changed', revertWarning: KEPT })
    m.submit = { ok: false, error: 'closed' }
    expect(await revertRequestAndReassign(input())).toMatchObject({ outcome: 'store_less', revertWarning: KEPT })
    expect(await revertRequestAndReassign(input({ kind: 'unapprove' }))).not.toHaveProperty('revertWarning')
  })

  it('an undo-approval uses unapproveRequest', async () => {
    const r = await revertRequestAndReassign(input({ kind: 'unapprove' }))
    expect(r).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.unapproveArgs).toEqual([{ request_id: 'req-1', reason: null, confirmClosedStore: true }])
    expect(m.cancelArgs).toEqual([])
  })

  it('R4-B1: the movement the admin was shown is sent to the revert (cancel and undo-approval), not re-read', async () => {
    await revertRequestAndReassign(input({ expectedMovementId: 'mv-A' }))
    await revertRequestAndReassign(input({ kind: 'unapprove', expectedMovementId: 'mv-A' }))
    expect(m.cancelArgs[0]).toMatchObject({ confirmClosedStore: true, expectedMovementId: 'mv-A' })
    expect(m.unapproveArgs[0]).toMatchObject({ confirmClosedStore: true, expectedMovementId: 'mv-A' })
  })

  it('authorization: the admin + deployment gate runs first; a denial reverts and files nothing', async () => {
    m.gate = { ok: false, error: 'Only admins can reassign guards' }
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'Only admins can reassign guards' })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('the rate limit refuses before anything changes', async () => {
    m.allowed = false
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('#2139: both quotas are checked before anything changes: the request decision quota, then the movement quota step (b) spends', async () => {
    await revertRequestAndReassign(input())
    expect(m.gateNames).toEqual(['guard_request_decision', 'movement_submit'])
  })

  it('#2139: an exhausted movement quota refuses the whole two-step: no revert, no assignment order, the rate-limit sentence', async () => {
    m.exhausted = 'movement_submit'
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.calls).toEqual(['gate:deployment'])
    expect(m.cancelArgs).toEqual([])
    expect(m.unapproveArgs).toEqual([])
    expect(m.fd).toEqual([])
    expect(await revertRequestAndReassign(input({ kind: 'unapprove' }))).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.calls).toEqual(['gate:deployment', 'gate:deployment'])
  })

  it('#2139: an exhausted request decision quota still refuses first, without spending the movement quota', async () => {
    m.exhausted = 'guard_request_decision'
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.gateNames).toEqual(['guard_request_decision'])
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('a target that is not an active store is refused BEFORE the revert (nothing changes)', async () => {
    m.target = { id: 'd-open', name: 'Old', status: 'terminated' }
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: false })
    m.target = null
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: false })
    expect(m.calls.filter((c) => c === 'revert')).toEqual([])
  })

  it('no store picked is refused before the revert', async () => {
    expect(await revertRequestAndReassign(input({ detachmentId: '' }))).toMatchObject({ ok: false })
    expect(m.calls).toEqual(['gate:deployment'])
  })

  it('(a) refused or unknown: the error comes back and step (b) is NOT attempted', async () => {
    m.cancel = { ok: false, error: 'We could not confirm the revert. Check before trying again.' }
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'We could not confirm the revert. Check before trying again.' })
    expect(m.calls).toEqual(['gate:deployment', 'revert'])
  })

  it('#2435: the editor\'s licence reason reaches BOTH steps (the revert and the assignment order), for a cancel and an undo-approval', async () => {
    // Failure caught: in enforce the reassign shortcut re-asked the licence block with no reason, so a reason the editor already typed was dropped.
    expect(await revertRequestAndReassign(input({ licenceOverrideReason: 'covering a gap' }))).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.cancelArgs).toEqual([{ request_id: 'req-1', reason: null, confirmClosedStore: true, licenceOverrideReason: 'covering a gap' }])
    expect(m.opts[0]).toMatchObject({ licenceOverrideReason: 'covering a gap' })
    await revertRequestAndReassign(input({ kind: 'unapprove', licenceOverrideReason: 'covering a gap' }))
    expect(m.unapproveArgs).toEqual([{ request_id: 'req-1', reason: null, confirmClosedStore: true, licenceOverrideReason: 'covering a gap' }])
    expect(m.opts[1]).toMatchObject({ licenceOverrideReason: 'covering a gap' })
  })

  it('#2435: a licence refusal of step (a) comes back WITH the licenceBlocked flag (so the screen asks for the reason) and files nothing', async () => {
    // Failure caught: the flag was dropped at the `!reverted.ok` line, leaving the admin a toast and no reason box.
    const lic = { state: 'expired', date: '2026-11-01', canOverride: true, unprovable: false }
    m.cancel = { ok: false, error: 'The licence expired on 1 Nov 2026.', licenceBlocked: lic }
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'The licence expired on 1 Nov 2026.', licenceBlocked: lic })
    m.unapprove = { ok: false, error: 'The licence expired on 1 Nov 2026.', licenceBlocked: lic }
    expect(await revertRequestAndReassign(input({ kind: 'unapprove' }))).toMatchObject({ ok: false, licenceBlocked: lic })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  it('R1-B1: when only step (b) is licence-blocked, the reason is asked for BEFORE the revert commits, and the retry with the reason runs both steps', async () => {
    // Failure caught: the revert committed, then the assignment order's licence refusal was flattened into store_less, leaving the guard store-less and never asking for the reason.
    m.pre = { ok: true, check: { mode: 'enforce', posting: true, state: 'expired', date: '2026-11-01', canOverride: true, blocked: true, enforced: true } }
    for (const kind of ['cancel', 'unapprove'] as const) {
      m.calls = []
      expect(await revertRequestAndReassign(input({ kind })))
        .toMatchObject({ ok: false, licenceBlocked: { state: 'expired', date: '2026-11-01', canOverride: true, unprovable: false } })
      expect(m.calls).not.toContain('revert')
      expect(m.calls).not.toContain('submit')
    }
    expect(m.preArgs[0]).toEqual({ guardId: 'g-1', patch: { status: 'on_duty', detachment_id: 'd-open' } })
    m.calls = []
    expect(await revertRequestAndReassign(input({ licenceOverrideReason: 'covering a gap' }))).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.calls).toContain('revert')
    expect(m.calls).toContain('submit')
  })

  it('R4-F1: a lost step (a) reply carries outcomeUnknown on the error, for a cancel and an undo-approval, and step (b) is NOT attempted', async () => {
    m.cancel = { ok: false, error: 'The request may or may not have changed.', outcomeUnknown: true }
    expect(await revertRequestAndReassign(input())).toEqual({ ok: false, error: 'The request may or may not have changed.', outcomeUnknown: true })
    m.unapprove = { ok: false, error: 'The request may or may not have changed.', outcomeUnknown: true }
    expect(await revertRequestAndReassign(input({ kind: 'unapprove' }))).toEqual({ ok: false, error: 'The request may or may not have changed.', outcomeUnknown: true })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  it('(a) committed but the guard did not end store-less (the store reopened, or the guard is permanently out): no assignment order', async () => {
    m.cancel = { ok: true, data: { id: 'req-1' } }
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: true, outcome: 'not_needed' })
    m.cancel = { ok: true, data: { id: 'req-1' }, followUp: 'Juan is no longer active, so their record was left as it is; the guard movement was kept.' }
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: true, outcome: 'not_needed' })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
  })

  // #3116 R3-B1/B2. Failure caught: step (b) used to READ employees.status after step (a) committed, so a second admin's undo of the covering vacation (the guard now on_duty, still store-less)
  // made a leave-preserving undo file an assignment, and a concurrent move to reserve answered "that status cannot take an Assignment Order". Step (a)'s own reply now carries the status the undo wrote.
  it('#3116 R3-B1: step (a) restored a leave the guard keeps (store closed, no store): no assignment order is filed and the status is never re-read', async () => {
    m.cancel = { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_vacation_leave' }
    const r = await revertRequestAndReassign(input())
    expect(r).toMatchObject({ ok: true, outcome: 'store_less' })
    expect(m.calls.filter((c) => c === 'submit')).toEqual([])
    expect(m.calls).not.toContain('status-read')
  })

  // #3116 R5-F1. Failure caught: in the deploy-before-apply window the live wrapper body (20270122110300) answers {"status":"restored"} with NO restored_status (it always restores on_duty), and
  // the app then failed closed: "Reassign to an open store" committed the undo but filed no order and said an on-duty guard "cannot take an Assignment Order".
  it('#3116 R5-F1: a restored reply with no restored_status (the pre-#3116 wrapper body) is on_duty: the order is filed with expectedGuardStatus on_duty', async () => {
    m.cancel = { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true }
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.opts[0]).toMatchObject({ expectedGuardStatus: 'on_duty', requireNoStore: true })
  })

  it('#3116 R3-B1: a store-less guard restored on duty is filed with expectedGuardStatus on_duty taken from the reply, with no employees status read', async () => {
    await revertRequestAndReassign(input())
    expect(m.opts[0]).toMatchObject({ expectedGuardStatus: 'on_duty', requireNoStore: true })
    expect(m.calls).not.toContain('status-read')
  })

  it('#3116 R3-B2: the reply said on_duty but another writer changed the guard before the order (e.g. to reserve): the lock-time refusal is the guard_changed outcome, never the "cannot take an Assignment Order" sentence', async () => {
    m.submit = { ok: false, guardChanged: true, error: 'changed' }
    const r = await revertRequestAndReassign(input())
    expect(r).toMatchObject({ ok: true, outcome: 'guard_changed' })
    expect(JSON.stringify(r)).not.toContain('cannot take an Assignment Order')
    expect(m.opts[0]).toMatchObject({ expectedGuardStatus: 'on_duty', requireNoStore: true })
    expect(m.calls).not.toContain('status-read')
  })

  it('(b) proven refusal (the picked store closed meanwhile): reverted, the guard is store-less, the toast says so and links the anomaly', async () => {
    m.submit = { ok: false, error: 'Open Mall, which closed on November 14, 2026, can\'t take this guard.' }
    const r = await revertRequestAndReassign(input())
    expect(r).toMatchObject({
      ok: true, outcome: 'store_less',
      message: 'Reverted; the guard has no store yet: the assignment order to Open Mall could not be filed. Pick a store from the list of guards with no store.',
      link: { label: 'Open the list', href: '/dashboard/admin/anomalies/active-guards-no-store' },
    })
    expect(m.calls).not.toContain('reread') // a proven refusal needs no re-read
  })

  it('(b) duplicate that did NOT move the guard: "already exists", never "reassigned", with a link to the movement', async () => {
    m.submit = { ok: true, id: 'mv-old', isDuplicate: true }
    m.guardStore = [null]
    const r = await revertRequestAndReassign(input())
    expect(r).toMatchObject({
      ok: true, outcome: 'duplicate_pending',
      message: "Reverted; an Assignment Order to Open Mall already exists but hasn't moved the guard yet.",
      link: { label: 'Open the movement', href: '/dashboard/admin/deployment/guard-movement/mv-old' },
    })
    expect((r as { message: string }).message).not.toMatch(/reassigned/i)
  })

  it('(b) duplicate whose earlier order already moved the guard: applied', async () => {
    m.submit = { ok: true, id: 'mv-old', isDuplicate: true }
    m.guardStore = ['d-open']
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
  })

  it('(b) lost reply where the order committed: applied after ONE re-read, no second filing', async () => {
    m.submit = { ok: false, error: 'x', outcomeUnknown: true }
    m.guardStore = ['d-open']
    expect(await revertRequestAndReassign(input())).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.calls.filter((c) => c === 'submit')).toHaveLength(1)
    expect(m.calls.filter((c) => c === 'reread')).toHaveLength(1)
  })

  it('(b) lost reply where the order did not commit (or the re-read fails): "couldn\'t confirm", a link to the guard, no retry, never store-less', async () => {
    m.submit = { ok: false, error: 'x', outcomeUnknown: true }
    for (const reread of [null, 'ERR'] as const) {
      m.calls = []
      m.guardStore = [reread]
      const r = await revertRequestAndReassign(input())
      expect(r).toMatchObject({
        ok: true, outcome: 'unconfirmed',
        message: "Reverted; we couldn't confirm the reassign, check the guard before trying again.",
        link: { label: 'Open the guard', href: '/dashboard/admin/human-resources/employees/g-1' },
      })
      expect(m.calls.filter((c) => c === 'submit')).toHaveLength(1)
      expect(m.calls.filter((c) => c === 'reread')).toHaveLength(1)
    }
  })

  it('the messages carry no raw error text', async () => {
    m.submit = { ok: false, error: 'duplicate key value violates constraint "pg_secret"' }
    expect(JSON.stringify(await revertRequestAndReassign(input()))).not.toContain('pg_secret')
  })
})
