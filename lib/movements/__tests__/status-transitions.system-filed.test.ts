// transitionMovement refuses every lifecycle change to a return the roster import filed (D7h, friendly first line;
// the database trigger is the hard line). The refusal is checked BEFORE the state machine, so cancel / undo /
// withdraw / flag / acknowledge all get the same fixed text whatever the row's current status, and nothing is written.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

const m = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  plans: [] as Array<Record<string, any>>,
  writes: 0,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, status: 200 }).then(res)
          if (prop === 'update' || prop === 'insert' || prop === 'delete') return () => { m.writes++; return o }
          if (prop === 'maybeSingle') {
            return () => Promise.resolve(
              table === 'guard_movement_reports'
                ? { data: m.row, error: null }
                : { data: { status: 'on_duty', detachment_id: 'd-old' }, error: null },
            )
          }
          return () => o
        },
      })
      return o
    },
    rpc: async (_n: string, args: { p: Record<string, any> }) => {
      m.plans.push(args.p)
      return { data: { status: 'committed', linked: null }, error: null, status: 200 }
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: async () => {} }))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: async () => {},
  movementNotificationEventForEdge: () => null,
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { transitionMovement } from '../status-transitions'

const REFUSAL = 'Recorded by the roster import — correct the roster sheet instead.'
const IMPORT_NOTES = 'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty; sheet carries no dates'
const SWEEP_NOTES = 'Auto-filed: closes overdue on_sick_leave (due back 2026-10-01) - guard back on duty per roster import'

const baseRow = {
  guard_id: 'g1', movement_type: 'assignment_order', detachment_id: 'd1', effective_date: '2026-11-05',
  applied_to_status: true, prior_status: 'on_sick_leave', prior_detachment_id: 'd-old',
  rbtd_leave_type: null, rbtd_is_discipline_case: null, borrowed_to_detachment_id: null,
}
const args = (fromStatus: string, toStatus: string) =>
  ({ movementId: 'mv1', fromStatus, toStatus, actorId: 'admin-1', actorRole: 'admin', revalidate: false }) as never

beforeEach(() => {
  m.plans.length = 0
  m.writes = 0
})

describe('transitionMovement — a roster-import return is bookkeeping', () => {
  beforeEach(() => {
    m.row = { ...baseRow, review_status: 'acknowledged', submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES }
  })

  it.each([
    ['cancel', 'acknowledged', 'cancelled'],
    ['undo to pending', 'acknowledged', 'pending'],
    ['flag', 'acknowledged', 'flagged'],
    ['withdraw', 'flagged', 'withdrawn'],
    ['re-acknowledge', 'pending', 'acknowledged'],
  ])('%s is refused with the fixed text and writes nothing', async (_name, from, to) => {
    const r = await transitionMovement(args(from, to))
    expect(r).toEqual({ ok: false, error: REFUSAL })
    expect(m.plans).toEqual([])
    expect(m.writes).toBe(0)
  })

  it('an import-filed borrowed return is refused too', async () => {
    m.row = { ...m.row, movement_type: 'on_duty_borrowed' }
    expect(await transitionMovement(args('acknowledged', 'cancelled'))).toEqual({ ok: false, error: REFUSAL })
  })
})

describe('transitionMovement — rows that are NOT roster-import returns keep working', () => {
  it("the stale-leave sweep's AO can still be cancelled (a real order)", async () => {
    m.row = { ...baseRow, review_status: 'deployed', submitted_by: SYSTEM_ACTOR_ID, notes: SWEEP_NOTES }
    const r = await transitionMovement(args('deployed', 'cancelled'))
    expect(r.ok).toBe(true)
    expect(m.plans).toHaveLength(1)
  })

  it("the import's OUT-movement (a leave) can still be cancelled", async () => {
    m.row = { ...baseRow, movement_type: 'on_sick_leave', review_status: 'acknowledged', submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES }
    const r = await transitionMovement(args('acknowledged', 'cancelled'))
    expect(r.ok).toBe(true)
  })

  it('a person who typed the import prefix into a note is not affected', async () => {
    m.row = { ...baseRow, review_status: 'deployed', submitted_by: 'user-1', notes: IMPORT_NOTES }
    const r = await transitionMovement(args('deployed', 'cancelled'))
    expect(r.ok).toBe(true)
  })
})
