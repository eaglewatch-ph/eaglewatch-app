import { beforeEach, describe, expect, it, vi } from 'vitest'

// The edit form used to derive employee_type from `position` on EVERY save, so a promoted SA whose position still read
// "Security Guard" silently reverted to a guard on the next unrelated edit (no history, no audit, slots left behind).
// updateEmployee now never writes employee_type: an unchanged position omits both columns, a same-class change is a
// compare-and-set on the snapshot, and a cross-class change is refused (the profile's "Change role" owns that).

type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, ...unknown[]]> }
type Reply = { data: unknown; error: unknown; status: number }

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  snapshot: {} as Record<string, unknown>,
  updateResult: { data: [{ id: 'emp-1' }], error: null } as { data: unknown; error: unknown },
  /** When non-empty, each employees UPDATE takes the next entry (main update first, then the prune); else updateResult. */
  updateQueue: [] as Array<{ data: unknown; error: unknown }>,
  rpcReply: { status: 'committed' } as Record<string, unknown>,
  /** When set, the link audit's final re-read ('user_id, linked_user_ids') returns this instead of snapshot. */
  finalSnapshot: null as Record<string, unknown> | null,
  supervisorTitles: [] as Array<{ position: string }>,
  /** The login accounts the address reads answer from (an account missing here has no profile row). */
  logins: [] as Array<{ id: string; email: string | null }>,
  /** Replaces the answer of an address read: the save's read of the picked account (`one`), the prune's read of the linked ones (`many`). */
  loginFault: {} as { one?: Reply | 'throw'; many?: Reply | 'throw' },
  /** Replaces the answer of the prune's read of the employee's links. */
  linksFault: null as Reply | null,
  rpcCalls: [] as string[],
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: m.redirect }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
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
  for (const f of ['eq', 'neq', 'in', 'is', 'or', 'not', 'ilike', 'order', 'limit']) b[f] = chain(f)
  b.select = (...args: unknown[]) => { call.filters.push(['select', ...args]); return b }
  b.update = (payload: unknown) => { call.op = 'update'; call.payload = payload; return b }
  b.insert = (payload: unknown) => { call.op = 'insert'; call.payload = payload; return b }
  const row = () => {
    if (table !== 'employees') return null
    const finalRead = call.filters.some((x) => x[0] === 'select' && x[1] === 'user_id, linked_user_ids')
    return finalRead && m.finalSnapshot ? m.finalSnapshot : m.snapshot
  }
  const selected = () => String(call.filters.find((x) => x[0] === 'select')?.[1] ?? '')
  const addressRead = () => table === 'profiles' && /\bemail\b/.test(selected())
  const addresses = async (kind: 'one' | 'many') => {
    const fault = m.loginFault[kind]
    if (fault === 'throw') throw new TypeError('fetch failed')
    if (fault) return fault
    const ids = [call.filters.find((x) => x[0] === 'eq' || x[0] === 'in')?.[2]].flat()
    const found = m.logins.filter((l) => ids.includes(l.id))
    return { data: kind === 'one' ? (found[0] ?? null) : found, error: null, status: 200 }
  }
  b.maybeSingle = async () => (addressRead() ? addresses('one') : { data: row(), error: null })
  b.single = async () =>
    table === 'employees' && selected() === 'user_id, linked_user_ids, links_version' && m.linksFault ? m.linksFault : { data: row(), error: null }
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    if (addressRead()) return addresses('many').then(resolve, reject)
    if (call.op === 'update' && table === 'employees') return resolve(m.updateQueue.length > 0 ? m.updateQueue.shift() : m.updateResult)
    if (table === 'detachment_supervisors') return resolve({ data: m.supervisorTitles, error: null })
    if (table === 'profiles') return resolve({ data: [{ id: 'user-1', full_name: 'Juan Dela Cruz' }], error: null })
    return resolve({ data: [], error: null })
  }
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => builder(t),
    rpc: async (fn: string) => {
      m.rpcCalls.push(fn)
      return { data: m.rpcReply, error: null }
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }) }))

import { logAuditEvent } from '@/lib/audit-log'
import { createEmployee, updateEmployee } from '../actions'

const OFFICE_FIELD = 'A position change can\'t move someone between office and field staff — it would change what kind of record they are. Pick a position in the same group.'
const RELOAD = 'This record changed while you were editing — reload and try again.'
const CROSS =
  "Use 'Change role' on the profile to move someone between Guard, Supervisor and Security Assistant — it keeps their history, login access and detachment slots in step."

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
  m.updateQueue = []
  m.rpcReply = { status: 'committed' }
  m.finalSnapshot = null
  m.supervisorTitles = []
  m.logins = [{ id: 'user-1', email: null }, { id: 'user-2', email: null }]
  m.loginFault = {}
  m.linksFault = null
  m.rpcCalls = []
})

