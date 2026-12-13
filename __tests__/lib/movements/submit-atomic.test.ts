import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// submitMovement, admin path (#1623 PR 4, T7): an admin filing of a status-bearing movement is ONE rpc('gm_file_movement') call = one
// transaction. This file drives the REAL submit.ts + file-movement.ts + the real message constants against a fake Supabase client
// that records every table operation, and pins:
//   - the payload of the single rpc call (and that no direct guard_movement_reports insert / employees update is made on this path)
//   - committed -> the post-commit effects (RBTD advance, audit, discipline notice, revalidation) run, isDuplicate from duplicate_of
//   - every other outcome -> the fixed owner-confirmed text, NO effects, NO second call (the no-retry regression), and
//     `outcomeUnknown: true` for the unknown outcome alone
//   - the non-RPC path (a real supervisor, an admin RBTD) keeps the plain insert

const m = vi.hoisted(() => ({
  isAdmin: true,
  guardStatus: 'on_duty' as string | null,
  openRbtd: null as { id: string } | null,
  // The reply the fake rpc gives (a function so a test can throw / reject).
  rpcReply: (() => ({ data: null, error: null, status: 200 })) as () => unknown,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  // The licence duty-block pre-check's reply (licence_posting_precheck) and the arguments it was asked with.
  precheck: (() => ({ data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 })) as () => unknown,
  precheckArgs: [] as Array<Record<string, unknown>>,
  // gm_submit_movement (a supervisor's filing, an admin's request_back_to_duty; #2900 PR 6): its calls and the reply the fake database gives.
  submitCalls: [] as Array<Record<string, unknown>>,
  submitReply: (() => ({ data: null, error: null, status: 200 })) as () => unknown,
  // Every operation the fake client saw: `${table}.${op}`.
  ops: [] as string[],
  inserted: [] as Array<{ table: string; row: Record<string, unknown> }>,
  employeesReads: 0,
  revalidatePath: vi.fn(),
  transitionMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  kickDisciplineNotice: vi.fn(),
  findDuplicateMovement: vi.fn(),
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))

function makeSupabase() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: null }) }) },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      // The licence duty-block pre-check (licence_posting_precheck) is a separate, read-only call: answered here with "not blocked" and kept out of the
    // call log, so every "exactly one rpc" assertion below still describes the FILING call.
      if (fn === 'licence_posting_precheck') { m.precheckArgs.push(args); return m.precheck() }
      if (fn === 'gm_submit_movement') { m.ops.push('rpc.gm_submit_movement'); m.submitCalls.push(args); return m.submitReply() }
      m.ops.push(`rpc.${fn}`)
      m.rpcCalls.push({ fn, args })
      return m.rpcReply()
    },
    from(table: string) {
      let op = 'select'
      let selectedCols = ''
      const q: Record<string, unknown> = {
        select: (cols?: string) => { selectedCols = cols ?? ''; return q },
        insert: (row: Record<string, unknown>) => { op = 'insert'; m.inserted.push({ table, row }); return q },
        update: () => { op = 'update'; return q },
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => {
          m.ops.push(`${table}.select`)
          if (table === 'employees') {
            m.employeesReads++
            return { data: { status: m.guardStatus, detachment_id: 'det-0' } }
          }
          if (table === 'guard_movement_reports' && selectedCols === 'id') return { data: m.openRbtd }
          return { data: null }
        },
        single: async () => {
          m.ops.push(`${table}.${op}`)
          return { data: { id: 'plain-mov-1' }, error: null }
        },
        then: (resolve: (v: unknown) => unknown) => {
          m.ops.push(`${table}.${op}`)
          return resolve(op === 'update' ? { error: null, count: 1 } : { data: null, error: null })
        },
      }
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeSupabase() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }),
}))
vi.mock('@/lib/movements/payload', () => ({
  parseMovementPayload: (fd: FormData) => ({
    ok: true,
    payload: {
      movement_type: String(fd.get('movementType')),
      detachment_id: 'det-1',
      guard_id: 'guard-1',
      effective_date: '2026-10-01',
      notes: 'n',
      reviewer_notes: null,
      ...(fd.get('movementType') === 'request_back_to_duty' ? { rbtd_is_discipline_case: true, rbtd_violation_count: 2 } : {}),
    },
    attachments: [],
  }),
  uploadAttachment: vi.fn(),
}))
// A real supervisor's filing is roster-checked first (the check itself is covered in lib/movements/__tests__/submit-db-error.test.ts); here it passes.
vi.mock('@/lib/guard-requests/guard-scope', () => ({ isGuardOnRoster: async () => true }))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: m.findDuplicateMovement,
  DUP_AUTOFLAG_NOTES: 'dup notes',
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { movement: { create: 'movement.create', review: 'movement.review', licence_override: 'movement.licence_override' } },
  logAuditEvent: m.logAuditEvent,
}))
// The real module (constants, classifier, statusForMovement); only the writer is replaced.
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  transitionMovement: m.transitionMovement,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true, access: { isAdmin: m.isAdmin } }),
}))
vi.mock('@/lib/movements/discipline-notice', () => ({
  kickDisciplineNotice: m.kickDisciplineNotice,
  kickOwedDisciplineNoticesForGuard: vi.fn(),
}))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: vi.fn(),
  movementNotificationEventForEdge: () => null,
}))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => { m.ops.push('gate'); return { allowed: true } },
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/training/retro-admin', () => ({
  getAssignmentTrainingWarnings: async () => new Map(),
}))

