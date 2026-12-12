import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// createAOLikeMovement (#1623 PR 4, T8): the printable AO flow files with ONE rpc('gm_file_movement') call = one transaction (lock the
// guard, compare the status it read, duplicate check, INSERT, flip employees.status + the detachment for an assignment_order).
// This file drives the REAL actions.ts + file-movement.ts + the real message constants against a fake Supabase client that records
// every table operation, and pins:
//   - exactly one rpc call, no direct guard_movement_reports insert, no employees update, no app-side duplicate lookup
//   - the payload: {row, expected_status, dup_notes}, the row carries the ao_* columns and none of the RPC-owned keys
//   - committed -> RBTD advance (applied assignment_order only), audit event, { ok: true, id }
//   - every other outcome -> the fixed owner-confirmed text, NO effects, NO second call (no retry)
//   - the checks before the filing (admin gate, blocking tag, terminal guard, ...) still return before any rpc

const PRECHECK_VALID = vi.hoisted(() => ({ mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }))

const m = vi.hoisted(() => ({
  roles: ['admin'] as string[],
  guardStatus: 'on_duty' as string | null,
  guardDetachment: 'det-0' as string | null,
  openRbtd: null as { id: string } | null,
  aoCountToday: 0,
  blockingTag: false,
  trainingWarnings: new Map<string, Record<string, unknown>>(),
  // The reply the fake rpc gives (a function so a test can throw / reject).
  rpcReply: (() => ({ data: null, error: null, status: 200 })) as () => unknown,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  // The friendly licence pre-check (licence_posting_precheck) is a read ahead of the filing, not a second filing call: kept apart
  // from rpcCalls so "exactly one gm_file_movement call" still holds. Default reply: report mode, licence valid.
  precheckReply: (() => ({ data: PRECHECK_VALID, error: null })) as () => unknown,
  precheckCalls: [] as Array<Record<string, unknown>>,
  // Every operation the fake client saw: `${table}.${op}`.
  ops: [] as string[],
  employeesReads: 0,
  revalidatePath: vi.fn(),
  transitionMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  findDuplicateMovement: vi.fn(),
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))

function makeSupabase() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'licence_posting_precheck') {
        m.precheckCalls.push(args)
        return m.precheckReply()
      }
      m.ops.push(`rpc.${fn}`)
      m.rpcCalls.push({ fn, args })
      return m.rpcReply()
    },
    from(table: string) {
      let op = 'select'
      let selectedCols = ''
      const q: Record<string, unknown> = {
        select: (cols?: string) => { selectedCols = cols ?? ''; return q },
        insert: () => { op = 'insert'; m.ops.push(`${table}.insert`); return q },
        update: () => { op = 'update'; m.ops.push(`${table}.update`); return q },
        eq: () => q,
        in: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => {
          m.ops.push(`${table}.select`)
          if (table === 'profiles') return { data: { status: 'active', roles: m.roles } }
          if (table === 'employees') {
            m.employeesReads++
            return { data: { status: m.guardStatus, detachment_id: m.guardDetachment } }
          }
          if (table === 'guard_movement_reports' && selectedCols === 'id') return { data: m.openRbtd }
          return { data: null }
        },
        single: async () => ({ data: { id: 'plain-mov-1' }, error: null }),
        // The control-number count: select('id', { count: 'exact', head: true }).in(...).eq(...).
        then: (resolve: (v: unknown) => unknown) => {
          m.ops.push(`${table}.${op}`)
          return resolve({ data: null, error: null, count: m.aoCountToday })
        },
      }
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeSupabase() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: m.blockingTag, error: null }) }),
}))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: m.findDuplicateMovement,
  DUP_AUTOFLAG_NOTES: 'dup notes',
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { movement: { create: 'movement.create', borrowed_return: 'movement.borrowed_return', borrowed_extend: 'movement.borrowed_extend' } },
  logAuditEvent: m.logAuditEvent,
}))
// The real module (constants, classifier, statusForMovement); only the writer is replaced.
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  transitionMovement: m.transitionMovement,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireAdminSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canViewSection: () => true,
  canEditSection: () => true,
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: vi.fn(async () => new Map()) }))
vi.mock('@/lib/training/retro-admin', () => ({
  getAssignmentTrainingWarnings: async () => m.trainingWarnings,
}))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn() }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn() }))

