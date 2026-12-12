import { beforeEach, describe, expect, it, vi } from 'vitest'

// saveSlot used to ignore the employee read, the slot write and the history insert errors (and wrote slot and
// history in separate transactions). It is now one `set_guard_slot` call; a database refusal rejects.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  rpc: vi.fn(),
  empResult: { data: { full_name: 'Juan Cruz', employee_type: 'guard', status: 'active' }, error: null } as { data: unknown; error: unknown },
  phone: '0917' as string | null,
  piiRead: vi.fn(),
  // what the SA's eligibility-narrowed phone statement returns (employee id -> row); empty = the guard is no longer eligible when it runs
  eligiblePhones: new Map<string, { contact_number: string | null }>(),
  narrowCalls: [] as unknown[][],
  gate: vi.fn(),
  allowed: true,
  isAdmin: true,
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: m.isAdmin, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  assertSectionView: async () => undefined,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async (...a: unknown[]) => { m.gate(...a); return m.allowed ? { allowed: true } : { allowed: false, retryAfter: 60 } },
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `limited:${name}`, retryAfter: 60 }),
}))
vi.mock('@/lib/dtr-scope', () => ({ getManpowerEditableDetachmentIds: async () => (m.isAdmin ? null : ['det-1']) }))
vi.mock('@/lib/employees/pii-lookup', () => ({
  // The non-admin read passes the eligibility predicate (4th argument) so the number and the eligibility come from ONE statement.
  // The fake records what that predicate filters on; an empty `eligiblePhones` = no row = the guard is no longer eligible.
  loadOneEmployeePii: async (id: string, _cols: unknown, _gate: unknown, narrow?: (q: unknown) => unknown) => {
    m.piiRead(id, _cols, _gate)
    if (!narrow) return { contact_number: m.phone }
    const q: unknown = new Proxy({}, { get: (_t, k) => (...a: unknown[]) => { m.narrowCalls.push([k, ...a]); return q } })
    narrow(q)
    return m.eligiblePhones.get(id) ?? null
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (...a: unknown[]) => m.rpc(...a),
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => m.empResult }) }) }),
  }),
}))

import { saveSlot } from '../slot-actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.empResult = { data: { full_name: 'Juan Cruz', employee_type: 'guard', status: 'active' }, error: null }
  m.phone = '0917'
  m.eligiblePhones = new Map([['e1', { contact_number: '0917' }]])
  m.narrowCalls = []
  m.allowed = true
  m.isAdmin = true
  m.rpc.mockResolvedValue({ data: 'saved', error: null })
})

