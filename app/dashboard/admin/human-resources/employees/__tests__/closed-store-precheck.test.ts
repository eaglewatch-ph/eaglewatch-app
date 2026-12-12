import { beforeEach, describe, expect, it, vi } from 'vitest'
import { wouldPutGuardOnClosedStore } from '@/lib/movements/closed-store'

// 3b-1 B9: createEmployee / updateEmployee refuse a NEW active assignment to a closed (terminated) store with a form error, writing
// nothing. The decision is the database helper gm_closed_store_conflict (p_lock := false: not serialized with a concurrent
// termination; the closed-store anomaly reports the residue); the mocked rpc answers from the vitest twin of that predicate, so the
// "newly" rule is exercised end to end. Both actions keep requireAdmin + requireSectionEdit('human-resources') exactly.

type Call = { table: string; op: string; payload?: unknown }

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  rpc: vi.fn(),
  rpcReply: null as null | { data: unknown; error: unknown },
  snapshot: {} as Record<string, unknown>,
  requireAdmin: vi.fn(async () => undefined),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  gateReply: { ok: true } as { ok: boolean; error?: string },
  redirect: vi.fn(),
  closedStores: new Map<string, { name: string; end_date: string | null }>(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ requireAdmin: m.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: m.requireSectionEdit }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/website-leads/conversion', () => ({ markApplicationHired: vi.fn(), isApplicationHired: vi.fn(), buildImportedWorkExperienceRow: vi.fn() }))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: vi.fn(async () => new Map()) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ findEmployeesByEmails: vi.fn(async () => []) }))

function builder(table: string) {
  const call: Call = { table, op: 'select' }
  m.calls.push(call)
  const b: Record<string, unknown> = {}
  for (const f of ['eq', 'neq', 'in', 'is', 'or', 'not', 'order', 'limit']) b[f] = () => b
  b.select = () => b
  b.update = (payload: unknown) => { call.op = 'update'; call.payload = payload; return b }
  b.insert = (payload: unknown) => { call.op = 'insert'; call.payload = payload; return b }
  const row = () => (table === 'employees' ? (call.op === 'insert' ? { id: 'emp-1', detachment_id: null, status: 'active' } : m.snapshot) : null)
  b.maybeSingle = async () => ({ data: row(), error: null })
  b.single = async () => ({ data: row(), error: null })
  b.then = (resolve: (v: unknown) => unknown) =>
    resolve(call.op === 'update' && table === 'employees' ? { data: [{ id: 'emp-1' }], error: null } : { data: [], error: null })
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (t: string) => builder(t),
    rpc: (fn: string, args: Record<string, unknown>) => {
      // The licence duty block's atomic HR writers (hr_create_employee_v3 / hr_apply_employee_posting): the create is still ONE insert of the row, so it is
      // recorded as the insert this file counts; they never reach the closed-store helper's call log below.
      if (fn === 'hr_create_employee_v3') {
        m.calls.push({ table: 'employees', op: 'insert', payload: args.p_row })
        return Promise.resolve({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: null }, error: null })
      }
      if (fn === 'hr_apply_employee_posting') {
        m.calls.push({ table: 'employees', op: 'posting', payload: args.p_patch })
        return Promise.resolve({ data: { status: 'committed' }, error: null })
      }
      m.rpc(fn, args)
      if (m.rpcReply) return Promise.resolve(m.rpcReply)
      const closed = m.closedStores.get(args.p_new_det as string)
      const hit = wouldPutGuardOnClosedStore({
        curStatus: args.p_cur_status as string | null,
        curDetachmentId: args.p_cur_det as string | null,
        newStatus: args.p_new_status as string | null,
        newDetachmentId: args.p_new_det as string | null,
        newStoreTerminated: closed ? true : false,
      })
      return Promise.resolve({
        data: hit ? { detachment_id: args.p_new_det, detachment_name: closed!.name, end_date: closed!.end_date } : null,
        error: null,
      })
    },
  }),
}))

