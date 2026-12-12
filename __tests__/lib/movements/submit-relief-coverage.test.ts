import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// submitMovement with the reliefCoverage option (PR 4b, T7): the admin RPC path calls gm_file_relief_coverage instead of
// gm_file_movement, so the movement and its dar_relief_coverage row are ONE transaction. This file drives the REAL submit.ts +
// file-movement.ts against a fake Supabase client and pins:
//   - the option routes to the wrapper (one rpc, p_movement + p_coverage, no direct write)
//   - the option off the RPC path (a supervisor's filing is not this; an admin request_back_to_duty is) fails closed, before any write
//   - already_recorded -> ok with alreadyRecorded, and EVERY post-commit effect is skipped (the earlier attempt owns them)
//   - every non-committed reply (other_open_loan, closed store, conflict, refusal, unknown) has no side effects

const m = vi.hoisted(() => ({
  isAdmin: true,
  rpcReply: (() => ({ data: null, error: null, status: 200 })) as () => unknown,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  ops: [] as string[],
  revalidatePath: vi.fn(),
  transitionMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  fireMovementNotification: vi.fn(),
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
      if (fn === 'licence_posting_precheck') return { data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 }
      m.ops.push(`rpc.${fn}`)
      m.rpcCalls.push({ fn, args })
      return m.rpcReply()
    },
    from(table: string) {
      let op = 'select'
      const q: Record<string, unknown> = {
        select: () => q,
        insert: () => { op = 'insert'; return q },
        update: () => { op = 'update'; return q },
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => {
          m.ops.push(`${table}.select`)
          if (table === 'employees') return { data: { status: 'on_duty', detachment_id: 'det-0' } }
          return { data: null }
        },
        single: async () => {
          m.ops.push(`${table}.${op}`)
          return { data: { id: 'plain-mov-1' }, error: null }
        },
        then: (resolve: (v: unknown) => unknown) => {
          m.ops.push(`${table}.${op}`)
          return resolve({ data: null, error: null })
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
    },
    attachments: [],
  }),
  uploadAttachment: vi.fn(),
}))
// A real supervisor's filing is roster-checked first (the check itself is covered in lib/movements/__tests__/submit-db-error.test.ts); here it passes.
vi.mock('@/lib/guard-requests/guard-scope', () => ({ isGuardOnRoster: async () => true }))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: vi.fn().mockResolvedValue(null),
  DUP_AUTOFLAG_NOTES: 'dup notes',
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { movement: { create: 'movement.create', review: 'movement.review' } },
  logAuditEvent: m.logAuditEvent,
}))
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  transitionMovement: m.transitionMovement,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true, access: { isAdmin: m.isAdmin } }),
}))
vi.mock('@/lib/movements/notifications', () => ({
  fireMovementNotification: m.fireMovementNotification,
  fireFilerMovementNotification: vi.fn(),
  movementNotificationEventForEdge: () => null,
}))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/training/retro-admin', () => ({
  getAssignmentTrainingWarnings: async () => new Map(),
}))

import { submitMovement } from '@/lib/movements/submit'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/status-transitions'
import {
  FILE_OUTCOME_UNKNOWN_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
  RELIEF_OTHER_LOAN_MESSAGE,
  buildReliefCoveragePayload,
} from '@/lib/movements/file-movement'

const NEW_ID = '11111111-1111-4111-8111-111111111111'
const COVERAGE_ID = '33333333-3333-4333-8333-333333333333'
const RAW_DB_TEXT = 'new row for relation "dar_relief_coverage" violates check constraint "secret_constraint_name"'
const CLOSED_STORE_MESSAGE =
  "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement."

const coverage = buildReliefCoveragePayload({
  darEntryId: 'dar-1',
  reliefGuardId: 'guard-1',
  sourceDetachmentId: 'det-1',
  reliefArrivedAt: '2026-10-01T08:00:00+08:00',
})

