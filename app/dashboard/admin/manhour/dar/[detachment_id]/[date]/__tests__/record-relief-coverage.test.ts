import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// recordReliefCoverage (PR 4b, T7): the relief movement and its dar_relief_coverage row are filed by ONE rpc
// (gm_file_relief_coverage) through the real submitMovement + file-movement. Pinned here:
//   - success: one rpc, plain movement payload in p_movement, the coverage columns in p_coverage, NO direct dar_relief_coverage /
//     guard_movement_reports / employees write (no compensation delete / status revert), notification + audit once
//   - any non-committed reply: the fixed mapped message, no notification, no audit, nothing else written, the database text absent
//   - already_recorded: { ok: true, alreadyRecorded: true } with no notification and no audit; a committed re-link (M2) is a new filing, so they fire
//   - a retry after a refused attempt reaches the rpc with the identical payload

const m = vi.hoisted(() => ({
  rpcReply: (() => ({ data: null, error: null, status: 200 })) as () => unknown,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  ops: [] as string[],
  darEntry: { id: 'dar-1', detachment_id: 'det-dest', work_date: '2026-10-01', post_id: 'post-1', shift: 'day' } as unknown,
  guardHome: 'det-home' as string | null,
  openLoanHome: null as string | null,   // the home store of the guard's open on_duty_borrowed loan, when it has one (then employees.detachment_id is the store being covered)
  loanReadError: false,   // the open-loan read answers a Supabase error
  notifyAdmins: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))

function makeSupabase() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: null }) }) },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      // The licence duty-block pre-check (licence_posting_precheck) is a separate, read-only call: answered "valid, report mode" and kept
      // out of the call log, so every "exactly one rpc" assertion below still describes the FILING call.
      if (fn === 'licence_posting_precheck') {
        return { data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 }
      }
      m.ops.push(`rpc.${fn}`)
      m.rpcCalls.push({ fn, args })
      return m.rpcReply()
    },
    from(table: string) {
      let op = 'select'
      const q: Record<string, unknown> = {
        select: () => q,
        insert: () => { op = 'insert'; m.ops.push(`${table}.insert`); return q },
        update: () => { op = 'update'; m.ops.push(`${table}.update`); return q },
        delete: () => { op = 'delete'; m.ops.push(`${table}.delete`); return q },
        eq: () => q,
        is: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => {
          if (table === 'employees') return { data: { status: 'on_duty', detachment_id: m.guardHome }, error: null }
          if (table === 'guard_movement_reports' && m.loanReadError) return { data: null, error: { message: 'boom: secret detail' } }
          if (table === 'guard_movement_reports' && m.openLoanHome) return { data: { detachment_id: m.openLoanHome }, error: null }
          return { data: null, error: null }
        },
        single: async () => {
          if (table === 'dar_entries') return { data: m.darEntry, error: null }
          if (table === 'employees') return { data: { status: 'on_duty', detachment_id: m.guardHome }, error: null }
          return { data: null, error: null }
        },
        then: (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null }),
      }
      return q
    },
  }
}

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeSupabase() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }),
  hasAdminClient: () => true,
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: m.logAuditEvent,
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: (_t, p) => String(p) }) }),
}))
vi.mock('@/lib/notifications/facts-lookup', () => ({
  lookupEmployeeName: vi.fn().mockResolvedValue('Guard'),
  lookupDetachmentName: vi.fn().mockResolvedValue('Det'),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: () => ({}) }))
vi.mock('@/lib/notifications/coverage-snapshot', () => ({ coverageSnapshot: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/dar/submit-core', () => ({
  performDarSubmit: vi.fn().mockResolvedValue({ ok: true }),
  buildRows: () => [],
  resolveEmployeeId: vi.fn().mockResolvedValue('emp-1'),
}))
vi.mock('@/lib/dar/schedule-plan', () => ({
  loadSchedulePlan: vi.fn().mockResolvedValue(null),
  isFromSchedule: () => false,
}))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: vi.fn().mockResolvedValue(null),
  DUP_AUTOFLAG_NOTES: 'dup notes',
}))
vi.mock('@/lib/movements/notifications', () => ({
  fireMovementNotification: vi.fn(),
  fireFilerMovementNotification: vi.fn(),
  movementNotificationEventForEdge: () => null,
}))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))