import { submitMovement } from '@/lib/movements/submit'
import {
  COMMIT_REFUSED_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
} from '@/lib/movements/status-transitions'
import {
  FILE_OUTCOME_UNKNOWN_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
} from '@/lib/movements/file-movement'

const NEW_ID = '11111111-1111-4111-8111-111111111111'
const CANON_ID = '22222222-2222-4222-8222-222222222222'
const RAW_DB_TEXT = 'new row for relation "guard_movement_reports" violates check constraint "secret_constraint_name"'

// Columns gm_file_movement owns (supabase/migrations/20261108120000_gm_file_movement.sql v_owned): a row carrying one is refused.
const RPC_OWNED = [
  'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status',
  'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
  'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id',
]

const committed = (over: Record<string, unknown> = {}) => ({
  data: { status: 'committed', id: NEW_ID, duplicate_of: null, applied: true, ...over },
  error: null,
  status: 200,
})

function form(type: string) {
  const fd = new FormData()
  fd.set('movementType', type)
  fd.set('guardId', 'guard-1') // the roster check reads the form's guard; the mocked payload names the same one
  fd.set('photo_urls', '["https://x.example/p1.jpg"]')
  return fd
}

/** Asserts nothing after the (failed) filing touched the database or fanned out. */
function expectNoEffects() {
  expect(m.rpcCalls).toHaveLength(1) // one call, never a retry
  expect(m.employeesReads).toBe(1) // the pre-check read only: no re-read after a conflict
  expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
  expect(m.transitionMovement).not.toHaveBeenCalled()
  expect(m.logAuditEvent).not.toHaveBeenCalled()
  expect(m.kickDisciplineNotice).not.toHaveBeenCalled()
  expect(m.revalidatePath).not.toHaveBeenCalled()
}

let consoleErrorSpy: MockInstance

beforeEach(() => {
  m.isAdmin = true
  m.guardStatus = 'on_duty'
  m.openRbtd = null
  m.rpcReply = () => committed()
  m.rpcCalls.length = 0
  m.submitCalls.length = 0
  m.submitReply = () => submitted()
  m.precheck = () => ({ data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 })
  m.precheckArgs.length = 0
  m.ops.length = 0
  m.inserted.length = 0
  m.employeesReads = 0
  m.revalidatePath.mockReset()
  m.transitionMovement.mockReset()
  m.transitionMovement.mockResolvedValue({ ok: true })
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.kickDisciplineNotice.mockReset()
  m.findDuplicateMovement.mockReset()
  m.findDuplicateMovement.mockResolvedValue(null)
  m.consoleError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
})