import { createAOLikeMovement } from '@/app/dashboard/admin/deployment/guard-movement/actions'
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

function form(over: Record<string, string> = {}) {
  const fd = new FormData()
  const base: Record<string, string> = {
    guardId: 'guard-1',
    detachmentId: 'det-1',
    movementType: 'assignment_order',
    reportDate: '2026-10-01',
    reportTime: '08:00',
    shift: 'DS',
    remarks: 'posted to the new site',
    sicId: 'sic-1',
    aoFirearmKind: 'Shotgun',
    aoFirearmMakeCal: 'Armscor 12ga',
    aoFirearmSerial: 'SN-123',
    aoFirearmLicValidity: '2027-12-31',
  }
  for (const [k, v] of Object.entries({ ...base, ...over })) fd.set(k, v)
  return fd
}

/** Asserts nothing after the (failed) filing touched the database or fanned out. */
function expectNoEffects() {
  expect(m.rpcCalls).toHaveLength(1) // one call, never a retry
  expect(m.employeesReads).toBe(1) // the pre-check read only: no re-read after a conflict
  expect(m.ops.filter((o) => o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
  expect(m.transitionMovement).not.toHaveBeenCalled()
  expect(m.logAuditEvent).not.toHaveBeenCalled()
  expect(m.revalidatePath).not.toHaveBeenCalled()
}

let consoleErrorSpy: MockInstance

beforeEach(() => {
  m.roles = ['admin']
  m.guardStatus = 'on_duty'
  m.guardDetachment = 'det-0'
  m.openRbtd = null
  m.aoCountToday = 0
  m.blockingTag = false
  m.trainingWarnings = new Map()
  m.rpcReply = () => committed()
  m.rpcCalls.length = 0
  m.precheckReply = () => ({ data: PRECHECK_VALID, error: null })
  m.precheckCalls.length = 0
  m.ops.length = 0
  m.employeesReads = 0
  m.revalidatePath.mockReset()
  m.transitionMovement.mockReset()
  m.transitionMovement.mockResolvedValue({ ok: true })
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.findDuplicateMovement.mockReset()
  m.findDuplicateMovement.mockResolvedValue(null)
  m.consoleError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
})

type Payload = { row: Record<string, unknown>; expected_status: unknown; dup_notes: unknown; assign_ao_control_no: unknown }
const payload = () => m.rpcCalls[0].args.p as Payload

describe('createAOLikeMovement: one rpc call, no direct writes', () => {
  it('files with exactly one rpc(gm_file_movement); no direct insert, no employees update, no app-side duplicate lookup', async () => {
    const res = await createAOLikeMovement(form())
    expect(res).toEqual({ ok: true, id: NEW_ID })

    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].fn).toBe('gm_file_movement')
    expect(Object.keys(m.rpcCalls[0].args)).toEqual(['p'])
    expect(m.ops).not.toContain('guard_movement_reports.insert')
    expect(m.ops).not.toContain('employees.update')
    // The duplicate check lives in the RPC now, under the row lock (a re-issued AO after a cancelled one applies normally).
    expect(m.findDuplicateMovement).not.toHaveBeenCalled()
  })

  it('sends {row, expected_status, dup_notes}: the status read before filing, the movement and ao_* columns, no RPC-owned column', async () => {
    m.guardStatus = 'on_leave_vacation'
    m.aoCountToday = 4
    await createAOLikeMovement(form())
    expect(Object.keys(payload()).sort()).toEqual(['assign_ao_control_no', 'dup_notes', 'expected_status', 'row'])
    expect(payload().assign_ao_control_no).toBe(true)
    expect(payload().expected_status).toBe('on_leave_vacation')
    expect(payload().dup_notes).toBe('dup notes')
    expect(payload().row).toMatchObject({
      guard_id: 'guard-1',
      detachment_id: 'det-1',
      movement_type: 'assignment_order',
      effective_date: '2026-10-01',
      notes: 'posted to the new site',
      ao_report_time: '08:00',
      ao_shift: 'DS',
      ao_sounded_off: false,
      ao_sounded_off_at: null,
      ao_sic_id: 'sic-1',
      ao_firearm_kind: 'Shotgun',
      ao_firearm_make_cal: 'Armscor 12ga',
      ao_firearm_serial: 'SN-123',
      ao_firearm_lic_validity: '2027-12-31',
    })
    // The number is assigned by the database (assign_ao_control_no, #1751): the action never counts and never sends one.
    expect(payload().row).not.toHaveProperty('ao_control_no')
    for (const col of RPC_OWNED) expect(payload().row, col).not.toHaveProperty(col)
    // The detachment move is derived in SQL: the row never carries an employees patch.
    expect(Object.keys(payload().row)).not.toContain('status')
  })

  it('sends expected_status null when the guard has no status', async () => {
    m.guardStatus = null
    await createAOLikeMovement(form({ movementType: 'for_interview' }))
    expect(payload().expected_status).toBeNull()
  })

  it('a sounded-off AO carries the PHT-anchored instant (06:30 PHT = 22:30 UTC the day before), not the bare wall-clock', async () => {
    await createAOLikeMovement(form({ soundedOff: '1', soundedOffAt: '2026-10-01T06:30:00' }))
    expect(payload().row).toMatchObject({ ao_sounded_off: true, ao_sounded_off_at: '2026-09-30T22:30:00.000Z' })
  })

  it('an assignment_order carries the training-eligibility snapshot; a for_interview does not', async () => {
    m.trainingWarnings = new Map([[
      'guard-1',
      {
        reason: 'overdue', curriculumId: 'cur-1', curriculumName: 'Basic', worstDueAt: '2026-09-01',
        graceEndsAt: '2026-09-15', severity: 'past_grace', mode: 'warn',
      },
    ]])
    await createAOLikeMovement(form())
    expect(payload().row.training_warning).toMatchObject({ reason: 'overdue', curriculum_id: 'cur-1', past_grace: true, mode: 'warn' })

    m.rpcCalls.length = 0
    await createAOLikeMovement(form({ movementType: 'for_interview' }))
    expect(payload().row).not.toHaveProperty('training_warning')
  })
})