import { recordReliefCoverage } from '../actions'
import { GUARD_RECORD_NOT_UPDATED_MESSAGE, COMMIT_REFUSED_MESSAGE } from '@/lib/movements/status-transitions'
import { FILE_OUTCOME_UNKNOWN_MESSAGE, RELIEF_OTHER_LOAN_MESSAGE } from '@/lib/movements/file-movement'

const MOVEMENT_ID = '11111111-1111-4111-8111-111111111111'
const COVERAGE_ID = '33333333-3333-4333-8333-333333333333'
const RAW_DB_TEXT = 'insert or update on table "dar_relief_coverage" violates foreign key constraint "secret_constraint_name"'
const CLOSED_STORE_MESSAGE =
  "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement."

const input = {
  darEntryId: 'dar-1',
  reliefGuardId: 'guard-1',
  sourcePostId: 'post-9',
  reliefDispatchedAt: '2026-10-01T06:00:00+08:00',
  reliefExpectedAt: '2026-10-01T07:30:00+08:00',
  reliefArrivedAt: '2026-10-01T08:00:00+08:00',
  reliefDepartedAt: null,
  notes: 'covering the gate',
}

const committed = (over: Record<string, unknown> = {}) => ({
  data: { status: 'committed', id: MOVEMENT_ID, duplicate_of: null, applied: true, coverage_id: COVERAGE_ID, relinked: false, ...over },
  error: null,
  status: 200,
})

/** Nothing was written outside the one rpc, and nothing fanned out. */
function expectNothingElse() {
  expect(m.ops.filter((o) => !o.startsWith('rpc.'))).toEqual([])
  expect(m.notifyAdmins).not.toHaveBeenCalled()
  expect(m.logAuditEvent).not.toHaveBeenCalled()
}

let consoleErrorSpy: MockInstance

beforeEach(() => {
  m.rpcReply = () => committed()
  m.guardHome = 'det-home'
  m.openLoanHome = null
  m.loanReadError = false
  m.rpcCalls.length = 0
  m.ops.length = 0
  m.darEntry = { id: 'dar-1', detachment_id: 'det-dest', work_date: '2026-10-01', post_id: 'post-1', shift: 'day' }
  m.notifyAdmins.mockReset()
  m.notifyAdmins.mockResolvedValue(undefined)
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.revalidatePath.mockReset()
  m.consoleError.mockReset()
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(m.consoleError)
})

afterEach(() => {
  consoleErrorSpy.mockRestore()
})

