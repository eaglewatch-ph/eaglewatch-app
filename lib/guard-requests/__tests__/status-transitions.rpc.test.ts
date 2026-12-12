import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2218: the plain path of transitionStatus (and reviseInPlace) is ONE guard_request_transition rpc. This pins the arguments it sends and
// the mapping of every reply to a fixed sentence: ok, each conflict reason, 42501, the lock-timeout / deadlock family, anything else (a
// constant + the SQLSTATE in the log, never the database text, h14).

type Reply = { data: unknown; error: { code?: string; message?: string } | null; status: number }

const m = vi.hoisted(() => ({
  reply: { data: { status: 'ok' }, error: null, status: 200 } as Reply,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  fromCalls: [] as string[],
  gate: vi.fn(async () => ({ allowed: true })),
  consoleError: vi.fn(),
}))

vi.mock('@/lib/rate-limit/wrap', () => ({ gate: m.gate, rateLimitError: vi.fn(() => ({ message: 'rate limited' })) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpcCalls.push({ name, args })
      return m.reply
    },
    from: (table: string) => { m.fromCalls.push(table); throw new Error('no table write expected') },
  }),
}))

import {
  ALREADY_MOVED_MESSAGE,
  REQUEST_BUSY_MESSAGE,
  REQUEST_CHANGED_MESSAGE,
  REQUEST_NOT_ALLOWED_MESSAGE,
  REVERT_OUTCOME_UNKNOWN_MESSAGE,
  requestWriteFailureMessage,
  reviseInPlace,
  transitionStatus,
} from '../status-transitions'
import { COMMIT_REFUSED_MESSAGE } from '@/lib/movements/status-transitions'

const approve = {
  requestId: 'req-1', fromStatus: 'pending', toStatus: 'approved', actorId: 'admin-1', actorRole: 'admin',
  expected: { start_date: '2030-01-01', end_date: null, reason: '' },
} as const

beforeEach(() => {
  m.reply = { data: { status: 'ok' }, error: null, status: 200 }
  m.rpcCalls = []
  m.fromCalls = []
  m.gate.mockClear()
  m.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

describe('transitionStatus plain path: the one rpc and its arguments', () => {
  it('approve: ONE guard_request_transition with the raw snapshot in p_expected and no table write', async () => {
    const r = await transitionStatus({ ...approve })
    expect(r).toEqual({ ok: true, requestId: 'req-1' })
    expect(m.fromCalls).toEqual([])
    expect(m.rpcCalls).toHaveLength(1)
    const { name, args } = m.rpcCalls[0]
    expect(name).toBe('guard_request_transition')
    expect(args).toMatchObject({
      p_request_id: 'req-1', p_from_status: 'pending',
      p_audit: { actor_role: 'admin', reason: null },
      p_expected: { start_date: '2030-01-01', end_date: null, reason: '' },   // '' and null stay raw
    })
    expect(args).not.toHaveProperty('p_coguards')   // the database derives the co-guards (#2272)
    expect(args.p_update).toMatchObject({ status: 'approved', approved_by: 'admin-1' })
    expect(typeof (args.p_update as Record<string, unknown>).approved_at).toBe('string')
    expect(args.p_update).not.toHaveProperty('admin_assigned_detachment_id')
  })

  it('a transfer approval carries the destination in the same p_update', async () => {
    await transitionStatus({ ...approve, adminAssignedDetachmentId: 'd-dest' })
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].args.p_update).toMatchObject({ status: 'approved', admin_assigned_detachment_id: 'd-dest' })
  })

  it('materializedMovementId rides p_expected (null = "read none"); omitted = not compared', async () => {
    await transitionStatus({ requestId: 'req-1', fromStatus: 'approved', toStatus: 'cancelled', actorId: 'a', actorRole: 'admin', materializedMovementId: null })
    await transitionStatus({ requestId: 'req-1', fromStatus: 'approved', toStatus: 'cancelled', actorId: 'a', actorRole: 'admin', materializedMovementId: 'mv-1' })
    await transitionStatus({ requestId: 'req-1', fromStatus: 'pending', toStatus: 'flagged', actorId: 'a', actorRole: 'admin', reason: 'x' })
    expect(m.rpcCalls.map((c) => c.args.p_expected)).toEqual([{ materialized_movement_id: null }, { materialized_movement_id: 'mv-1' }, {}])
  })

  it('a flagged -> pending revise sends edit + the read snapshot and no co-guard list', async () => {
    await transitionStatus({
      requestId: 'req-1', fromStatus: 'flagged', toStatus: 'pending', actorId: 'sup-1', actorRole: 'supervisor', reason: null,
      expected: { start_date: '2030-01-01', end_date: '2030-01-02', reason: 'a' },
      edit: { start_date: '2030-02-01', end_date: '2030-02-02', reason: 'b' },
    })
    const { args } = m.rpcCalls[0]
    expect(args.p_update).toMatchObject({
      status: 'pending', flagged_at: null, flagged_by: null, start_date: '2030-02-01', end_date: '2030-02-02', reason: 'b',
    })
    expect(args.p_expected).toEqual({ start_date: '2030-01-01', end_date: '2030-01-02', reason: 'a' })
    expect(args).not.toHaveProperty('p_coguards')
  })

  it('an admin un-flag (no edit, no snapshot) sends an empty p_expected', async () => {
    await transitionStatus({ requestId: 'req-1', fromStatus: 'flagged', toStatus: 'pending', actorId: 'a', actorRole: 'admin' })
    expect(m.rpcCalls[0].args.p_expected).toEqual({})
    expect(m.rpcCalls[0].args.p_update).not.toHaveProperty('start_date')
  })

  it('the rate limit is unchanged: a refused gate makes no rpc', async () => {
    m.gate.mockResolvedValueOnce({ allowed: false } as never)
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: 'rate limited' })
    expect(m.rpcCalls).toEqual([])
  })
})

