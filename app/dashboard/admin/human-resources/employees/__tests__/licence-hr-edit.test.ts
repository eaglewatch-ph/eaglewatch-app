import { beforeEach, describe, expect, it, vi } from 'vitest'

// The expired-licence duty block in the HR edit form (plan 2026-11-17-licence-duty-block, Task 5, D9): status / store go through
// hr_apply_employee_posting LAST, only when they changed; every other column keeps the plain update. Each case names its failure.
type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, ...unknown[]]> }

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  snapshot: {} as Record<string, unknown>,
  updateResult: { data: [{ id: 'emp-1' }], error: null } as { data: unknown; error: unknown },
  supervisorTitles: [] as Array<{ position: string }>,
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
  rpc: vi.fn(async (..._a: unknown[]) => ({ data: { status: 'committed' }, error: null }) as { data: unknown; error: unknown }),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'user-1', email: 'hr@example.test', role: 'admin' }, ip: '203.0.113.9', userAgent: 'test-agent' })),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: async () => '2026-11-10' }))
vi.mock('@/lib/website-leads/conversion', () => ({
  markApplicationHired: vi.fn(), isApplicationHired: vi.fn(), buildImportedWorkExperienceRow: vi.fn(),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: vi.fn(async () => new Map()) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ findEmployeesByEmails: vi.fn(async () => []) }))

function builder(table: string) {
  const call: Call = { table, op: 'select', filters: [] }
  m.calls.push(call)
  const b: Record<string, unknown> = {}
  const chain = (name: string) => (...args: unknown[]) => { call.filters.push([name, ...args]); return b }
  for (const f of ['eq', 'neq', 'in', 'is', 'or', 'not', 'order', 'limit']) b[f] = chain(f)
  b.select = (...args: unknown[]) => { call.filters.push(['select', ...args]); return b }
  b.update = (payload: unknown) => { call.op = 'update'; call.payload = payload; return b }
  b.insert = (payload: unknown) => { call.op = 'insert'; call.payload = payload; return b }
  const row = () => (table === 'employees' ? m.snapshot : null)
  b.maybeSingle = async () => ({ data: row(), error: null })
  b.single = async () => ({ data: row(), error: null })
  b.then = (resolve: (v: unknown) => unknown) => {
    if (call.op === 'update' && table === 'employees') return resolve(m.updateResult)
    if (table === 'detachment_supervisors') return resolve({ data: m.supervisorTitles, error: null })
    if (table === 'profiles') return resolve({ data: [{ id: 'user-1', full_name: 'Juan Dela Cruz', email: null }], error: null })
    return resolve({ data: [], error: null })
  }
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) }, from: (t: string) => builder(t), rpc: (...a: unknown[]) => m.rpc(...a) }),
}))

import { logAuditEvent, resolveAuditContext } from '@/lib/audit-log'
import { createEmployee, updateEmployee } from '../actions'

function form(fields: Record<string, string>): FormData {
  const fd = new FormData()
  fd.set('first_name', 'Juan')
  fd.set('last_name', 'Dela Cruz')
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}

function employeeUpdate(): Call | undefined {
  return m.calls.find((c) => c.table === 'employees' && c.op === 'update')
}

beforeEach(() => {
  vi.clearAllMocks()
  m.calls = []
  m.snapshot = {
    user_id: null, linked_user_ids: [], guard_code: 'G-1',
    position: 'Security Guard', employment_type: 'field_employee', employee_type: 'sa',
  }
  m.updateResult = { data: [{ id: 'emp-1' }], error: null }
  m.supervisorTitles = []
})


const SNAP = { user_id: null, linked_user_ids: [], guard_code: 'G-1', position: 'Security Guard', employment_type: 'field_employee', employee_type: 'guard', status: 'reserve', detachment_id: 'store-a' }

beforeEach(() => {
  vi.clearAllMocks()
  m.calls = []
  m.snapshot = { ...SNAP }
  m.updateResult = { data: [{ id: 'emp-1' }], error: null }
  m.supervisorTitles = []
  m.rpc.mockImplementation(async (fn: unknown) => (fn === 'hr_apply_employee_posting' ? { data: { status: 'committed' }, error: null } : { data: null, error: null }))
})

const posting = () => m.rpc.mock.calls.filter((c) => c[0] === 'hr_apply_employee_posting')

