import { beforeEach, describe, expect, it, vi } from 'vitest'

// transitionStatus with `restoreGuard` (#1778, R1-B1): the status change, its audit row and the guard restore are ONE call to
// gm_revert_request_bound, so the funnel itself writes nothing else, and every refusal reply means the request did not change.

const m = vi.hoisted(() => ({
  reply: { data: null, error: null, status: 200 } as { data: unknown; error: unknown; status: number },
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  fromCalls: [] as string[],
  consoleError: vi.fn(),
}))

vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpcCalls.push({ name, args })
      return m.reply
    },
    from: (table: string) => {
      m.fromCalls.push(table)
      const q: Record<string, unknown> = { update: () => q, eq: () => q, insert: async () => ({ error: null }), select: async () => ({ data: [{ id: 'r' }], error: null }) }
      return q
    },
  }),
}))

import { REQUEST_LINK_UNPROVEN_MESSAGE, REVERT_CHANGED_DURING_CALL_MESSAGE, transitionStatus } from '../status-transitions'

const base = {
  requestId: 'req-1', fromStatus: 'approved', toStatus: 'cancelled', actorId: 'admin-1', actorRole: 'admin', reason: 'dup',
  restoreGuard: { guardId: 'g-1', restoreDet: 'd-home', restoreDetGiven: true, unassignIfStoreClosed: false },
  materializedMovementId: 'mv-9',
} as const

