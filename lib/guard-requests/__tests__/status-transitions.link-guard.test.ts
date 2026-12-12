import { beforeEach, describe, expect, it, vi } from 'vitest'

// R1-F1: the plain path of transitionStatus sends the materialized_movement_id link the caller READ in p_expected. A materialize leaves the
// status 'approved', so a cancel / undo-approval decided on a stale read (link null) would otherwise commit on top of it, leaving a
// cancelled / pending request that still carries the link and an applied movement. A stateful fake of guard_request_transition applies the
// same checks as the SQL (status, then every p_expected key against the row) so the guard is exercised end to end through cancelRequest
// and unapproveRequest. (The SQL itself is proven by supabase/tests/rls_guard_request_transition.test.sql.)

type Row = { id: string; status: string; materialized_movement_id: string | null; [k: string]: unknown }

const m = vi.hoisted(() => ({
  row: null as Row | null,
  userId: 'admin-1',
  isAdmin: true,
  afterRead: null as null | (() => void),   // runs right after the action's read of the request: the "concurrent materialize"
  audits: [] as unknown[],
  writes: [] as string[],
  rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// The Deployment edit gate (cancel / undo-approval, admin path) is covered in actions.atomic-writes.test.ts; here the admin is an editor.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ isAdmin: m.isAdmin })),
  assertDetachmentAccess: vi.fn(async () => true),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('../notifications', () => ({ fanOutNotifications: vi.fn(async () => undefined), COGUARD_EXCLUDED_STATUS_IN_LIST: '(x)' }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: { movement: { update: 'guard_movement.update' } } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: m.userId } } }) },
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpcs.push({ name, args })
      if (name !== 'guard_request_transition') return { data: { status: 'restored' }, error: null, status: 200 }
      const row = m.row!
      if (row.status !== args.p_from_status) return { data: { status: 'conflict', reason: 'request_state' }, error: null, status: 200 }
      for (const [k, v] of Object.entries(args.p_expected as Record<string, unknown>)) {
        if (row[k] !== v) return { data: { status: 'conflict', reason: 'request_changed' }, error: null, status: 200 }
      }
      Object.assign(row, args.p_update)
      m.audits.push(args.p_audit)
      return { data: { status: 'ok' }, error: null, status: 200 }
    },
    from: (table: string) => {
      let op = 'select'
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        update: () => { op = 'update'; return q },
        delete: () => { op = 'delete'; return q },
        maybeSingle: async () => ({ data: null, error: null }),   // the closed-store probe finds no guard row: no hit
        insert: async () => { m.writes.push(`${table}.insert`); return { error: null } },
        single: async () => {
          const snapshot = { ...m.row! }
          m.afterRead?.()
          return { data: snapshot, error: null }
        },
        then: (res: (v: unknown) => unknown) => {
          if (op !== 'select') m.writes.push(`${table}.${op}`)
          return Promise.resolve({ data: null, error: null }).then(res)
        },
      }
      return q
    },
  }),
}))

import { cancelRequest, unapproveRequest } from '../actions'
import { ALREADY_MOVED_MESSAGE, REQUEST_CHANGED_MESSAGE } from '../status-transitions'

const approved = (over: Partial<Row> = {}): Row => ({
  id: 'req-1', status: 'approved', materialized_movement_id: null, subject_guard_id: 'g-1', request_type: 'leave',
  filing_supervisor_id: 'sup-1', detachment_id: 'd-home', start_date: '2000-01-01', end_date: null, ...over,
})
const materializeNow = () => { m.row!.materialized_movement_id = 'mv-9' }   // what materialize_one_request stamps; status stays 'approved'
const transitionCalls = () => m.rpcs.filter((c) => c.name === 'guard_request_transition')

beforeEach(() => {
  m.row = approved()
  m.userId = 'admin-1'
  m.isAdmin = true
  m.afterRead = null
  m.audits = []
  m.writes = []
  m.rpcs = []
})

describe.each([
  ['cancelRequest', () => cancelRequest({ request_id: 'req-1' }), 'cancelled'],
  ['unapproveRequest', () => unapproveRequest({ request_id: 'req-1' }), 'pending'],
] as const)('%s on a stale read', (_name, run, target) => {
  it('read link null + a materialize in between: refused (request_changed), the request and the link are untouched, no audit, nothing undone', async () => {
    m.afterRead = materializeNow
    const r = await run()
    expect(r).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.row).toMatchObject({ status: 'approved', materialized_movement_id: 'mv-9' })
    expect(m.audits).toEqual([])
    expect(m.writes).toEqual([])
    expect(transitionCalls()[0].args.p_expected).toEqual({ materialized_movement_id: null })
  })

  it('read link null and nothing in between: commits (the link check does not get in the way)', async () => {
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    expect(m.row).toMatchObject({ status: target, materialized_movement_id: null })
    expect(m.audits).toHaveLength(1)
  })

  it('the retry after the refusal re-reads the id and takes the restore path (a restoreGuard rpc, no plain transition)', async () => {
    m.afterRead = materializeNow
    await run()
    m.afterRead = null
    m.rpcs = []
    await run()   // admin: read id -> restoreGuard -> gm_revert_request_bound, no guard_request_transition
    expect(m.rpcs.map((c) => c.name)).toContain('gm_revert_request_bound')
    expect(transitionCalls()).toEqual([])
  })
})

describe('cancelRequest, non-admin owner', () => {
  beforeEach(() => { m.isAdmin = false; m.userId = 'sup-1' })

  it('a request whose guard was already moved is refused up front (D1): the admin message, no rpc, nothing written', async () => {
    m.row = approved({ materialized_movement_id: 'mv-9' })
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r).toEqual({ ok: false, error: ALREADY_MOVED_MESSAGE })
    expect(m.rpcs).toEqual([])
    expect(m.writes).toEqual([])
    expect(m.row).toMatchObject({ status: 'approved' })
  })

  it('a materialize that lands after the read (link read as null) is refused by the RPC: nothing is committed', async () => {
    m.afterRead = materializeNow
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.row).toMatchObject({ status: 'approved' })
    expect(m.audits).toEqual([])
    expect(m.writes).toEqual([])
  })
})