describe('createAOLikeMovement: committed runs the post-commit effects', () => {
  it('an applied assignment_order advances an open approved_back_to_duty RBTD, linked to the new movement; audit; no revalidation', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    m.rpcReply = () => committed({ ao_control_no: '26-10-01-7' })
    const res = await createAOLikeMovement(form())
    expect(res).toEqual({ ok: true, id: NEW_ID })
    expect(m.transitionMovement).toHaveBeenCalledTimes(1)
    expect(m.transitionMovement.mock.calls[0][0]).toMatchObject({
      movementId: 'rbtd-1',
      fromStatus: 'approved_back_to_duty',
      toStatus: 'back_to_duty',
      resultingMovementId: NEW_ID,
      revalidate: false,
    })
    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({
      action: 'movement.create',
      resourceId: NEW_ID,
      metadata: { movement_type: 'assignment_order', control_no: '26-10-01-7', is_duplicate: false },
    })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('an assignment_order with no open RBTD advances nothing', async () => {
    await createAOLikeMovement(form())
    expect(m.transitionMovement).not.toHaveBeenCalled()
  })

  it('a for_interview never advances an RBTD', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    const res = await createAOLikeMovement(form({ movementType: 'for_interview' }))
    expect(res).toEqual({ ok: true, id: NEW_ID })
    expect(m.transitionMovement).not.toHaveBeenCalled()
  })

  it('a duplicate parked behind a canonical (duplicate_of set, applied false): ok with the id, no RBTD advance, audit says duplicate', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    m.rpcReply = () => committed({ duplicate_of: CANON_ID, applied: false })
    const res = await createAOLikeMovement(form())
    expect(res).toEqual({ ok: true, id: NEW_ID })
    expect(m.transitionMovement).not.toHaveBeenCalled()
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({ resourceId: NEW_ID, metadata: { is_duplicate: true } })
  })
})