describe('submitMovement admin path: one rpc call, no direct writes', () => {
  it('files with exactly one rpc(gm_file_movement) and makes no direct insert or employees update', async () => {
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })

    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].fn).toBe('gm_file_movement')
    expect(Object.keys(m.rpcCalls[0].args)).toEqual(['p'])
    // No `.from('guard_movement_reports').insert(...)` and no `.from('employees').update(...)` anywhere on this path.
    expect(m.inserted).toEqual([])
    expect(m.ops).not.toContain('guard_movement_reports.insert')
    expect(m.ops).not.toContain('employees.update')
    // The duplicate check lives in the RPC now, under the row lock.
    expect(m.findDuplicateMovement).not.toHaveBeenCalled()
  })

  it('sends {row, expected_status, dup_notes}: the status read before filing, the movement columns, no RPC-owned column', async () => {
    m.guardStatus = 'on_leave_vacation'
    await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    const p = m.rpcCalls[0].args.p as { row: Record<string, unknown>; expected_status: unknown; dup_notes: unknown }
    expect(Object.keys(p).sort()).toEqual(['dup_notes', 'expected_status', 'row'])
    expect(p.expected_status).toBe('on_leave_vacation')
    expect(p.dup_notes).toBe('dup notes')
    expect(p.row).toMatchObject({
      guard_id: 'guard-1',
      detachment_id: 'det-1',
      movement_type: 'on_sick_leave',
      effective_date: '2026-10-01',
      notes: 'n',
      photo_urls: ['https://x.example/p1.jpg'],
    })
    for (const col of RPC_OWNED) expect(p.row, col).not.toHaveProperty(col)
  })

  it('sends expected_status null when the guard has no status', async () => {
    m.guardStatus = null
    await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect((m.rpcCalls[0].args.p as { expected_status: unknown }).expected_status).toBeNull()
  })

  it('an admin filing from the supervisors portal (audience supervisor) takes the same single rpc', async () => {
    const res = await submitMovement(form('on_sick_leave'), { audience: 'supervisor' })
    expect(res).toMatchObject({ ok: true, id: NEW_ID })
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.inserted).toEqual([])
  })
})

describe('submitMovement admin path: committed runs the post-commit effects', () => {
  it('audit event (with the RPC id), revalidation of both paths, isDuplicate false', async () => {
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({
      action: 'movement.create',
      resourceId: NEW_ID,
      metadata: { movement_type: 'on_sick_leave', guard_id: 'guard-1', is_duplicate: false, audience: 'admin' },
    })
    expect(m.revalidatePath.mock.calls.map((c) => c[0])).toEqual([
      '/dashboard/admin/deployment/guard-movement',
      '/dashboard/supervisors-portal/roster',
    ])
  })

  it('revalidate:false skips revalidatePath', async () => {
    await submitMovement(form('on_sick_leave'), { audience: 'admin', revalidate: false })
    expect(m.revalidatePath).not.toHaveBeenCalled()
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('an applied Assignment Order advances an open approved_back_to_duty RBTD, linked to the new movement', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', revalidate: false })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })
    expect(m.transitionMovement).toHaveBeenCalledTimes(1)
    expect(m.transitionMovement.mock.calls[0][0]).toMatchObject({
      movementId: 'rbtd-1',
      fromStatus: 'approved_back_to_duty',
      toStatus: 'back_to_duty',
      resultingMovementId: NEW_ID,
      revalidate: false,
    })
  })

  it('an Assignment Order with no open RBTD advances nothing', async () => {
    await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(m.transitionMovement).not.toHaveBeenCalled()
  })

  it('a duplicate parked behind a canonical (duplicate_of set, applied false): isDuplicate true, no RBTD advance, audit says duplicate', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    m.rpcReply = () => committed({ duplicate_of: CANON_ID, applied: false })
    const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: true })
    expect(m.transitionMovement).not.toHaveBeenCalled()
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({ resourceId: NEW_ID, metadata: { is_duplicate: true } })
    expect(m.revalidatePath).toHaveBeenCalled()
  })
})

