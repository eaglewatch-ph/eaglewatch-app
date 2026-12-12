// transitionMovement, applying transition (pending → acknowledged): the snapshot read of the guard's CURRENT record
// (employees.status / detachment_id) must be checked. A failed read used to store prior_status = null and commit, so a
// later revert raised a false "prior state not recorded" follow-up. Now it aborts BEFORE any write (nothing committed).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  writes: [] as { table: string; op: string; payload: unknown }[],
  // every gm_commit_transition plan sent (the movement update + employees patch travel together)
  plans: [] as Array<Record<string, any>>,
  empRead: { data: { status: 'on_duty', detachment_id: 'd-old' } as unknown, error: null as unknown, status: 200 },
  consoleError: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const from = (table: string) => {
      let op = 'select'
      let payload: unknown
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              if (op !== 'select') m.writes.push({ table, op, payload })
              if (table === 'guard_movement_reports' && op === 'update') return Promise.resolve({ data: [{ id: 'mv1' }], error: null, status: 200 }).then(res)
              return Promise.resolve({ data: null, error: null, status: 200 }).then(res)
            }
          }
          if (prop === 'update' || prop === 'insert') return (p: unknown) => ((op = String(prop)), (payload = p), o)
          if (prop === 'maybeSingle') {
            return () => {
              if (table === 'guard_movement_reports') {
                return Promise.resolve({
                  data: {
                    guard_id: 'g1', movement_type: 'on_sick_leave', detachment_id: 'd1', effective_date: '2026-10-09',
                    applied_to_status: null, prior_status: null, prior_detachment_id: null,
                    rbtd_leave_type: null, rbtd_is_discipline_case: null, borrowed_to_detachment_id: null,
                  },
                  error: null,
                })
              }
              if (table === 'employees') return Promise.resolve(m.empRead)
              return Promise.resolve({ data: null, error: null })
            }
          }
          return () => o
        },
      })
      return o
    }
    return {
      from,
      rpc: async (_name: string, args: { p: Record<string, any> }) => {
        m.plans.push(args.p)
        return { data: { status: 'committed', linked: null }, error: null, status: 200 }
      },
    }
  },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: async () => {} }))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: async () => {},
  movementNotificationEventForEdge: () => null,
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { PRIOR_STATE_READ_FAILED, transitionMovement } from '../status-transitions'

const ARGS = {
  movementId: 'mv1', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u1', actorRole: 'admin', revalidate: false,
} as const

// An acknowledge goes to gm_review_movement (#2900 PR 2): the snapshot read still happens first (fail closed), and what it read travels as the
// guard state to compare under the lock (expected_*); the database stores prior_* itself from the locked guard.
const sentCompare = () => (m.plans[0] ? { payload: m.plans[0] } : undefined)

beforeEach(() => {
  m.writes.length = 0
  m.plans.length = 0
  m.empRead = { data: { status: 'on_duty', detachment_id: 'd-old' }, error: null, status: 200 }
  m.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

describe('transitionMovement — the prior-record snapshot read', () => {
  it('a working read sends the state it read as the compare keys and applies (control)', async () => {
    const r = await transitionMovement({ ...ARGS })
    expect(r).toMatchObject({ ok: true, appliedToStatus: true })
    expect(sentCompare()?.payload).toMatchObject({ id: 'mv1', from: 'pending', to_status: 'acknowledged', expected_status: 'on_duty', expected_detachment_id: 'd-old' })
    expect(m.plans).toHaveLength(1)
  })

  it('a FAILED read (a lost reply, status 0) aborts with a short fixed error: no movement write, no employee write', async () => {
    m.empRead = { data: null, error: { message: 'TypeError: fetch failed', code: undefined }, status: 0 }
    const r = await transitionMovement({ ...ARGS })
    expect(r).toEqual({ ok: false, error: PRIOR_STATE_READ_FAILED })
    expect(r).not.toHaveProperty('committed')
    expect(r).not.toHaveProperty('outcomeUnknown')
    // nothing was committed: neither the movement's status nor the guard's record (no RPC at all)
    expect(m.writes).toEqual([])
    expect(m.plans).toEqual([])
    // the raw error text never reaches the caller
    expect(JSON.stringify(r)).not.toMatch(/fetch failed/)
    // one constant-first-arg log with allow-listed keys
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(m.consoleError.mock.calls[0][0]).toBe('[movement-transition] guard record read failed before apply')
    expect(Object.keys(m.consoleError.mock.calls[0][1] as object).sort()).toEqual(['code', 'error', 'guardId', 'movementId', 'status'])
  })

  it('a database-rejected read (4xx with a code) also aborts', async () => {
    m.empRead = { data: null, error: { message: 'permission denied', code: '42501' }, status: 403 }
    expect(await transitionMovement({ ...ARGS })).toEqual({ ok: false, error: PRIOR_STATE_READ_FAILED })
    expect(m.writes).toEqual([])
    expect(m.plans).toEqual([])
  })

  it('a guard row that simply is not there (no error) still proceeds, as before', async () => {
    m.empRead = { data: null, error: null, status: 200 }
    const r = await transitionMovement({ ...ARGS })
    expect(r).toMatchObject({ ok: true })
    // null is a value to compare (the guard must have none), not an absent key
    expect(sentCompare()?.payload).toMatchObject({ expected_status: null, expected_detachment_id: null })
  })
})