describe('saveSlot', () => {
  it('writes through ONE set_guard_slot call (typed values trimmed) and revalidates', async () => {
    await expect(saveSlot('det-1', 2, '  Pedro ', ' 0918 ', null)).resolves.toEqual({
      status: 'saved', persisted: { name: 'Pedro', phone: '0918', employeeId: null },
    })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', {
      p_detachment_id: 'det-1', p_slot: 2, p_name: 'Pedro', p_phone: '0918', p_employee_id: null,
    })
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('a picked employee supplies the canonical name and phone', async () => {
    await saveSlot('det-1', 2, 'typed', 'typed', 'e1')
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', {
      p_detachment_id: 'det-1', p_slot: 2, p_name: 'Juan Cruz', p_phone: '0917', p_employee_id: 'e1',
    })
  })

  it('reports the PERSISTED identity: a picked employee\'s padded name / phone come back trimmed, a blank one as null', async () => {
    m.empResult = { data: { full_name: '  Juan Cruz ', employee_type: 'guard', status: 'active' }, error: null }
    m.phone = ' 0917 '
    await expect(saveSlot('det-1', 2, 'typed', 'typed', 'e1')).resolves.toEqual({
      status: 'saved', persisted: { name: 'Juan Cruz', phone: '0917', employeeId: 'e1' },
    })
    // What was sent is what is reported (the database's own btrim is then a no-op).
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', expect.objectContaining({ p_name: 'Juan Cruz', p_phone: '0917' }))
    m.phone = '   '
    await expect(saveSlot('det-1', 2, 'typed', 'typed', 'e1')).resolves.toMatchObject({ persisted: { phone: null } })
  })

  it('maps `expect` onto p_check_current / p_cur_* verbatim (no trimming)', async () => {
    await saveSlot('det-1', 2, 'Pedro', null, null, { expect: { name: '', phone: ' 0917 ', employeeId: 'e9' } })
    expect(m.rpc).toHaveBeenCalledWith('set_guard_slot', {
      p_detachment_id: 'det-1', p_slot: 2, p_name: 'Pedro', p_phone: null, p_employee_id: null,
      p_check_current: true, p_cur_employee_id: 'e9', p_cur_name: '', p_cur_phone: ' 0917 ',
    })
  })

  it('REJECTS when the database refuses the write — no revalidation', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } })
    await expect(saveSlot('det-1', 2, 'Pedro', null)).rejects.toThrow('Could not save the slot — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('an employee READ error and a missing employee throw different messages, before the write', async () => {
    m.empResult = { data: null, error: { message: 'connection reset' } }
    await expect(saveSlot('det-1', 2, null, null, 'e1')).rejects.toThrow('Could not check the employee record — try again.')
    m.empResult = { data: null, error: null }
    await expect(saveSlot('det-1', 2, null, null, 'e1')).rejects.toThrow('This employee record is missing — pick another record.')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('a stale pick of an employee returns NO phone: the canonical number goes back only for a write that landed (#2448)', async () => {
    m.rpc.mockResolvedValue({ data: 'stale', error: null })
    await expect(saveSlot('det-1', 2, null, null, 'e1', { expect: { name: 'x', phone: null, employeeId: null } })).resolves.toEqual({
      status: 'stale', persisted: { name: 'Juan Cruz', phone: null, employeeId: 'e1' },
    })
  })

  it('an SA picking an employee is rate limited (slot_guard_pick): over the limit the refusal is RETURNED (not thrown, so the cell and undo/redo see "nothing written, wait"), nothing is written; a typed save is not gated by it', async () => {
    m.isAdmin = false
    m.allowed = false
    await expect(saveSlot('det-1', 2, null, null, 'e1')).resolves.toEqual({
      status: 'rate_limited', message: 'limited:slot_guard_pick', retryAfter: 60,
    })
    // failClosed: a limiter that cannot confirm the reservation (store error) refuses the pick before any phone read (lib/rate-limit/check.test.ts)
    expect(m.gate).toHaveBeenCalledWith('slot_guard_pick', 'user:u1', expect.objectContaining({ userId: 'u1', failClosed: true }))
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.piiRead).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
    m.gate.mockClear()
    await expect(saveSlot('det-1', 2, 'Pedro', '0918', null)).resolves.toMatchObject({ status: 'saved' })
    expect(m.gate).not.toHaveBeenCalled()
  })

  it('an admin-tier caller is NOT held to the pick limit: the bulk worklist links many slots in a row (#2448 R1-B6)', async () => {
    m.allowed = false
    await expect(saveSlot('det-1', 2, null, null, 'e1')).resolves.toMatchObject({ status: 'saved' })
    expect(m.gate).not.toHaveBeenCalled()
  })

  it('an SA cannot pick a non-guard or a terminated employee: no phone is read, stored or returned (#2448 R1-B3)', async () => {
    m.isAdmin = false
    m.empResult = { data: { full_name: 'Office Staff', employee_type: 'staff', status: 'active' }, error: null }
    await expect(saveSlot('det-1', 2, null, null, 'e1')).rejects.toThrow('not a current guard')
    m.empResult = { data: { full_name: 'Gone Guard', employee_type: 'guard', status: 'dismissed' }, error: null }
    await expect(saveSlot('det-1', 2, null, null, 'e1')).rejects.toThrow('not a current guard')
    expect(m.piiRead).not.toHaveBeenCalled()
    expect(m.rpc).not.toHaveBeenCalled()
    // allow arm: a current guard still goes through for the same SA
    m.empResult = { data: { full_name: 'Juan Cruz', employee_type: 'guard', status: 'active' }, error: null }
    await expect(saveSlot('det-1', 2, null, null, 'e1')).resolves.toMatchObject({ status: 'saved', persisted: { phone: '0917' } })
    expect(m.piiRead).toHaveBeenCalledTimes(1)
  })

  // The eligibility read above and the number are two statements: HR can dismiss the guard (and change the number) between them. The number
  // is therefore read WITH the eligibility predicate, so a guard no longer eligible when it runs yields no row and the same refusal.
  it('an SA pick whose phone statement finds no eligible guard (dismissed after the eligibility check) is refused: nothing stored or returned (#2448 R2-B2)', async () => {
    m.isAdmin = false
    m.eligiblePhones = new Map()
    await expect(saveSlot('det-1', 2, null, null, 'e1')).rejects.toThrow('not a current guard')
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('the SA\'s phone statement carries the current-guard predicate and the one id (so the number and the eligibility come from one read)', async () => {
    m.isAdmin = false
    await saveSlot('det-1', 2, null, null, 'e1')
    expect(m.piiRead).toHaveBeenCalledWith('e1', ['contact_number'], expect.any(String))
    expect(m.narrowCalls).toEqual(expect.arrayContaining([
      ['eq', 'employee_type', 'guard'],
      ['not', 'status', 'in', '(dismissed,backout,resigned,awol_permanent,deceased)'],
    ]))
  })

  it('stale: resolves with the status and does NOT revalidate', async () => {
    m.rpc.mockResolvedValue({ data: 'stale', error: null })
    await expect(saveSlot('det-1', 2, 'Pedro', null, null, { expect: { name: 'x', phone: null, employeeId: null } })).resolves.toMatchObject({ status: 'stale' })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('{ revalidate: false } is honoured on a landed write', async () => {
    await expect(saveSlot('det-1', 2, 'Pedro', null, null, { revalidate: false })).resolves.toMatchObject({ status: 'saved' })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS an unknown status', async () => {
    m.rpc.mockResolvedValue({ data: 'weird', error: null })
    await expect(saveSlot('det-1', 2, 'Pedro', null)).rejects.toThrow('Could not save the slot — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})