describe('updateEmployee: status / store through hr_apply_employee_posting', () => {
  it('a phone-number edit calls neither posting RPC and writes no status or store [the RPC (and its lock) on every save]', async () => {
    await updateEmployee('emp-1', {}, form({ contact_number: '09001234567', status: 'reserve', detachment_id: 'store-a' }))
    expect(posting()).toHaveLength(0)
    const upd = employeeUpdate()!
    expect(upd.payload).toHaveProperty('contact_number', '09001234567')
    expect(upd.payload).not.toHaveProperty('status')
    expect(upd.payload).not.toHaveProperty('detachment_id')
  })

  it('a status-only change sends ONLY status, with BOTH stored values as the expected state, and never writes the column itself [a concurrent transfer overwritten; the store restored from a stale form]', async () => {
    await updateEmployee('emp-1', {}, form({ status: 'on_duty' }))
    expect(posting()).toHaveLength(1)
    expect(posting()[0][1]).toEqual({
      p_employee_id: 'emp-1',
      p_patch: { status: 'on_duty' },
      p_expected: { status: 'reserve', detachment_id: 'store-a' },
      p_override_reason: null,
    })
    expect(employeeUpdate()?.payload ?? {}).not.toHaveProperty('status')
  })

  it('the editor\'s reason is forwarded trimmed [reason dropped]', async () => {
    // The licence check runs first when a reason is given; a check that cannot run stops the save, so it answers here.
    m.rpc.mockImplementation(async (fn: unknown) => (fn === 'licence_posting_precheck' ? { data: { mode: 'enforce', posting: true, state: 'valid', licence_expiry_date: null, can_override: true }, error: null } : fn === 'hr_apply_employee_posting' ? { data: { status: 'committed' }, error: null } : { data: null, error: null }))
    await updateEmployee('emp-1', {}, form({ status: 'on_duty', licenceOverrideReason: '  renewal filed  ' }))
    expect((posting()[0][1] as { p_override_reason: string }).p_override_reason).toBe('renewal filed')
  })

  it('a licence_blocked reply returns the fixed sentence, says the other changes were saved, and carries the box flag; the page is still repainted [a refusal that hides saved edits]', async () => {
    m.rpc.mockImplementation(async (fn: unknown) => (fn === 'hr_apply_employee_posting' ? { data: { status: 'licence_blocked', state: 'expired', licence_expiry_date: '2026-03-05', can_override: true }, error: null } : { data: null, error: null }))
    const res = await updateEmployee('emp-1', {}, form({ status: 'on_duty', contact_number: '09001234567' }))
    expect(res).toMatchObject({ licenceBlocked: { unprovable: false, state: 'expired', date: '2026-03-05', canOverride: true } })
    expect((res as { error: string }).error).toContain('Licence expired on 5 Mar 2026')
    expect((res as { error: string }).error).toContain('other changes were saved')
    expect(employeeUpdate()!.payload).toHaveProperty('contact_number')
    expect(m.revalidatePath).toHaveBeenCalled()
    expect(m.redirect).not.toHaveBeenCalled()
  })

  it('a conflict reply (a concurrent transfer) is a fixed reload sentence, not a success [last write wins]', async () => {
    m.rpc.mockImplementation(async (fn: unknown) => (fn === 'hr_apply_employee_posting' ? { data: { status: 'conflict', reason: 'employee_changed' }, error: null } : { data: null, error: null }))
    const res = await updateEmployee('emp-1', {}, form({ status: 'on_duty' }))
    expect((res as { error: string }).error).toContain('changed while you were editing')
    expect(m.redirect).not.toHaveBeenCalled()
  })
})