describe('submitMovement admin path: every other outcome is a fixed message with no effects and no retry', () => {
  const cases: Array<{ name: string; reply: () => unknown; message: string; unknown: boolean }> = [
    {
      name: 'conflict (the guard status changed)',
      reply: () => ({ data: { status: 'conflict', current_status: 'on_duty' }, error: null, status: 200 }),
      message: GUARD_STATUS_CHANGED_MESSAGE,
      unknown: false,
    },
    {
      name: 'busy (55P03 lock timeout, surfaced as a 500)',
      reply: () => ({ data: null, error: { code: '55P03', message: RAW_DB_TEXT }, status: 500 }),
      message: GUARD_RECORD_BUSY_MESSAGE,
      unknown: false,
    },
    {
      name: 'busy (40P01 deadlock)',
      reply: () => ({ data: null, error: { code: '40P01', message: RAW_DB_TEXT }, status: 500 }),
      message: GUARD_RECORD_BUSY_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused P0002 (guard not found / not updated)',
      reply: () => ({ data: null, error: { code: 'P0002', message: RAW_DB_TEXT }, status: 404 }),
      message: GUARD_RECORD_NOT_UPDATED_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused 42501 (not an active admin)',
      reply: () => ({ data: null, error: { code: '42501', message: RAW_DB_TEXT }, status: 403 }),
      message: COMMIT_REFUSED_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused 22023 (payload refused)',
      reply: () => ({ data: null, error: { code: '22023', message: RAW_DB_TEXT }, status: 400 }),
      message: COMMIT_REFUSED_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused 23514 (a CHECK; the raw constraint text must not leak)',
      reply: () => ({ data: null, error: { code: '23514', message: RAW_DB_TEXT }, status: 400 }),
      message: COMMIT_REFUSED_MESSAGE,
      unknown: false,
    },
    {
      name: 'unknown (transport status 0)',
      reply: () => ({ data: null, error: { message: RAW_DB_TEXT }, status: 0 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
    {
      name: 'unknown (gateway 502 with no database code)',
      reply: () => ({ data: null, error: { message: '<html>502 Bad Gateway</html>' }, status: 502 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
    {
      name: 'unknown (a reply that is not a committed / conflict body)',
      reply: () => ({ data: { status: 'weird' }, error: null, status: 200 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
    {
      name: 'unknown (the rpc throws)',
      reply: () => { throw new Error(RAW_DB_TEXT) },
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
  ]

  for (const c of cases) {
    it(c.name, async () => {
      m.openRbtd = { id: 'rbtd-1' } // an AO that WOULD advance it if it committed
      m.rpcReply = c.reply
      const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
      if (c.unknown) expect(res).toEqual({ ok: false, error: c.message, outcomeUnknown: true })
      else expect(res).toEqual({ ok: false, error: c.message, ...(c.message === GUARD_STATUS_CHANGED_MESSAGE ? { guardChanged: true } : {}) })
      // `outcomeUnknown` is set for the unknown outcome ALONE (a proven rollback must stay retryable).
      expect('outcomeUnknown' in res).toBe(c.unknown)
      expect(JSON.stringify(res)).not.toContain('secret_constraint_name')
      expectNoEffects()
    })
  }

  it('logs one constant line with allowlisted keys only (no message text, no raw error)', async () => {
    m.rpcReply = () => ({ data: null, error: { code: '55P03', message: RAW_DB_TEXT }, status: 500 })
    await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    const [msg, meta] = m.consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(msg).toMatch(/^\[movements\] /)
    expect(msg).not.toContain('55P03')
    expect(msg).not.toContain('guard-1')
    expect(meta).toEqual({ kind: 'busy', code: '55P03', guardId: 'guard-1' })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('secret_constraint_name')
  })

  it('a conflict logs no database code (it has none)', async () => {
    m.rpcReply = () => ({ data: { status: 'conflict', current_status: 'on_duty' }, error: null, status: 200 })
    await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    const [, meta] = m.consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta).toEqual({ kind: 'conflict', guardId: 'guard-1' })
  })
})

const submitted = (over: Record<string, unknown> = {}) => ({
  data: { status: 'committed', id: 'plain-mov-1', duplicate_of: null, review_status: 'pending', licence_hold: null, rbtd_violation_count: null, rbtd_is_discipline_case: null, ...over },
  error: null,
  status: 200,
})

describe('submitMovement non-RPC path: one gm_submit_movement call', () => {
  it('a real supervisor files with ONE gm_submit_movement call and no derived column in the row; no filing rpc, no direct insert, no employees write', async () => {
    m.isAdmin = false
    const res = await submitMovement(form('on_sick_leave'), { audience: 'supervisor', supervisorScopeIds: ['det-1'] })
    expect(res).toEqual({ ok: true, id: 'plain-mov-1', isDuplicate: false })
    expect(m.rpcCalls).toEqual([])
    expect(m.submitCalls).toHaveLength(1)
    expect(m.inserted).toEqual([])
    const sent = m.submitCalls[0].p_row as Record<string, unknown>
    expect(sent).toMatchObject({ movement_type: 'on_sick_leave', guard_id: 'guard-1' })
    // Catches a caller that still builds what the database now derives (a caller duplicate_of is refused 22023, so sending one would fail every duplicate filing).
    for (const k of ['submitted_by', 'review_status', 'duplicate_of', 'applied_to_status']) expect(sent).not.toHaveProperty(k)
    expect(m.findDuplicateMovement).not.toHaveBeenCalled()
    expect(m.ops).not.toContain('employees.update')
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('a supervisor duplicate: the database parks it; the app sends no note (the database writes it) and reads the duplicate flag from the reply', async () => {
    m.isAdmin = false
    m.submitReply = () => submitted({ duplicate_of: CANON_ID, review_status: 'needs_review' })
    const res = await submitMovement(form('on_sick_leave'), { audience: 'supervisor', supervisorScopeIds: ['det-1'] })
    expect(res).toEqual({ ok: true, id: 'plain-mov-1', isDuplicate: true })
    expect(Object.keys(m.submitCalls[0])).toEqual(['p_row'])   // the database writes the standard duplicate note itself
    // R1-B7: the quota token is spent inside gm_submit_movement; a second one here would count a supervisor filing twice
    expect(m.ops).not.toContain('gate')
  })

  it('an admin Request-Back-To-Duty goes through gm_submit_movement (the database derives pending and the discipline fields), no filing rpc, no employees write, and kicks the discipline notice delivery for the saved row', async () => {
    m.submitReply = () => submitted({ rbtd_violation_count: 3, rbtd_is_discipline_case: true })
    const res = await submitMovement(form('request_back_to_duty'), { audience: 'admin' })
    expect(res).toEqual({ ok: true, id: 'plain-mov-1', isDuplicate: false })
    expect(m.rpcCalls).toEqual([])
    expect(m.submitCalls).toHaveLength(1)
    expect(m.ops).not.toContain('employees.update')
    // Catches the notice being decided from the app's own (forgeable, parser-computed) flag: the delivery is kicked for the SAVED row and reads the database's flag and count off it (#3416).
    expect(m.kickDisciplineNotice).toHaveBeenCalledExactlyOnceWith('plain-mov-1')
  })

  it('an admin RBTD that the database parks as a duplicate reads as a duplicate', async () => {
    m.submitReply = () => submitted({ duplicate_of: CANON_ID, review_status: 'needs_review' })
    const res = await submitMovement(form('request_back_to_duty'), { audience: 'admin' })
    expect(res).toMatchObject({ ok: true, isDuplicate: true })
  })
})

// Rev 2.3 decided 1 (PR 4, T17): a caller that already proved its case open against a guard status it loaded passes that status as
// `expectedGuardStatus`. It REPLACES the status submitMovement read as the payload's expected_status; when the two differ the filing
// stops with the conflict message and the rpc is never called (the RPC's own compare stays authoritative, this saves the round trip).
describe('submitMovement admin path: requireNoStore (R1-B1)', () => {
  it('calls gm_file_movement_if_unassigned with the expected status', async () => {
    m.guardStatus = 'on_duty'
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', expectedGuardStatus: 'on_duty', requireNoStore: true })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })
    expect(m.rpcCalls.map((c) => c.fn)).toEqual(['gm_file_movement_if_unassigned'])
    expect((m.rpcCalls[0].args.p as { expected_status: unknown }).expected_status).toBe('on_duty')
  })

  it('a store set since the undo (the RPC answers store_set): proven conflict, guardChanged, no unknown flag, no effects', async () => {
    m.guardStatus = 'on_duty'
    m.rpcReply = () => ({ data: { status: 'conflict', reason: 'store_set', current_status: 'on_duty' }, error: null, status: 200 })
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', expectedGuardStatus: 'on_duty', requireNoStore: true })
    expect(res).toMatchObject({ ok: false, guardChanged: true })
    expect('outcomeUnknown' in res).toBe(false)
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('fails closed off the plain admin RPC path (a supervisor filing): refused, nothing called', async () => {
    const res = await submitMovement(form('assignment_order'), { audience: 'supervisor', requireNoStore: true })
    expect(res).toMatchObject({ ok: false })
    expect(m.rpcCalls).toEqual([])
  })
})

describe('submitMovement admin path: expectedGuardStatus', () => {
  const sentExpected = () => (m.rpcCalls[0].args.p as { expected_status: unknown }).expected_status

  it('a value equal to the read status goes out as the payload expected_status', async () => {
    m.guardStatus = 'awol_confirmed'
    const res = await submitMovement(form('awol_notice_sent'), { audience: 'admin', expectedGuardStatus: 'awol_confirmed' })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })
    expect(m.rpcCalls).toHaveLength(1)
    expect(sentExpected()).toBe('awol_confirmed')
  })

  it('a value that differs from the read status: the conflict message, the rpc is NOT called, no effects', async () => {
    m.guardStatus = 'on_duty' // the guard moved (e.g. the roster import returned him) after the caller loaded awol_confirmed
    m.openRbtd = { id: 'rbtd-1' }
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', expectedGuardStatus: 'awol_confirmed' })
    expect(res).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE, guardChanged: true })
    // A proven rollback, retryable: never the unknown-outcome flag.
    expect('outcomeUnknown' in res).toBe(false)
    expect(m.rpcCalls).toEqual([])
    expect(m.employeesReads).toBe(1) // the one pre-check read, no re-read to "retry" with
    expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
    expect(m.findDuplicateMovement).not.toHaveBeenCalled()
    expect(m.transitionMovement).not.toHaveBeenCalled()
    expect(m.logAuditEvent).not.toHaveBeenCalled()
    expect(m.kickDisciplineNotice).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
    // One constant log line, ids / enums only (h14).
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    const [msg, meta] = m.consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(msg).toMatch(/^\[movements\] /)
    expect(meta).toEqual({ kind: 'conflict', guardId: 'guard-1' })
  })

  it('null means "the caller loaded no status": it matches a guard with no status and is sent as null', async () => {
    m.guardStatus = null
    await submitMovement(form('on_sick_leave'), { audience: 'admin', expectedGuardStatus: null })
    expect(m.rpcCalls).toHaveLength(1)
    expect(sentExpected()).toBeNull()
  })

  it('null against a guard that has a status is a conflict (an empty embed fails closed, it is never "no check")', async () => {
    m.guardStatus = 'awol_confirmed'
    const res = await submitMovement(form('awol_notice_sent'), { audience: 'admin', expectedGuardStatus: null })
    expect(res).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE, guardChanged: true })
    expect(m.rpcCalls).toEqual([])
  })

  it('a string against a guard that has no status is a conflict', async () => {
    m.guardStatus = null
    const res = await submitMovement(form('awol_notice_sent'), { audience: 'admin', expectedGuardStatus: 'awol_confirmed' })
    expect(res).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE, guardChanged: true })
    expect(m.rpcCalls).toEqual([])
  })

  it('omitted: the status read before filing is sent (today\'s behaviour), including when the option key is present but undefined', async () => {
    m.guardStatus = 'on_leave_vacation'
    await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(sentExpected()).toBe('on_leave_vacation')
    m.rpcCalls.length = 0
    await submitMovement(form('on_sick_leave'), { audience: 'admin', expectedGuardStatus: undefined })
    expect(m.rpcCalls).toHaveLength(1)
    expect(sentExpected()).toBe('on_leave_vacation')
  })

  it('ignored on the non-RPC path: a real supervisor files normally even with a differing value', async () => {
    m.isAdmin = false
    m.guardStatus = 'on_duty'
    const res = await submitMovement(form('on_sick_leave'), { audience: 'supervisor', supervisorScopeIds: ['det-1'], expectedGuardStatus: 'awol_confirmed' })
    expect(res).toEqual({ ok: true, id: 'plain-mov-1', isDuplicate: false })
    expect(m.rpcCalls).toEqual([])
    expect(m.submitCalls).toHaveLength(1)
  })

  it('ignored on the non-RPC path: an admin Request-Back-To-Duty takes the plain insert even with a differing value', async () => {
    m.guardStatus = 'on_duty'
    const res = await submitMovement(form('request_back_to_duty'), { audience: 'admin', expectedGuardStatus: 'awol_confirmed' })
    expect(res).toEqual({ ok: true, id: 'plain-mov-1', isDuplicate: false })
    expect(m.rpcCalls).toEqual([])
    expect(m.submitCalls).toHaveLength(1)
  })
})

// The expired-licence duty block (plan 2026-11-17-licence-duty-block, O4/O8): the pre-check is a separate read-only call; the filing is
// still ONE rpc. Each case names the production failure it catches.
describe('submitMovement admin path: expired-licence duty block', () => {
  const blocked = (over: Record<string, unknown> = {}) => () => ({
    data: { mode: 'enforce', posting: true, state: 'expired', licence_expiry_date: '2026-03-05', can_override: true, ...over },
    error: null,
    status: 200,
  })

  it('enforce + blocked + no reason: stops before the filing with the fixed sentence and the override flag [a posting of an expired guard reaching the database]', async () => {
    m.precheck = blocked()
    const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(res).toEqual({
      ok: false,
      error: 'Licence expired on 5 Mar 2026',
      licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true },
    })
    expect(m.rpcCalls).toEqual([])
  })

  it('enforce + blocked + a reason: files with ONE rpc whose payload carries the trimmed reason; the intent is audited without the reason text [override lost or reason dropped]', async () => {
    m.precheck = blocked()
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', licenceOverrideReason: '  renewal filed at the office  ' })
    expect(res).toMatchObject({ ok: true, id: NEW_ID })
    expect(m.rpcCalls).toHaveLength(1)
    expect((m.rpcCalls[0].args.p as { licence_override_reason?: string }).licence_override_reason).toBe('renewal filed at the office')
    expect(m.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'movement.licence_override', metadata: expect.not.objectContaining({ reason: expect.anything() }) }))
  })

  it('a licence_blocked conflict from the RPC (the state moved after the pre-check) is the same refusal, nothing else written [pre-check/lock disagreement]', async () => {
    m.rpcReply = () => ({
      data: { status: 'conflict', reason: 'licence_blocked', licence_state: 'missing', licence_expiry_date: null, can_override: false },
      error: null,
      status: 200,
    })
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', licenceOverrideReason: 'x' })
    expect(res).toEqual({ ok: false, error: 'No licence expiry date on file', licenceBlocked: { state: 'missing', date: null, canOverride: false } })
    expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
  })

  it('report mode proceeds and carries a warning (nothing refused anywhere before enforce, O4) [report mode refusing]', async () => {
    m.precheck = blocked({ mode: 'report' })
    const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false, licenceWarning: { state: 'expired', date: '2026-03-05' } })
  })

  it('a filing that is not a posting (the guard goes on leave) is never blocked [blocking a move OFF duty]', async () => {
    m.precheck = blocked({ posting: false })
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(res).toMatchObject({ ok: true })
    expect(m.precheckArgs[0]).toMatchObject({ p_patch: { status: 'on_sick_leave' } })
  })

  it('a failed pre-check fails CLOSED with fixed text and files nothing [a check that did not run reading as not blocked]', async () => {
    m.precheck = () => ({ data: null, error: { code: '57014', message: 'raw db text' }, status: 500 })
    const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(res).toEqual({ ok: false, error: "Could not check the person's security licence — nothing was changed. Try again." })
    expect(m.rpcCalls).toEqual([])
  })
})