beforeEach(() => {
  m.reply = { data: { status: 'restored' }, error: null, status: 200 }
  m.rpcCalls = []
  m.fromCalls = []
  m.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

describe('transitionStatus with restoreGuard', () => {
  it('makes ONE rpc carrying the transition columns, the audit and the restore, and writes no table itself', async () => {
    const r = await transitionStatus({ ...base })
    expect(r).toEqual({ ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: null, movementKept: false } })
    expect(m.fromCalls).toEqual([])
    expect(m.rpcCalls).toHaveLength(1)
    const { name, args } = m.rpcCalls[0]
    expect(name).toBe('gm_revert_request_bound')
    expect(args).toMatchObject({
      p_request_id: 'req-1', p_from_status: 'approved',
      p_audit: { reason: 'dup' },
      p_unassign_if_store_closed: false,
      p_expected_movement_id: 'mv-9',   // R3-B1: the movement the caller read, bound inside the RPC
      p_expected_restore_det: 'd-home', // R1-B3: the store the caller read, an EXPECTED value only (the database derives the target itself)
    })
    // The strict entry point (#2900 PR 4) refuses any guard / destination / actor key with 22023: the old shape must never be sent
    // (the store is sent only as p_expected_restore_det, a veto the database compares with its own derivation).
    expect(Object.keys(args).sort()).toEqual(['p_audit', 'p_expected_movement_id', 'p_expected_restore_det', 'p_from_status', 'p_request_id', 'p_unassign_if_store_closed', 'p_update'])
    expect(Object.keys(args.p_audit as object)).toEqual(['reason'])
    // the database stamps cancelled_by / cancelled_actor_role itself; sending them is 22023 (catches the old p_update shape)
    expect(Object.keys(args.p_update as object).sort()).toEqual(['cancelled_at', 'status'])
    expect((args.p_update as Record<string, unknown>).status).toBe('cancelled')
    expect(typeof (args.p_update as Record<string, unknown>).cancelled_at).toBe('string')
  })

  it('a licence override reason rides as p_licence_override_reason only when given (trimmed)', async () => {
    await transitionStatus({ ...base, licenceOverrideReason: '  covered by the lead  ' })
    expect(m.rpcCalls[0].args.p_licence_override_reason).toBe('covered by the lead')
    expect(Object.keys(m.rpcCalls[0].args).filter((k) => /guard|actor/.test(k) || (/det/.test(k) && k !== 'p_expected_restore_det'))).toEqual([])
  })

  it('undo-approval sends the approval wipe in the update columns', async () => {
    await transitionStatus({ ...base, toStatus: 'pending' })
    expect(m.rpcCalls[0].args.p_update).toEqual({ status: 'pending', approved_at: null, approved_by: null })
  })

  it('an illegal edge is refused before any rpc', async () => {
    const r = await transitionStatus({ ...base, fromStatus: 'cancelled', toStatus: 'pending' })
    expect(r).toMatchObject({ ok: false })
    expect(m.rpcCalls).toEqual([])
  })

  it('the closed-store refusal: ok false, restore store_closed (the request did not change)', async () => {
    m.reply = { data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd-home', detachment_name: 'Alpha', end_date: '2026-10-31' }, error: null, status: 200 }
    expect(await transitionStatus({ ...base })).toMatchObject({
      ok: false,
      restore: { kind: 'store_closed', detachmentId: 'd-home', detachmentName: 'Alpha', endDate: '2026-10-31' },
    })
  })

  it('confirmed + honored: done carries the unassigned store', async () => {
    m.reply = { data: { status: 'restored', store_closed_unassigned: 'd-home' }, error: null, status: 200 }
    expect(await transitionStatus({ ...base, restoreGuard: { ...base.restoreGuard, unassignIfStoreClosed: true } })).toMatchObject({
      ok: true, restore: { kind: 'done', unassigned: 'd-home', movementKept: false },
    })
  })

  it('guard_out still commits the request change', async () => {
    m.reply = { data: { status: 'guard_out', current_status: 'resigned' }, error: null, status: 200 }
    expect(await transitionStatus({ ...base })).toEqual({ ok: true, requestId: 'req-1', restore: { kind: 'guard_out' } })
  })

  it.each(['link_unproven', 'link_ambiguous'])('a %s reply: fixed "ask a super admin" text, nothing changed, no raw code shown', async (reason) => {
    m.reply = { data: { status: 'conflict', reason }, error: null, status: 200 }
    const r = await transitionStatus({ ...base })
    expect(r).toMatchObject({ ok: false, error: REQUEST_LINK_UNPROVEN_MESSAGE, restore: { kind: 'link_unproven' } })
    expect((r as { error: string }).error).toMatch(/super admin/)
    expect((r as { error: string }).error).not.toContain(reason)
  })

  // PostgREST maps SQLSTATE class 55 to a 5xx; the retry text must show with that real status (R1-F1), not only a fabricated 4xx.
  it.each([500, 503, 400])('55000 "changed during the call" shows the retry text at HTTP %i, not "may or may not have changed"', async (status) => {
    m.reply = { data: null, error: { code: '55000', message: 'sql' }, status }
    expect(await transitionStatus({ ...base })).toMatchObject({ ok: false, error: REVERT_CHANGED_DURING_CALL_MESSAGE, restore: { kind: 'refused', code: '55000' } })
  })

  it('a request that restores no store (not a transfer) sends p_expected_restore_det null', async () => {
    await transitionStatus({ ...base, restoreGuard: { guardId: 'g-1', restoreDet: null, restoreDetGiven: false, unassignIfStoreClosed: false } })
    expect(m.rpcCalls[0].args.p_expected_restore_det).toBeNull()
  })

  it('a request that moved on meanwhile gives the same message as the plain path', async () => {
    m.reply = { data: { status: 'conflict', reason: 'request_state' }, error: null, status: 200 }
    const r = await transitionStatus({ ...base })
    expect(r).toEqual({ ok: false, error: 'Request req-1 is not in approved state (concurrent update?)' })
  })

  it.each([
    ['busy', { code: '55P03', message: 'sql' }, 500, /being updated/],
    ['refused', { code: 'P0002', message: 'sql' }, 400, /Could not update the guard's record/],
    ['refused', { code: '22023', message: 'sql' }, 400, /Could not save this change/],
    ['unknown', { code: undefined, message: 'sql' }, 502, /may or may not have changed/],
  ])('rpc error -> %s: fixed text, no SQL text, constant log line with ids only', async (kind, error, status, text) => {
    m.reply = { data: null, error, status }
    const r = await transitionStatus({ ...base })
    expect(r).toMatchObject({ ok: false, restore: { kind } })
    expect((r as { error: string }).error).toMatch(text)
    expect((r as { error: string }).error).not.toContain('sql')
    const [msg, ctx] = m.consoleError.mock.calls[0]
    expect(msg).toBe('[guard-request-revert] request not changed, the guard restore did not commit')
    expect(ctx).toMatchObject({ request_id: 'req-1', guardId: 'g-1', kind })
  })

  it('without restoreGuard the plain path is ONE guard_request_transition rpc (no restore rpc, no table write)', async () => {
    const { restoreGuard: _omit, ...plain } = base
    m.reply = { data: { status: 'ok' }, error: null, status: 200 }
    expect(await transitionStatus({ ...plain })).toEqual({ ok: true, requestId: 'req-1' })
    expect(m.rpcCalls.map((c) => c.name)).toEqual(['guard_request_transition'])
    expect(m.fromCalls).toEqual([])
  })
})