describe('transitionStatus plain path: reply mapping', () => {
  it.each([
    ['request_state', /^Request req-1 is not in pending state \(concurrent update\?\)$/],
    ['not_found', /^Request req-1 is not in pending state \(concurrent update\?\)$/],
  ])('conflict %s -> the concurrent-update sentence', async (reason, text) => {
    m.reply = { data: { status: 'conflict', reason }, error: null, status: 200 }
    const r = await transitionStatus({ ...approve })
    expect(r.ok).toBe(false)
    expect((r as { error: string }).error).toMatch(text)
  })

  it('conflict request_changed -> REQUEST_CHANGED_MESSAGE', async () => {
    m.reply = { data: { status: 'conflict', reason: 'request_changed' }, error: null, status: 200 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(REQUEST_CHANGED_MESSAGE).toBe('This request was changed after you opened it. Refresh to see the latest dates and reason, then try again.')
  })

  it('conflict already_moved -> ALREADY_MOVED_MESSAGE', async () => {
    m.reply = { data: { status: 'conflict', reason: 'already_moved' }, error: null, status: 200 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: ALREADY_MOVED_MESSAGE })
    expect(ALREADY_MOVED_MESSAGE).toBe("This guard has already been moved. Ask an admin to cancel the request; an admin's cancel puts the guard back.")
  })

  it('42501 -> the "not allowed" constant, the database text never shown', async () => {
    m.reply = { data: null, error: { code: '42501', message: 'SECRET-POLICY-TEXT' }, status: 403 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: REQUEST_NOT_ALLOWED_MESSAGE })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
  })

  it.each(['55P03', '40P01'])('%s -> the busy constant', async (code) => {
    m.reply = { data: null, error: { code, message: 'SECRET' }, status: 500 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
  })

  it('any other definite rejection -> the constant refusal, logging only the code', async () => {
    m.reply = { data: null, error: { code: '23505', message: 'duplicate key SECRET-TEXT' }, status: 409 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(m.consoleError).toHaveBeenCalledWith('[guard-requests] request write failed', { code: '23505' })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
  })

  it('a lost reply (status 0) or an unreadable body -> "may or may not have changed"', async () => {
    m.reply = { data: null, error: { message: 'fetch failed' }, status: 0 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: REVERT_OUTCOME_UNKNOWN_MESSAGE })
    m.reply = { data: { status: 'weird' }, error: null, status: 200 }
    expect(await transitionStatus({ ...approve })).toEqual({ ok: false, error: REVERT_OUTCOME_UNKNOWN_MESSAGE })
  })
})

describe('requestWriteFailureMessage (shared by file and revise)', () => {
  it.each(['55P03', '40P01'])('%s -> the busy constant', (code) => {
    expect(requestWriteFailureMessage({ code }, 500)).toBe(REQUEST_BUSY_MESSAGE)
  })
  it('42501 -> the not-allowed constant', () => {
    expect(requestWriteFailureMessage({ code: '42501' }, 403)).toBe(REQUEST_NOT_ALLOWED_MESSAGE)
  })
})

describe('reviseInPlace (pending -> pending)', () => {
  const args = {
    requestId: 'req-1', actorId: 'sup-1',
    edit: { start_date: '2030-02-01', end_date: '2030-02-02', reason: 'b' },
    expected: { start_date: '2030-01-01', end_date: '2030-01-02', reason: 'a' },
    reason: 'edited in place (dates changed)',
  }

  it('is ONE guard_request_transition pending -> pending with the edit, the read snapshot and the audit reason (no co-guards)', async () => {
    expect(await reviseInPlace(args)).toEqual({ ok: true, requestId: 'req-1' })
    expect(m.fromCalls).toEqual([])
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].name).toBe('guard_request_transition')
    expect(m.rpcCalls[0].args).toEqual({
      p_request_id: 'req-1', p_from_status: 'pending',
      p_update: { start_date: '2030-02-01', end_date: '2030-02-02', reason: 'b' },
      p_audit: { actor_role: 'supervisor', reason: 'edited in place (dates changed)' },
      p_expected: { start_date: '2030-01-01', end_date: '2030-01-02', reason: 'a' },
    })
  })

  it('a stale snapshot (request_changed) and a lock timeout map like every other write', async () => {
    m.reply = { data: { status: 'conflict', reason: 'request_changed' }, error: null, status: 200 }
    expect(await reviseInPlace(args)).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    m.reply = { data: null, error: { code: '55P03' }, status: 500 }
    expect(await reviseInPlace(args)).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
  })
})