describe('recordReliefCoverage: one all-or-nothing rpc', () => {
  it('success: exactly one rpc(gm_file_relief_coverage), the plain movement payload, the coverage columns, notification + audit once', async () => {
    const r = await recordReliefCoverage(input)
    expect(r).toEqual({ ok: true })

    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].fn).toBe('gm_file_relief_coverage')
    const { p_movement, p_coverage } = m.rpcCalls[0].args as { p_movement: { row: Record<string, unknown>; expected_status: unknown }; p_coverage: unknown }
    expect(p_movement.expected_status).toBe('on_duty')
    expect(p_movement.row).toMatchObject({
      guard_id: 'guard-1',
      detachment_id: 'det-home',
      borrowed_to_detachment_id: 'det-dest',
      movement_type: 'on_duty_borrowed',
      effective_date: '2026-10-01',
      notes: 'covering the gate',
    })
    expect(p_coverage).toEqual({
      dar_entry_id: 'dar-1',
      relief_guard_id: 'guard-1',
      source_detachment_id: 'det-home',
      source_post_id: 'post-9',
      relief_dispatched_at: '2026-10-01T06:00:00+08:00',
      relief_expected_at: '2026-10-01T07:30:00+08:00',
      relief_arrived_at: '2026-10-01T08:00:00+08:00',
      relief_departed_at: null,
      notes: 'covering the gate',
    })

    // No second write anywhere: no coverage insert, no compensation delete, no status revert.
    expect(m.ops).not.toContain('dar_relief_coverage.insert')
    expect(m.ops.filter((o) => o.endsWith('.delete') || o.endsWith('.insert') || o.endsWith('.update'))).toEqual([])
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent).toHaveBeenCalledTimes(2) // the movement's own audit event + the relief_record event
    expect(m.logAuditEvent.mock.calls.map((c) => c[0].resourceType).sort()).toEqual(['dar_relief_coverage', 'guard_movement_report'])
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('the relief_record audit event names the movement id', async () => {
    await recordReliefCoverage(input)
    const ev = m.logAuditEvent.mock.calls.map((c) => c[0]).find((a) => a.resourceType === 'dar_relief_coverage')
    expect(ev).toMatchObject({ resourceId: 'dar-1', metadata: { source_detachment: 'det-home', movement_id: MOVEMENT_ID } })
  })

  it('M2 re-link (committed, relinked true) is a new filing: notification and audit fire', async () => {
    m.rpcReply = () => committed({ relinked: true })
    expect(await recordReliefCoverage(input)).toEqual({ ok: true })
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent.mock.calls.map((c) => c[0].resourceType)).toContain('dar_relief_coverage')
  })

  it('already_recorded: { ok: true } with no notification and no audit event', async () => {
    m.rpcReply = () => ({ data: { status: 'already_recorded', id: MOVEMENT_ID, coverage_id: COVERAGE_ID }, error: null, status: 200 })
    expect(await recordReliefCoverage(input)).toEqual({ ok: true, alreadyRecorded: true })
    expect(m.rpcCalls).toHaveLength(1)
    expectNothingElse()
  })
})

describe('recordReliefCoverage: the source store is the guard\'s current store (R1-F1)', () => {
  // Catches: a relief filing that trusts a client-sent source (the database refuses any source but the guard's home), or one that goes on with a guard that has no store and fails inside the rpc.
  it('a guard with no store is refused with an actionable message before anything is filed', async () => {
    m.guardHome = null
    const res = await recordReliefCoverage(input)
    expect(res).toEqual({ error: expect.stringContaining('no store on record') })
    expect(m.rpcCalls).toHaveLength(0)
    expectNothingElse()
  })
})

describe('recordReliefCoverage: a guard already on loan sends its HOME store (R2-B1, R2-F1)', () => {
  // Catches: a retry of a relief the server already filed (the guard's current store is now the covered store, so the source no longer matches the loan the rpc finds) answering other_open_loan instead of already_recorded.
  it('retry after the first loan: the source is the loan\'s home, not the covered store the guard now stands in, and already_recorded comes back', async () => {
    m.guardHome = 'det-dest';
    m.openLoanHome = 'det-home';
    m.rpcReply = (): unknown => ({ data: { status: 'already_recorded', id: MOVEMENT_ID, coverage_id: COVERAGE_ID }, error: null, status: 200 });
    expect(await recordReliefCoverage(input)).toEqual({ ok: true, alreadyRecorded: true });
    const { p_movement, p_coverage } = m.rpcCalls[0].args as { p_movement: { row: Record<string, unknown> }; p_coverage: Record<string, unknown> };
    expect(p_movement.row.detachment_id).toBe('det-home');
    expect(p_coverage.source_detachment_id).toBe('det-home');
    expectNothingElse();
  });

  // Catches: a second DAR entry for the same store and date being filed from the covered store (O23 compares the loan's home), so its coverage row is refused as another open loan.
  it('a second entry at the same store and date files from the home store, so its coverage row is recorded', async () => {
    m.guardHome = 'det-dest';
    m.openLoanHome = 'det-home';
    expect(await recordReliefCoverage({ ...input, darEntryId: 'dar-1', reliefArrivedAt: '2026-10-01T20:00:00+08:00' })).toEqual({ ok: true });
    const { p_movement, p_coverage } = m.rpcCalls[0].args as { p_movement: { row: Record<string, unknown> }; p_coverage: Record<string, unknown> };
    expect(p_movement.row).toMatchObject({ detachment_id: 'det-home', borrowed_to_detachment_id: 'det-dest' });
    expect(p_coverage).toMatchObject({ source_detachment_id: 'det-home', relief_arrived_at: '2026-10-01T20:00:00+08:00' });
    expect(m.notifyAdmins).toHaveBeenCalledTimes(1);
  });
});