describe('updateEmployee — position and employee_type', () => {
  it('an unchanged position keeps a mismatched sa type: neither employee_type nor position is written', async () => {
    const res = await updateEmployee('emp-1', {}, form({ position: 'Security Guard', contact_number: '09171234567' }))
    expect(res).toBeUndefined() // success ends in redirect(), mocked
    const upd = employeeUpdate()
    expect(upd).toBeDefined()
    expect(upd!.payload).not.toHaveProperty('employee_type')
    expect(upd!.payload).not.toHaveProperty('position')
    expect(upd!.payload).toHaveProperty('contact_number', '09171234567')
  })

  it('a null stored position saving a same-class title uses .is(position, null) and the stored type, and checks the row count', async () => {
    m.snapshot = { ...m.snapshot, position: null, employee_type: 'guard' }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Security Guard' }))
    expect(res).toBeUndefined() // success ends in redirect(), mocked
    const upd = employeeUpdate()!
    expect(upd.payload).toHaveProperty('position', 'Security Guard')
    expect(upd.payload).not.toHaveProperty('employee_type')
    expect(upd.filters).toContainEqual(['is', 'position', null])
    expect(upd.filters).toContainEqual(['eq', 'employee_type', 'guard'])
    expect(upd.filters.some((f) => f[0] === 'select')).toBe(true)
  })

  it('a same-class change from a stored title compares against that title', async () => {
    m.snapshot = { ...m.snapshot, position: 'Security Guard', employee_type: 'guard' }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Safety Marshal' }))
    expect(res).toBeUndefined() // success ends in redirect(), mocked
    const upd = employeeUpdate()!
    expect(upd.payload).not.toHaveProperty('employee_type')
    expect(upd.filters).toContainEqual(['eq', 'position', 'Security Guard'])
    expect(upd.filters).toContainEqual(['eq', 'employee_type', 'guard'])
  })

  it('a sa-typed record can pick Security Assistant to heal a mismatched title', async () => {
    const res = await updateEmployee('emp-1', {}, form({ position: 'Security Assistant' }))
    expect(res).toBeUndefined() // success ends in redirect(), mocked
    const upd = employeeUpdate()!
    expect(upd.payload).toHaveProperty('position', 'Security Assistant')
    expect(upd.filters).toContainEqual(['eq', 'employee_type', 'sa'])
  })

  it('refuses a guard → supervisor title change with the Change-role text and writes nothing', async () => {
    m.snapshot = { ...m.snapshot, position: 'Security Guard', employee_type: 'guard' }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Supervisor' }))
    expect(res).toEqual({ error: CROSS, field: 'position' })
    expect(employeeUpdate()).toBeUndefined()
  })

  it('refuses a supervisor → Security Assistant title change', async () => {
    m.snapshot = { ...m.snapshot, position: 'Supervisor', employee_type: 'supervisor' }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Security Assistant' }))
    expect(res).toEqual({ error: CROSS, field: 'position' })
    expect(employeeUpdate()).toBeUndefined()
  })

  it('refuses an office ↔ field position change with explicit text', async () => {
    m.snapshot = { ...m.snapshot, position: 'Security Guard', employee_type: 'guard' }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Administrator' }))
    expect(res).toEqual({ error: OFFICE_FIELD, field: 'position' })
    expect(employeeUpdate()).toBeUndefined()

    m.calls = []
    m.snapshot = { ...m.snapshot, position: 'Administrator', employee_type: 'office' }
    const back = await updateEmployee('emp-1', {}, form({ position: 'Security Guard' }))
    expect(back).toEqual({ error: OFFICE_FIELD, field: 'position' })
    expect(employeeUpdate()).toBeUndefined()
  })

  it('a compare-and-set that matches zero rows says the record changed', async () => {
    m.snapshot = { ...m.snapshot, position: 'Security Guard', employee_type: 'guard' }
    m.updateResult = { data: [], error: null }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Safety Marshal' }))
    expect(res).toEqual({ error: RELOAD })
  })

  it('link defaults fill a blank position from the STORED type and never write employee_type', async () => {
    m.snapshot = { ...m.snapshot, position: null, employment_type: null, employee_type: 'sa' }
    const fd = form({ contact_number: '09171234567', user_id: 'user-1', links_version: '3' })
    const res = await updateEmployee('emp-1', {}, fd)
    expect(res).toBeUndefined() // success ends in redirect(), mocked
    const upd = employeeUpdate()!
    expect(upd.payload).not.toHaveProperty('employee_type')
    expect(upd.payload).toHaveProperty('position', 'Security Assistant')
    expect(upd.filters).toContainEqual(['is', 'position', null])
    expect(upd.filters).toContainEqual(['eq', 'employee_type', 'sa'])
  })
})