// The licence_override audit event must mean "a reason overrode a real block". Failure caught: it was written whenever a reason string
// came with a committed save, so an editor typing a reason on a clean save logged an override that never happened.
describe('the licence_override audit event is written only when the check blocked', () => {
  const precheck = (blockedEnforced: boolean) => ({
    data: { mode: blockedEnforced ? 'enforce' : 'report', posting: true, state: blockedEnforced ? 'expired' : 'valid', licence_expiry_date: '2026-03-05', can_override: true },
    error: null,
  })
  const arrange = (check: { data: unknown; error: unknown }) =>
    m.rpc.mockImplementation(async (fn: unknown) => {
      if (fn === 'licence_posting_precheck') return check
      if (fn === 'hr_apply_employee_posting' || fn === 'hr_create_employee_v3') return { data: { status: 'committed', id: 'emp-9' }, error: null }
      return { data: null, error: null }
    })
  const createForm = (reason: string) => {
    const fd = form({ position: 'Security Guard', force_create: 'on', licenceOverrideReason: reason })
    return fd
  }

  it('[an update with a reason on a person whose licence is valid logging an override] writes no audit event', async () => {
    arrange(precheck(false))
    await updateEmployee('emp-1', {}, form({ status: 'on_duty', licenceOverrideReason: 'renewal filed' }))
    expect(posting()).toHaveLength(1)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('[an update that really overrode a block going unlogged] writes the audit event', async () => {
    arrange(precheck(true))
    await updateEmployee('emp-1', {}, form({ status: 'on_duty', licenceOverrideReason: 'renewal filed' }))
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'emp-1', metadata: { path: 'hr_apply_employee_posting' } }))
  })

  it('[a create with a reason on a clean row logging an override] writes no audit event', async () => {
    arrange(precheck(false))
    await createEmployee({}, createForm('renewal filed'))
    expect(m.rpc.mock.calls.some((c) => c[0] === 'hr_create_employee_v3')).toBe(true)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Failure caught (R1-B3): the override event was logged by the app AFTER the reply, so an RPC whose reply was lost left a committed override with no event, and a replay skipped it.
  // The database now writes it in the create's transaction; the action only hands over the request's ip / user agent and logs nothing itself.
  it('[a create that really overrode a block logging from the app, outside its transaction] leaves the event to the database', async () => {
    arrange(precheck(true))
    await createEmployee({}, createForm('renewal filed'))
    const call = m.rpc.mock.calls.find((c) => c[0] === 'hr_create_employee_v3')!
    expect(call[1]).toMatchObject({ p_override_reason: 'renewal filed', p_ip: '203.0.113.9', p_user_agent: 'test-agent' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Failure caught: a double send whose second reply is the replayed first create logged the same override twice (two audit events for one create).
  it('[a replayed create reply logging the override a second time] writes no audit event', async () => {
    m.rpc.mockImplementation(async (fn: unknown) => {
      if (fn === 'licence_posting_precheck') return precheck(true)
      if (fn === 'hr_create_employee_v3') return { data: { status: 'committed', id: 'emp-9', replayed: true }, error: null }
      return { data: null, error: null }
    })
    await createEmployee({}, createForm('renewal filed'))
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

// Failure caught: friendlyEmployeeError returned the raw database message, so a failed save showed table / constraint / column text.
describe('friendlyEmployeeError: a failed save never shows raw database text', () => {
  const RAW = 'new row for relation "employees" violates check constraint "employees_status_check"'
  it('[a check-constraint failure on a plain save leaking the constraint text] returns fixed copy', async () => {
    m.updateResult = { data: null, error: { code: '23514', message: RAW } }
    const res = await updateEmployee('emp-1', {}, form({ contact_number: '09001234567' }))
    expect((res as { error: string }).error).not.toContain('employees_status_check')
    expect((res as { error: string }).error).toBe('Could not save the employee. Please try again.')
  })

  it('[the posting leg leaking the raw text] returns fixed copy, keeping the "other changes were saved" tail', async () => {
    m.rpc.mockImplementation(async (fn: unknown) => (fn === 'hr_apply_employee_posting' ? { data: null, error: { code: '42501', message: RAW } } : { data: null, error: null }))
    const res = await updateEmployee('emp-1', {}, form({ status: 'on_duty' }))
    expect((res as { error: string }).error).toBe('Could not save the employee. Please try again. Your other changes were saved.')
  })

  it('[the known guard-code duplicate mapping lost] still names the code', async () => {
    m.updateResult = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "employees_guard_code_unique"' } }
    const res = await updateEmployee('emp-1', {}, form({ guard_code: 'G-7', contact_number: '09001234567' }))
    expect((res as { error: string }).error).toBe('Guard code "G-7" is already in use by another employee.')
  })

  it('[an authored P0001 sentence replaced by generic copy] still passes through', async () => {
    m.updateResult = { data: null, error: { code: 'P0001', message: 'That store is closed.' } }
    const res = await updateEmployee('emp-1', {}, form({ contact_number: '09001234567' }))
    expect((res as { error: string }).error).toBe('That store is closed.')
  })
})

// Failure caught: with the licence check unable to run, a reason still went to the RPC and a real override could commit with no audit event.
describe('a licence check that could not run, with a reason given, writes nothing', () => {
  const failing = async (fn: unknown) => (fn === 'licence_posting_precheck' ? { data: null, error: { code: '57014' } } : fn === 'hr_apply_employee_posting' || fn === 'hr_create_employee_v3' ? { data: { status: 'committed', id: 'emp-9' }, error: null } : { data: null, error: null })

  it('[an update posting leg sent unchecked] is not sent, and says the other changes were saved', async () => {
    m.rpc.mockImplementation(failing)
    const res = await updateEmployee('emp-1', {}, form({ status: 'on_duty', contact_number: '09001234567', licenceOverrideReason: 'renewal filed' }))
    expect(posting()).toHaveLength(0)
    expect((res as { error: string }).error).toContain('Your other changes were saved')
    expect(employeeUpdate()!.payload).toHaveProperty('contact_number')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Failure caught (R1-B3): the audit context unreadable (a failed session read resolves to 'anonymous') and an override committed anyway, with its event recorded under no one.
  it('[a create with a reason and an unreadable session] is refused before hr_create_employee_v3', async () => {
    vi.mocked(resolveAuditContext).mockResolvedValueOnce({ actor: { role: 'anonymous' }, ip: null, userAgent: null })
    const res = await createEmployee({}, form({ position: 'Security Guard', force_create: 'on', licenceOverrideReason: 'renewal filed' }))
    expect(m.rpc.mock.calls.some((c) => c[0] === 'hr_create_employee_v3')).toBe(false)
    expect((res as { error: string }).error).toContain('Nothing was saved')
  })
})