describe('recordReliefCoverage: a failed home lookup is a retryable refusal (R3-B1)', () => {
  // Catches: a failed open-loan read being taken as "no loan", so a guard on loan A->B is filed from the covered store B and the retry answers other_open_loan.
  it('the loan read failing refuses with the retry text, files nothing and never echoes the database text', async () => {
    m.guardHome = 'det-dest';
    m.openLoanHome = 'det-home';
    m.loanReadError = true;
    const res = await recordReliefCoverage(input);
    expect(res).toEqual({ error: expect.stringContaining('try again') });
    expect(JSON.stringify(res)).not.toContain('secret');
    expect(m.rpcCalls).toHaveLength(0);
    expectNothingElse();
  });
});

describe('recordReliefCoverage: a refusal is a fixed message and nothing else happens', () => {
  const cases: Array<{ name: string; reply: () => unknown; message: string }> = [
    {
      name: 'other_open_loan (O23)',
      reply: () => ({ data: { status: 'other_open_loan' }, error: null, status: 200 }),
      message: RELIEF_OTHER_LOAN_MESSAGE,
    },
    {
      name: 'the destination store is closed',
      reply: () => ({
        data: { status: 'conflict', reason: 'store_closed', detachment_id: 'det-dest', detachment_name: 'Alpha Mall', end_date: '2026-10-31' },
        error: null,
        status: 200,
      }),
      message: CLOSED_STORE_MESSAGE,
    },
    {
      name: 'coverage refused (42501)',
      reply: () => ({ data: null, error: { code: '42501', message: RAW_DB_TEXT }, status: 403 }),
      message: COMMIT_REFUSED_MESSAGE,
    },
    {
      name: 'P0002 (guard not found / not updated)',
      reply: () => ({ data: null, error: { code: 'P0002', message: RAW_DB_TEXT }, status: 404 }),
      message: GUARD_RECORD_NOT_UPDATED_MESSAGE,
    },
    {
      name: 'lost response (status 0)',
      reply: () => ({ data: null, error: null, status: 0 }),
      message: FILE_OUTCOME_UNKNOWN_MESSAGE,
    },
  ]

  for (const c of cases) {
    it(`${c.name}`, async () => {
      m.rpcReply = c.reply
      const r = await recordReliefCoverage(input)
      expect(r).toEqual({ error: c.message })
      expect(JSON.stringify(r)).not.toContain('secret_constraint_name')
      expect(m.rpcCalls).toHaveLength(1)
      expectNothingElse()
      for (const call of m.consoleError.mock.calls) expect(JSON.stringify(call)).not.toContain('secret_constraint_name')
    })
  }

  it('retry after a refused attempt reaches the rpc with the identical payload', async () => {
    m.rpcReply = () => ({ data: null, error: { code: '42501', message: RAW_DB_TEXT }, status: 403 })
    await recordReliefCoverage(input)
    m.rpcReply = () => committed()
    expect(await recordReliefCoverage(input)).toEqual({ ok: true })
    expect(m.rpcCalls).toHaveLength(2)
    expect(m.rpcCalls[1].args).toEqual(m.rpcCalls[0].args)
  })

  it('a thrown failure returns the fixed text, never the exception text', async () => {
    m.darEntry = null
    m.rpcReply = () => { throw new Error('secret_constraint_name') }
    const r = await recordReliefCoverage(input)
    expect(r).toEqual({ error: 'DAR entry not found' })

    m.darEntry = { id: 'dar-1', detachment_id: 'det-dest', work_date: '2026-10-01', post_id: 'post-1', shift: 'day' }
    m.rpcReply = () => committed()
    m.notifyAdmins.mockRejectedValueOnce(new Error('secret_constraint_name'))
    const r2 = await recordReliefCoverage(input)
    expect(r2).toEqual({ error: 'Relief record failed' })
  })
})
