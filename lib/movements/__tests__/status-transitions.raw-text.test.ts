// transitionMovement is the shared funnel behind every guard-movement status action: it must never hand database / PostgREST text
// back to a caller (hard rules h34 / h14). Its own two reads (the movement row, has_blocking_tag) and the commit fallback for an
// unrecognised 4xx code return fixed copy; the code goes to a constant-message console.error.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'relation "secret_table" does not exist'

const m = vi.hoisted(() => ({
  movementType: 'on_sick_leave' as string,
  rowRead: { data: null as unknown, error: null as unknown },
  blockRpc: { data: false as unknown, error: null as unknown },
  commitReply: { data: { status: 'committed', linked: null } as unknown, error: null as unknown, status: 200 },
  consoleError: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const from = (table: string) => {
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null, status: 200 }).then(res)
          if (prop === 'maybeSingle') {
            return () => {
              if (table === 'guard_movement_reports') {
                return Promise.resolve(
                  m.rowRead.error
                    ? m.rowRead
                    : {
                        data: {
                          guard_id: 'g1', movement_type: m.movementType, detachment_id: 'd1', effective_date: '2026-10-09',
                          applied_to_status: null, prior_status: null, prior_detachment_id: null,
                          rbtd_leave_type: null, rbtd_is_discipline_case: null, borrowed_to_detachment_id: null,
                        },
                        error: null,
                      },
                )
              }
              if (table === 'employees') return Promise.resolve({ data: { status: 'on_duty', detachment_id: 'd-old' }, error: null, status: 200 })
              return Promise.resolve({ data: null, error: null })
            }
          }
          return () => o
        },
      })
      return o
    }
    return { from, rpc: async () => m.commitReply }
  },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => m.blockRpc }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: async () => {} }))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: async () => {},
  movementNotificationEventForEdge: () => null,
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  BLOCKING_TAG_CHECK_FAILED,
  COMMIT_REFUSED_MESSAGE,
  MOVEMENT_READ_FAILED,
  transitionMovement,
} from '../status-transitions'

const ARGS = {
  movementId: 'mv1', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u1', actorRole: 'admin', revalidate: false,
} as const

const loggedText = () => JSON.stringify(m.consoleError.mock.calls)

beforeEach(() => {
  m.movementType = 'on_sick_leave'
  m.rowRead = { data: null, error: null }
  m.blockRpc = { data: false, error: null }
  m.commitReply = { data: { status: 'committed', linked: null }, error: null, status: 200 }
  m.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

describe('transitionMovement never returns database text', () => {
  it('a failed movement row read returns the fixed text, logs only a constant message + allow-listed keys', async () => {
    m.rowRead = { data: null, error: { message: SECRET, code: '42P01' } }
    const r = await transitionMovement({ ...ARGS })
    expect(r).toEqual({ ok: false, error: MOVEMENT_READ_FAILED })
    expect(JSON.stringify(r)).not.toContain('secret_table')
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(m.consoleError.mock.calls[0][0]).toBe('[movement-transition] movement read failed')
    expect(m.consoleError.mock.calls[0][1]).toEqual({ movementId: 'mv1', code: '42P01' })
    expect(loggedText()).not.toContain('secret_table')
  })

  it('a failed has_blocking_tag check returns the fixed text and never the raw message', async () => {
    m.movementType = 'assignment_order'
    m.blockRpc = { data: null, error: { message: SECRET, code: '42P01' } }
    const r = await transitionMovement({ ...ARGS })
    expect(r).toEqual({ ok: false, error: BLOCKING_TAG_CHECK_FAILED })
    expect(JSON.stringify(r)).not.toContain('secret_table')
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(m.consoleError.mock.calls[0][0]).toBe('[movement-transition] blocking-tag check failed')
    expect(m.consoleError.mock.calls[0][1]).toEqual({ movementId: 'mv1', guardId: 'g1', code: '42P01' })
    expect(loggedText()).not.toContain('secret_table')
  })

  it('a commit rejected with an unrecognised 4xx code returns the generic refusal, not the database text', async () => {
    m.commitReply = { data: null, error: { code: 'PGRST116', message: SECRET }, status: 406 }
    const r = await transitionMovement({ ...ARGS })
    expect(r).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('secret_table')
    expect(loggedText()).not.toContain('secret_table')
  })
})