// trg_employees_one_holder_per_account (20261230100000): the database refuses a second holder of one login; the form shows fixed text.
describe('updateEmployee — one-holder trigger refusals', () => {
  it.each([
    ['P0001', 'account_already_linked: This login is already linked to another employee. Unlink it there first.', 'This login is already linked to another employee. Unlink it there first.'],
    ['P0001', 'account_not_found: This login no longer exists.', 'This login no longer exists.'],
    ['40P01', 'deadlock detected', 'Another change was in progress. Try again.'],
  ])('%s %s maps to fixed text, not the raw message', async (code, message, expected) => {
    m.updateResult = { data: null, error: { code, message } }
    const res = await updateEmployee('emp-1', {}, form({ position: 'Security Guard', user_id: 'user-1', links_version: '3' }))
    expect(res).toEqual({ error: expected })
  })
})

// #2505: the HR form posts the link list it loaded plus the links_version it loaded; trg_employees_links_version refuses a link change that
// carries a different version, so a stale form can never put an old link list back over someone else's change.
const STALE =
  "This employee's sign-in accounts or email addresses were changed by someone else after you opened the form. Reload the page and try again."
const OUT_OF_DATE = 'This form is out of date. Reload the page and try again.'

function linksForm(fields: Record<string, string> = {}): FormData {
  const fd = form({ user_id: 'user-1', ...fields })
  fd.set('linked_user_ids_present', '1')
  return fd
}

