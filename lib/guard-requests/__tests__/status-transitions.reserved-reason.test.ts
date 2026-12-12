import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2166: audit reasons that start with "materialization ..." are reserved for the definer cron / materialize code (the guard_request_audit
// INSERT policy 20261208100000 refuses them for every signed-in user). transitionStatus must refuse such a reason BEFORE any write: the policy
// would refuse the audit row and roll the whole transition RPC back (a 42501 the user would see as "not allowed"), so the clear sentence comes first.
// RESERVED_REASON_CASES is mirrored row for row in supabase/tests/rls_guard_request_audit_insert.test.sql (keep the two tables in step).

const m = vi.hoisted(() => ({
  calls: [] as string[],
  gate: vi.fn(async () => ({ allowed: true })),
}))

vi.mock('@/lib/rate-limit/wrap', () => ({ gate: m.gate, rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string) => {
      m.calls.push(`rpc:${name}`)
      return { data: { status: name === 'guard_request_transition' ? 'ok' : 'restored' }, error: null, status: 200 }
    },
    from: (table: string) => {
      m.calls.push(`from:${table}`)
      const q: Record<string, unknown> = {
        update: () => { m.calls.push('update'); return q },
        eq: () => q,
        is: () => q,
        insert: async () => { m.calls.push('insert'); return { error: null } },
        select: async () => ({ data: [{ id: 'r' }], error: null }),
      }
      return q
    },
  }),
}))

import { isReservedAuditReason, RESERVED_REASON_MESSAGE, transitionStatus } from '../status-transitions'

// [reason, reserved?]. The JS check is a strict superset of the SQL one, so every SQL-reserved row is reserved here; the rows marked
// "JS only" are refused by the app but the SQL policy would admit them (never the reverse).
export const RESERVED_REASON_CASES: Array<[string | null, boolean]> = [
  ['materialization blocked: x', true],
  ['  Materialisation deferred', true],
  ['MATERIALIZATION:', true],
  ['materialization', true],
  ['\t materialization blocked: tabbed', true],
  ['\u0085materialization blocked: next-line', true],   // JS-superset: the SQL \s may not match U+0085
  [' materialization blocked: nbsp', true],        // JS-superset: the SQL \s may not match U+00A0
  ['materializations noted', false],
  ['materialized early', false],
  ['the materialization blocked', false],
  ['materialization_x', false],
  [null, false],
  ['', false],
]

describe('isReservedAuditReason', () => {
  it.each(RESERVED_REASON_CASES)('%j -> %s', (reason, reserved) => {
    expect(isReservedAuditReason(reason)).toBe(reserved)
  })
  it('undefined is allowed', () => {
    expect(isReservedAuditReason(undefined)).toBe(false)
  })
})

describe('transitionStatus refuses a reserved reason before any write', () => {
  beforeEach(() => { m.calls.length = 0; m.gate.mockClear() })

  const plain = { requestId: 'req-1', fromStatus: 'pending', toStatus: 'flagged', actorId: 'admin-1', actorRole: 'admin' } as const
  const restore = {
    requestId: 'req-1', fromStatus: 'approved', toStatus: 'cancelled', actorId: 'admin-1', actorRole: 'admin',
    restoreGuard: { guardId: 'g-1', restoreDet: null, restoreDetGiven: false, unassignIfStoreClosed: false },
  } as const

  it.each(RESERVED_REASON_CASES.filter(([, reserved]) => reserved))('plain path: %j -> refused, no .rpc, no table write', async (reason) => {
    const r = await transitionStatus({ ...plain, reason })
    expect(r).toEqual({ ok: false, error: RESERVED_REASON_MESSAGE })
    expect(m.calls).toEqual([])
    expect(m.gate).not.toHaveBeenCalled()
  })

  it.each(RESERVED_REASON_CASES.filter(([, reserved]) => reserved))('restore path: %j -> refused, no .rpc, no .update', async (reason) => {
    const r = await transitionStatus({ ...restore, reason })
    expect(r).toEqual({ ok: false, error: RESERVED_REASON_MESSAGE })
    expect(m.calls).toEqual([])
  })

  it.each(RESERVED_REASON_CASES.filter(([, reserved]) => !reserved))('allowed reason %j still writes (the one transition rpc)', async (reason) => {
    const r = await transitionStatus({ ...plain, reason })
    expect(r).toEqual({ ok: true, requestId: 'req-1' })
    expect(m.calls).toEqual(['rpc:guard_request_transition'])
  })

  it('an allowed reason still takes the restore rpc', async () => {
    const r = await transitionStatus({ ...restore, reason: 'materializations noted' })
    expect(r.ok).toBe(true)
    expect(m.calls).toEqual(['rpc:gm_revert_request_bound'])
  })
})