const committed = (over: Record<string, unknown> = {}) => ({
  data: { status: 'committed', id: NEW_ID, duplicate_of: null, applied: true, coverage_id: COVERAGE_ID, relinked: false, ...over },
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

function expectNoEffects() {
  expect(m.rpcCalls).toHaveLength(1) // one call, never a retry
  expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
  expect(m.transitionMovement).not.toHaveBeenCalled()
  expect(m.logAuditEvent).not.toHaveBeenCalled()
  expect(m.fireMovementNotification).not.toHaveBeenCalled()
  expect(m.revalidatePath).not.toHaveBeenCalled()
}

let consoleErrorSpy: MockInstance

beforeEach(() => {
  m.isAdmin = true
  m.rpcReply = () => committed()
  m.rpcCalls.length = 0
  m.ops.length = 0
  m.revalidatePath.mockReset()
  m.transitionMovement.mockReset()
  m.transitionMovement.mockResolvedValue({ ok: true })
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.fireMovementNotification.mockReset()
  m.consoleError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
})

describe('submitMovement reliefCoverage: routes to gm_file_relief_coverage', () => {
  it('files with exactly one rpc(gm_file_relief_coverage) carrying p_movement and p_coverage, and no direct write', async () => {
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', revalidate: false, reliefCoverage: coverage })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false, coverageId: COVERAGE_ID })
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].fn).toBe('gm_file_relief_coverage')
    expect(Object.keys(m.rpcCalls[0].args).sort()).toEqual(['p_coverage', 'p_movement'])
    expect(m.rpcCalls[0].args.p_coverage).toEqual(coverage)
    expect(m.rpcCalls[0].args.p_movement).toMatchObject({
      expected_status: 'on_duty',
      row: { movement_type: 'on_duty_borrowed', guard_id: 'guard-1' },
    })
    expect(m.ops).not.toContain('guard_movement_reports.insert')
    expect(m.ops).not.toContain('dar_relief_coverage.insert')
    expect(m.ops).not.toContain('employees.update')
  })

  it('a committed reply runs the post-commit effects (audit) as a plain filing does', async () => {
    await submitMovement(form('on_duty_borrowed'), { audience: 'admin', revalidate: false, reliefCoverage: coverage })
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({ action: 'movement.create', resourceId: NEW_ID })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('a re-linked committed reply (M2) is a new movement: audit fires and coverageId is passed on', async () => {
    m.rpcReply = () => committed({ relinked: true })
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', revalidate: false, reliefCoverage: coverage })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false, coverageId: COVERAGE_ID })
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it("the Manhour relief path (gatedBy 'manhour' + reliefCoverage, as recordReliefCoverage passes both) still reaches gm_file_relief_coverage", async () => {
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', revalidate: false, gatedBy: 'manhour', reliefCoverage: coverage })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false, coverageId: COVERAGE_ID })
    expect(m.rpcCalls.map((c) => c.fn)).toEqual(['gm_file_relief_coverage'])
  })

  it("gatedBy 'manhour' WITHOUT reliefCoverage is refused before any rpc, upload or write", async () => {
    const res = await submitMovement(form('resigned'), { audience: 'admin', revalidate: false, gatedBy: 'manhour' })
    expect(res).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(m.rpcCalls).toEqual([])
    expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  it('without the option the plain gm_file_movement call is unchanged', async () => {
    m.rpcReply = () => ({ data: { status: 'committed', id: NEW_ID, duplicate_of: null, applied: true }, error: null, status: 200 })
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', revalidate: false })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false })
    expect(m.rpcCalls[0].fn).toBe('gm_file_movement')
  })
})

describe('submitMovement reliefCoverage: fails closed off the RPC path', () => {
  it('a movement type that carries no status (admin request_back_to_duty) is refused before any write', async () => {
    const res = await submitMovement(form('request_back_to_duty'), { audience: 'admin', revalidate: false, reliefCoverage: coverage })
    expect(res).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(m.rpcCalls).toEqual([])
    expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a non-admin filer (the plain insert path) is refused before any write', async () => {
    m.isAdmin = false
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'supervisor', supervisorScopeIds: ['det-1'], revalidate: false, reliefCoverage: coverage })
    expect(res).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(m.rpcCalls).toEqual([])
    expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
    expect(m.logAuditEvent).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('submitMovement reliefCoverage: already_recorded', () => {
  it('is ok with alreadyRecorded and skips the audit event, the notice and the revalidation', async () => {
    m.rpcReply = () => ({ data: { status: 'already_recorded', id: NEW_ID, coverage_id: COVERAGE_ID }, error: null, status: 200 })
    const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', reliefCoverage: coverage })
    expect(res).toEqual({ ok: true, id: NEW_ID, isDuplicate: false, coverageId: COVERAGE_ID, alreadyRecorded: true })
    expectNoEffects()
  })
})

describe('submitMovement reliefCoverage: every other reply is a fixed message with no effects and no retry', () => {
  const cases: Array<{ name: string; reply: () => unknown; message: string; unknown: boolean }> = [
    {
      name: 'other_open_loan (O23)',
      reply: () => ({ data: { status: 'other_open_loan' }, error: null, status: 200 }),
      message: RELIEF_OTHER_LOAN_MESSAGE,
      unknown: false,
    },
    {
      name: 'the destination store is closed',
      reply: () => ({
        data: { status: 'conflict', reason: 'store_closed', detachment_id: 'det-9', detachment_name: 'Alpha Mall', end_date: '2026-10-31' },
        error: null,
        status: 200,
      }),
      message: CLOSED_STORE_MESSAGE,
      unknown: false,
    },
    {
      name: 'conflict (the guard status changed)',
      reply: () => ({ data: { status: 'conflict', current_status: 'resigned' }, error: null, status: 200 }),
      message: GUARD_STATUS_CHANGED_MESSAGE,
      unknown: false,
    },
    {
      name: 'busy (55P03)',
      reply: () => ({ data: null, error: { code: '55P03', message: RAW_DB_TEXT }, status: 500 }),
      message: GUARD_RECORD_BUSY_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused P0002',
      reply: () => ({ data: null, error: { code: 'P0002', message: RAW_DB_TEXT }, status: 404 }),
      message: GUARD_RECORD_NOT_UPDATED_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused 42501',
      reply: () => ({ data: null, error: { code: '42501', message: RAW_DB_TEXT }, status: 403 }),
      message: COMMIT_REFUSED_MESSAGE,
      unknown: false,
    },
    {
      name: 'refused P0001 (never the database text in coverage mode)',
      reply: () => ({ data: null, error: { code: 'P0001', message: RAW_DB_TEXT }, status: 400 }),
      message: COMMIT_REFUSED_MESSAGE,
      unknown: false,
    },
    {
      name: 'lost reply (status 0)',
      reply: () => ({ data: null, error: null, status: 0 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
    {
      name: 'a thrown rpc',
      reply: () => { throw new Error(RAW_DB_TEXT) },
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
      unknown: true,
    },
  ]

  for (const c of cases) {
    it(`${c.name}`, async () => {
      m.rpcReply = c.reply
      const res = await submitMovement(form('on_duty_borrowed'), { audience: 'admin', reliefCoverage: coverage })
      expect(res).toEqual(c.unknown ? { ok: false, error: c.message, outcomeUnknown: true } : { ok: false, error: c.message, ...(c.message === GUARD_STATUS_CHANGED_MESSAGE ? { guardChanged: true } : {}) })
      expect(JSON.stringify(res)).not.toContain('secret_constraint_name')
      expectNoEffects()
      for (const call of m.consoleError.mock.calls) expect(JSON.stringify(call)).not.toContain('secret_constraint_name')
    })
  }
})