describe('updateEmployee — link-list version stamp (#2505)', () => {
  it('a stale version (database raises employee_links_changed) shows the reload text and writes nothing else', async () => {
    m.updateResult = { data: null, error: { code: 'P0001', message: 'employee_links_changed' } }
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '3', status: 'on_duty' }))
    expect(res).toEqual({ error: STALE })
    // only the refused main update was attempted: no prune write, no posting leg
    expect(m.calls.filter((c) => c.table === 'employees' && c.op === 'update')).toHaveLength(1)
  })

  it.each([[undefined], ['abc'], ['-1'], ['']])('the link manager present with version %j is refused before any write', async (v) => {
    const fd = linksForm()
    if (v !== undefined) fd.set('links_version', v)
    const res = await updateEmployee('emp-1', {}, fd)
    expect(res).toEqual({ error: OUT_OF_DATE })
    expect(m.calls.some((c) => c.op === 'update' || c.op === 'insert')).toBe(false)
  })

  it('sends the posted version with the links, and no version when the link manager was not on the form', async () => {
    await updateEmployee('emp-1', {}, linksForm({ links_version: '7' }))
    expect(employeeUpdate()!.payload).toMatchObject({ user_id: 'user-1', links_version: 7 })

    m.calls = []
    await updateEmployee('emp-1', {}, form({ contact_number: '09171234567' }))
    expect(employeeUpdate()!.payload).not.toHaveProperty('links_version')
  })

  it('a result returned after the main update saved carries the new linksVersion', async () => {
    m.updateResult = { data: [{ id: 'emp-1', links_version: 8 }], error: null }
    m.rpcReply = { status: 'conflict', reason: 'store_closed' }
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '7', status: 'on_duty' }))
    expect(res).toMatchObject({ linksVersion: 8 })
    expect(res?.error).toContain('Your other changes were saved')
  })

  it('a post that writes user_id without the alias sentinel still needs a valid version (R1-B2)', async () => {
    const res = await updateEmployee('emp-1', {}, form({ user_id: '' }))
    expect(res).toEqual({ error: OUT_OF_DATE })
    expect(m.calls.some((c) => c.op === 'update' || c.op === 'insert')).toBe(false)
  })

  it('a stale form naming a login that moved to another employee is told to reload, not to unlink it there (R1-F1)', async () => {
    m.snapshot = { ...m.snapshot, user_id: null, links_version: 5 }
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '4' }))
    expect(res).toEqual({ error: STALE })
    // refused before the cross-employee gate looked for another holder, and before any write
    expect(m.calls.some((c) => c.op === 'update' || c.filters.some((x) => x[0] === 'or'))).toBe(false)
  })

  it('a partial save whose prune rewrote the links returns the pruned list with the post-prune version (R1-B3)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', links_version: 8 }
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8 }], error: null },
      { data: [{ links_version: 9 }], error: null },
    ]
    m.rpcReply = { status: 'conflict', reason: 'store_closed' }
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '8', status: 'on_duty', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res).toMatchObject({ linksVersion: 9, links: { userId: null, linkedUserIds: [] } })
    expect(res?.error).toContain('Your other changes were saved')
  })

  // R2-B1: a post without emails leaves the stored emails alone, so the prune (which unlinks every login whose email is not in the posted
  // set) must not run on it; a post WITH emails needs the loaded version like any other link write.
  it('a contact-only post leaves every sign-in account linked: no prune write (R2-B1)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: ['user-2'], links_version: 3 }
    const res = await updateEmployee('emp-1', {}, form({ contact_number: '09001234567' }))
    expect(res).toBeUndefined()
    expect(m.calls.filter((c) => c.table === 'employees' && c.op === 'update')).toHaveLength(1)
  })

  it('a post carrying emails without a valid links_version is refused before any write (R2-B1)', async () => {
    const res = await updateEmployee('emp-1', {}, form({ 'emails[]': 'a+synthetic@example.invalid' }))
    expect(res).toEqual({ error: OUT_OF_DATE })
    expect(m.calls.some((c) => c.op === 'update' || c.op === 'insert')).toBe(false)
  })

  // R2-B2: only employee_links_changed is the intended stand-down; a timeout left the requested removal undone, so the save must not redirect as a success.
  it('a prune that fails for any other reason returns a partial-save error, not the success redirect (R2-B2)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', links_version: 8 }
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8 }], error: null },
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ]
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res).toMatchObject({ linksVersion: 8 })
    expect(res?.error).toContain('could not be unlinked')
    expect(m.redirect).not.toHaveBeenCalled()
  })

  // R3-B1: the main update already saved the removal; a retry reads a snapshot without it, so the audit must not be skipped by the failed-prune return.
  it('a link removal saved by the main update is audited even when the prune then fails (R3-B1)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: ['user-2'], links_version: 8 }
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8, user_id: 'user-1', linked_user_ids: [] }], error: null },
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ]
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res?.error).toContain('could not be unlinked')
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ removed: ['user-2'] }) }))
  })

  // R4-B1: on the failed-prune path the audit reads what THIS save committed, not a re-read: a re-read that comes back empty (error ignored)
  // used to log the kept primary login as removed too, and a later read can show another admin's change.
  it('the audit after a failed prune comes from the committed row, not from an empty or later re-read (R4-B1)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: ['user-2'], links_version: 8 }
    m.finalSnapshot = { user_id: null, linked_user_ids: [] } // what a failed re-read looks like to the audit
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8, user_id: 'user-1', linked_user_ids: [] }], error: null },
      { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    ]
    await updateEmployee('emp-1', {}, linksForm({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ removed: ['user-2'], primary_before: 'user-1', primary_after: 'user-1' }),
    }))
  })

  // R1-B3: the version now also moves on an email write (a training invite), so a stand-down is no longer proof the admin's unlink was moot:
  // the requested removal is still outstanding and the save must say so, not redirect as a success.
  it('the prune sends the version it read and, when someone else changed the record, reports the unlink as not done', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', links_version: 8 }
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8 }], error: null },
      { data: null, error: { code: 'P0001', message: 'employee_links_changed' } },
    ]
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res?.error).toContain('could not be unlinked')
    expect(m.redirect).not.toHaveBeenCalled()
    const prune = m.calls.filter((c) => c.table === 'employees' && c.op === 'update')[1]
    expect(prune.payload).toEqual({ user_id: null, links_version: 8 })
  })

  // R2-B2: another admin links an account after this save's main update; this save asked for no unlink, so it is not an owed removal and the save succeeds.
  it('an account another admin linked after the main save is not an unlink this save owes (R2-B2)', async () => {
    m.snapshot = { ...m.snapshot, user_id: null, linked_user_ids: ['user-2'], links_version: 9 } // admin B linked user-2 after this save
    m.updateQueue = [{ data: [{ id: 'emp-1', links_version: 8, user_id: null, linked_user_ids: [] }], error: null }]
    const res = await updateEmployee('emp-1', {}, linksForm({ user_id: '', links_version: '9', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res).toBeUndefined()
    expect(m.redirect).toHaveBeenCalled()
    expect(m.calls.filter((c) => c.table === 'employees' && c.op === 'update')).toHaveLength(1)
  })

  // R5-B1: the audit never re-reads the row: a read after the save can show another admin's later change (or fail and look empty).
  it('the audit on a successful save reports this save\'s links, not another admin\'s later removal (R5-B1)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: [], links_version: 8 }
    m.finalSnapshot = { user_id: null, linked_user_ids: [] } // admin B removed the login after this save committed
    m.updateQueue = [{ data: [{ id: 'emp-1', links_version: 8, user_id: 'user-1', linked_user_ids: [] }], error: null }]
    await updateEmployee('emp-1', {}, linksForm({ links_version: '8' }))
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('the prune does not write over links that moved after the main save (the form baseline must stay at the main save version)', async () => {
    m.snapshot = { ...m.snapshot, user_id: 'user-1', links_version: 9 }
    m.updateQueue = [{ data: [{ id: 'emp-1', links_version: 8, user_id: 'user-1', linked_user_ids: [] }], error: null }]
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '9', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res?.error).toContain('could not be unlinked')
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.calls.filter((c) => c.table === 'employees' && c.op === 'update')).toHaveLength(1)
  })
})