describe('submitMovement admin path: requireNoTrackerReport (R3-B1)', () => {
  it('adds require_no_tracker_report to the gm_file_movement payload only when asked', async () => {
    await submitMovement(form('awol_unverified'), { audience: 'admin' })
    expect(m.rpcCalls[0].args.p).not.toHaveProperty('require_no_tracker_report')
    await submitMovement(form('awol_unverified'), { audience: 'admin', requireNoTrackerReport: true })
    expect(m.rpcCalls[1].fn).toBe('gm_file_movement')
    expect(m.rpcCalls[1].args.p).toMatchObject({ require_no_tracker_report: true })
  })

  it('a report another admin filed first (the RPC answers report_exists): proven conflict with an actionable message, no effects', async () => {
    m.rpcReply = () => ({ data: { status: 'conflict', reason: 'report_exists' }, error: null, status: 200 })
    const res = await submitMovement(form('awol_unverified'), { audience: 'admin', requireNoTrackerReport: true })
    expect(res).toMatchObject({ ok: false, guardChanged: true, error: expect.stringMatching(/report was filed/i) })
    expect('outcomeUnknown' in res).toBe(false)
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('fails closed with requireNoStore (a different RPC that does not know the key): refused, nothing called', async () => {
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', requireNoTrackerReport: true, requireNoStore: true })
    expect(res).toMatchObject({ ok: false })
    expect(m.rpcCalls).toEqual([])
  })
})