import { createEmployee, updateEmployee } from '../actions'

const MOVE_MSG = 'To move this person to another detachment, file a Guard Movement. Nothing was saved.'
const CLOSED_MSG = "Closed Store, which closed on October 3, 2026, can't take this guard. Pick an open store."
const writes = () => m.calls.filter((c) => c.table === 'employees' && (c.op === 'insert' || c.op === 'update'))

function form(fields: Record<string, string>): FormData {
  const fd = new FormData()
  fd.set('first_name', 'Juan')
  fd.set('last_name', 'Dela Cruz')
  fd.set('position', 'Security Guard')
  fd.set('force_create', 'on') // skip the duplicate lookup; not what this file tests
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  m.calls = []
  m.rpcReply = null
  m.gateReply = { ok: true }
  m.requireSectionEdit.mockImplementation(async () => m.gateReply as { ok: boolean })
  m.closedStores = new Map([['d-closed', { name: 'Closed Store', end_date: '2026-10-03' }]])
  m.snapshot = { user_id: null, linked_user_ids: [], guard_code: 'G-1', position: 'Security Guard', employment_type: 'field_employee', employee_type: 'guard', status: 'on_duty', detachment_id: 'd-open' }
})

describe('createEmployee: closed-store pre-check (B9)', () => {
  it('onto a closed store: refused with the fixed text, nothing written, helper asked unlocked with cur = (NULL, NULL)', async () => {
    const res = await createEmployee({}, form({ detachment_id: 'd-closed', status: 'on_duty' }))
    expect(res).toEqual({ error: CLOSED_MSG })
    expect(writes()).toHaveLength(0)
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('gm_closed_store_conflict', {
      p_cur_status: null, p_cur_det: null, p_new_status: 'on_duty', p_new_det: 'd-closed', p_lock: false,
    })
  })

  it('a legacy undated closure still refuses, in plain words', async () => {
    m.closedStores.set('d-old', { name: 'Old Store', end_date: null })
    const res = await createEmployee({}, form({ detachment_id: 'd-old', status: 'on_duty' }))
    expect(res).toEqual({ error: "Old Store, which is closed, can't take this guard. Pick an open store." })
    expect(writes()).toHaveLength(0)
  })

  it('onto an open store: saved as today (the insert happens, then the redirect)', async () => {
    const res = await createEmployee({}, form({ detachment_id: 'd-open', status: 'on_duty' }))
    expect(res).toBeUndefined()
    expect(writes().filter((c) => c.op === 'insert')).toHaveLength(1)
  })

  it('no store: the helper is not asked', async () => {
    await createEmployee({}, form({ status: 'on_duty' }))
    expect(m.rpc).not.toHaveBeenCalled()
    expect(writes().filter((c) => c.op === 'insert')).toHaveLength(1)
  })

  it('a permanent-out status with a closed store is allowed (a record of a past guard), helper not asked', async () => {
    const res = await createEmployee({}, form({ detachment_id: 'd-closed', status: 'resigned' }))
    expect(res).toBeUndefined()
    expect(m.rpc).not.toHaveBeenCalled()
    expect(writes().filter((c) => c.op === 'insert')).toHaveLength(1)
  })

  it('a failed check refuses with fixed text (never the database message) and writes nothing', async () => {
    m.rpcReply = { data: null, error: { message: 'secret_sql_text', code: '42883' } }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await createEmployee({}, form({ detachment_id: 'd-open', status: 'on_duty' }))
    expect(res).toEqual({ error: 'Could not check whether that store is still open. Try again.' })
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('secret_sql_text')
    expect(writes()).toHaveLength(0)
    errSpy.mockRestore()
  })

  it('keeps requireAdmin + requireSectionEdit(human-resources): a refused gate writes nothing and asks nothing', async () => {
    m.gateReply = { ok: false, error: 'read-only' }
    const res = await createEmployee({}, form({ detachment_id: 'd-open', status: 'on_duty' }))
    expect(m.requireAdmin).toHaveBeenCalledTimes(1)
    expect(m.requireSectionEdit).toHaveBeenCalledWith('human-resources')
    expect(res).toEqual({ error: 'read-only' })
    expect(m.rpc).not.toHaveBeenCalled()
    expect(writes()).toHaveLength(0)
  })
})