const READ_ERROR: Reply = { data: null, error: { code: '57014' }, status: 500 }
const NO_REPLY: Reply = { data: null, error: null, status: 0 }
const written = () => m.calls.filter((c) => c.op === 'update' || c.op === 'insert')

// Catches: a save that could not read the picked login's address stores the employee without it, and the prune then unlinks that login.
describe('the picked login cannot be read', () => {
  const UNREAD = "Couldn't read the linked login. Nothing was saved. Try again."
  const faults: Array<[string, Reply | 'throw']> = [['an error', READ_ERROR], ['no reply', NO_REPLY], ['a rejection', 'throw']]
  const picked = () => form({ position: 'Security Guard', user_id: 'user-1', links_version: '3' })

  it.each(faults)('%s refuses the update with nothing written', async (_name, fault) => {
    m.loginFault = { one: fault }
    expect(await updateEmployee('emp-1', {}, picked())).toEqual({ error: UNREAD })
    expect(written()).toEqual([])
    expect(m.rpcCalls).toEqual([])
  })

  it.each(faults)('%s refuses the create with nothing written', async (_name, fault) => {
    m.loginFault = { one: fault }
    expect(await createEmployee({}, picked())).toEqual({ error: UNREAD })
    expect(written()).toEqual([])
    expect(m.rpcCalls).toEqual([])
  })
})

// Catches: a login unlinked because a read after the save gave no answer, not because its address was removed.
describe('the prune cannot read', () => {
  it.each([
    ['an error on the addresses', () => { m.loginFault = { many: READ_ERROR } }],
    ['no reply for the addresses', () => { m.loginFault = { many: NO_REPLY } }],
    ['a rejected address read', () => { m.loginFault = { many: 'throw' } }],
    ['no reply for the employee links', () => { m.linksFault = NO_REPLY }],
  ] as Array<[string, () => void]>)('%s: nothing is unlinked, the saved link change is audited once and the partial save is reported', async (_name, arrange) => {
    arrange()
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: ['user-2'], links_version: 8 }
    m.updateQueue = [{ data: [{ id: 'emp-1', links_version: 8, user_id: 'user-1', linked_user_ids: [] }], error: null }]
    const res = await updateEmployee('emp-1', {}, linksForm({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    expect(res?.error).toContain('could not be unlinked')
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.calls.filter((c) => c.table === 'employees' && c.op === 'update')).toHaveLength(1)
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ removed: ['user-2'] }) }))
  })

  // Catches: an account the read did not return (no profile row) being unlinked as if its address had been removed.
  it('removes only a link whose address was read and is not on the list; an account with no row keeps its link', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    m.logins = [{ id: 'user-2', email: 'gone+synthetic@example.invalid' }]
    m.snapshot = { ...m.snapshot, user_id: 'user-1', linked_user_ids: ['user-2'], links_version: 8 }
    m.updateQueue = [
      { data: [{ id: 'emp-1', links_version: 8 }], error: null },
      { data: [{ links_version: 9 }], error: null },
    ]
    await updateEmployee('emp-1', {}, form({ links_version: '8', 'emails[]': 'kept+synthetic@example.invalid' }))
    const prune = m.calls.filter((c) => c.table === 'employees' && c.op === 'update')[1]
    expect(prune.payload).toEqual({ linked_user_ids: [], links_version: 8 })
    expect(warn).toHaveBeenCalledWith(expect.any(String), { employeeId: 'emp-1', userId: 'user-1' })
    warn.mockRestore()
  })
})