describe('createAOLikeMovement: every other outcome is a fixed message with no effects and no retry', () => {
  const cases: Array<{ name: string; reply: () => unknown; message: string }> = [
    {
      name: 'conflict (the guard status changed)',
      reply: () => ({ data: { status: 'conflict', current_status: 'on_leave_vacation' }, error: null, status: 200 }),
      message: GUARD_STATUS_CHANGED_MESSAGE,
    },
    {
      name: 'busy (55P03 lock timeout, surfaced as a 500)',
      reply: () => ({ data: null, error: { code: '55P03', message: RAW_DB_TEXT }, status: 500 }),
      message: GUARD_RECORD_BUSY_MESSAGE,
    },
    {
      name: 'refused P0002 (guard not found / not updated)',
      reply: () => ({ data: null, error: { code: 'P0002', message: RAW_DB_TEXT }, status: 404 }),
      message: GUARD_RECORD_NOT_UPDATED_MESSAGE,
    },
    {
      name: 'refused 42501 (not an active admin)',
      reply: () => ({ data: null, error: { code: '42501', message: RAW_DB_TEXT }, status: 403 }),
      message: COMMIT_REFUSED_MESSAGE,
    },
    {
      name: 'refused 23514 (a CHECK; the raw constraint text must not leak)',
      reply: () => ({ data: null, error: { code: '23514', message: RAW_DB_TEXT }, status: 400 }),
      message: COMMIT_REFUSED_MESSAGE,
    },
    {
      name: 'unknown (transport status 0)',
      reply: () => ({ data: null, error: { message: RAW_DB_TEXT }, status: 0 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
    },
    {
      name: 'unknown (gateway 502 with no database code)',
      reply: () => ({ data: null, error: { message: '<html>502 Bad Gateway</html>' }, status: 502 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
    },
    {
      name: 'unknown (a reply that is not a committed / conflict body)',
      reply: () => ({ data: { status: 'weird' }, error: null, status: 200 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
    },
    {
      name: 'unknown (the rpc throws)',
      reply: () => { throw new Error(RAW_DB_TEXT) },
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
    },
  ]

  for (const c of cases) {
    it(c.name, async () => {
      m.openRbtd = { id: 'rbtd-1' } // an AO that WOULD advance it if it committed
      m.rpcReply = c.reply
      const res = await createAOLikeMovement(form())
      expect(res).toEqual({ ok: false, error: c.message })
      expect(JSON.stringify(res)).not.toContain('secret_constraint_name')
      expectNoEffects()
    })
  }

  it('logs one constant line with allowlisted keys only (no message text, no raw error)', async () => {
    m.rpcReply = () => ({ data: null, error: { code: '55P03', message: RAW_DB_TEXT }, status: 500 })
    await createAOLikeMovement(form())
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
    await createAOLikeMovement(form())
    const [, meta] = m.consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(meta).toEqual({ kind: 'conflict', guardId: 'guard-1' })
  })
})

describe('createAOLikeMovement: the checks before the filing still return before any rpc', () => {
  it('a non-admin is refused', async () => {
    m.roles = ['supervisor']
    expect(await createAOLikeMovement(form())).toEqual({ ok: false, error: 'Only admins can issue Assignment Orders.' })
    expect(m.rpcCalls).toEqual([])
  })

  it('an unresolved blocking tag blocks an assignment_order but not a for_interview', async () => {
    m.blockingTag = true
    const blocked = await createAOLikeMovement(form())
    expect(blocked).toMatchObject({ ok: false })
    expect(m.rpcCalls).toEqual([])
    expect(await createAOLikeMovement(form({ movementType: 'for_interview' }))).toEqual({ ok: true, id: NEW_ID })
    expect(m.rpcCalls).toHaveLength(1)
  })

  it('an assignment_order for a permanently-out guard is refused; a for_ojt for the same guard files', async () => {
    m.guardStatus = 'resigned'
    expect(await createAOLikeMovement(form())).toMatchObject({ ok: false })
    expect(m.rpcCalls).toEqual([])
    expect(await createAOLikeMovement(form({ movementType: 'for_ojt' }))).toEqual({ ok: true, id: NEW_ID })
    expect(m.rpcCalls).toHaveLength(1)
  })

  it('an invalid shift is refused', async () => {
    expect(await createAOLikeMovement(form({ shift: 'XX' }))).toEqual({ ok: false, error: 'Invalid shift.' })
    expect(m.rpcCalls).toEqual([])
  })
})

// #2408: the AO family filed with no licence warning because this action never ran the pre-check the regular path runs. In report mode
// an expired / missing licence must still file, and the admin must be told (MovementPanel.submitAOLike toasts `licenceWarning`).
describe('createAOLikeMovement: licence report-mode warning (#2408)', () => {
  const expired = (over: Record<string, unknown> = {}) => ({
    data: { mode: 'report', posting: true, state: 'expired', licence_expiry_date: '2026-09-30', can_override: true, ...over },
    error: null,
  })

  it('an expired licence in report mode files and returns licenceWarning; the pre-check asks about the posting', async () => {
    m.precheckReply = () => expired()
    expect(await createAOLikeMovement(form())).toEqual({
      ok: true,
      id: NEW_ID,
      licenceWarning: { state: 'expired', date: '2026-09-30' },
    })
    expect(m.precheckCalls).toEqual([{ p_employee_id: 'guard-1', p_patch: { status: 'on_duty', detachment_id: 'det-1' } }])
    expect(m.rpcCalls).toHaveLength(1)
  })

  it('a valid licence, or a pre-check that cannot run, files with no warning and no refusal', async () => {
    expect(await createAOLikeMovement(form())).toEqual({ ok: true, id: NEW_ID })
    m.precheckReply = () => ({ data: null, error: { code: 'XX000' } })
    expect(await createAOLikeMovement(form())).toEqual({ ok: true, id: NEW_ID })
  })

  it('a duplicate the RPC parks for review gets no licence warning (nothing was posted)', async () => {
    m.precheckReply = () => expired()
    m.rpcReply = () => committed({ duplicate_of: CANON_ID, applied: false })
    expect(await createAOLikeMovement(form())).toEqual({ ok: true, id: NEW_ID })
  })

  it('enforce mode adds no warning here: the filing RPC stays the authority and its licence refusal is returned', async () => {
    m.precheckReply = () => expired({ mode: 'enforce' })
    m.rpcReply = () => ({
      data: { status: 'conflict', reason: 'licence_blocked', licence_state: 'expired', licence_expiry_date: '2026-09-30', can_override: true },
      error: null,
      status: 200,
    })
    const res = await createAOLikeMovement(form())
    expect(res).toMatchObject({ ok: false, licenceBlocked: { state: 'expired', date: '2026-09-30', canOverride: true } })
    expect(res).not.toHaveProperty('licenceWarning')
  })

  it('a for_interview is asked about with its own status and carries no warning for a non-posting', async () => {
    m.precheckReply = () => ({ data: { mode: 'report', posting: false, state: 'expired', licence_expiry_date: null, can_override: false }, error: null })
    expect(await createAOLikeMovement(form({ movementType: 'for_interview' }))).toEqual({ ok: true, id: NEW_ID })
    expect(m.precheckCalls).toEqual([{ p_employee_id: 'guard-1', p_patch: { status: 'for_interview' } }])
  })
})