describe('updateEmployee: closed-store pre-check (B9)', () => {
  // Failure caught: a stale tab or hand-built post moving a guard through hr_apply_employee_posting with no movement record.
  it.each([['d-closed'], ['d-other-open']])('an edit posting a DIFFERENT detachment_id (%s) is refused, nothing written, no store check asked', async (det) => {
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: det, status: 'on_duty', contact_number: '09001234567' }))
    expect(res).toEqual({ error: MOVE_MSG })
    expect(writes()).toHaveLength(0)
    expect(m.calls.filter((c) => c.op === 'posting')).toHaveLength(0)
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('edit that keeps the SAME closed store on an already-stranded guard (fixing a phone number) is NOT refused', async () => {
    m.snapshot = { ...m.snapshot, detachment_id: 'd-closed' }
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-closed', status: 'on_duty', contact_number: '09001234567' }))
    expect(res).toBeUndefined()
    expect(writes().filter((c) => c.op === 'update')).toHaveLength(1)
  })

  it('a partial form with no status / store keys keeps the stored pair: a stranded guard is not refused', async () => {
    m.snapshot = { ...m.snapshot, detachment_id: 'd-closed' }
    const res = await updateEmployee('emp-1', {}, form({ contact_number: '09001234567' }))
    expect(res).toBeUndefined()
    expect(writes().filter((c) => c.op === 'update')).toHaveLength(1)
  })

  it('a legacy permanent-out row set to an active status on its closed store is refused', async () => {
    m.snapshot = { ...m.snapshot, status: 'resigned', detachment_id: 'd-closed' }
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-closed', status: 'on_duty' }))
    expect(res).toEqual({ error: CLOSED_MSG })
    expect(writes()).toHaveLength(0)
  })

  it('an edit re-posting the SAME open store saves, and the helper is asked with the stored pair', async () => {
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-open', status: 'on_duty' }))
    expect(res).toBeUndefined()
    expect(writes().filter((c) => c.op === 'update')).toHaveLength(1)
    expect(m.rpc).toHaveBeenCalledWith('gm_closed_store_conflict', {
      p_cur_status: 'on_duty', p_cur_det: 'd-open', p_new_status: 'on_duty', p_new_det: 'd-open', p_lock: false,
    })
  })

  it('a permanent-out status on the stored store is allowed, helper not asked', async () => {
    m.snapshot = { ...m.snapshot, detachment_id: 'd-closed' }
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-closed', status: 'resigned' }))
    expect(res).toBeUndefined()
    expect(m.rpc).not.toHaveBeenCalled()
    expect(writes().filter((c) => c.op === 'update')).toHaveLength(1)
  })

  it('a failed check refuses with fixed text and writes nothing', async () => {
    m.rpcReply = { data: null, error: { message: 'secret_sql_text' } }
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-open', status: 'on_duty' }))
    expect(res).toEqual({ error: 'Could not check whether that store is still open. Try again.' })
    expect(writes()).toHaveLength(0)
    errSpy.mockRestore()
  })

  it('keeps requireAdmin + requireSectionEdit(human-resources): a refused gate writes nothing and asks nothing', async () => {
    m.gateReply = { ok: false, error: 'read-only' }
    const res = await updateEmployee('emp-1', {}, form({ detachment_id: 'd-closed', status: 'on_duty' }))
    expect(m.requireAdmin).toHaveBeenCalledTimes(1)
    expect(m.requireSectionEdit).toHaveBeenCalledWith('human-resources')
    expect(res).toEqual({ error: 'read-only' })
    expect(m.rpc).not.toHaveBeenCalled()
    expect(writes()).toHaveLength(0)
  })
})
