// updateGuardSoundoff / deleteGuardSoundoff: "is an admin" is isAdminRole (admin |
// super_admin | department_manager). A caller whose roles carry ONLY
// department_manager or super_admin (no injected legacy 'admin') must keep the
// admin abilities — edit/delete someone else's sound-off, and change its type —
// while a supervisor who is neither the submitter nor an admin is refused.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake
let adminFake: Fake

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd', soft_delete: 's' } },
}))
const requireSectionEdit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))

import { updateGuardSoundoff, deleteGuardSoundoff } from '../actions'

const CALLER = 'caller-1'
const OTHER_GUARD_USER = 'guard-user' // the row was filed by someone else

function setup(roles: string[], rowType = 'start', ownEmployeeIds: string[] = []) {
  loadedType = rowType
  const row = { id: 'so-1', guard_id: 'g1', submitted_by: OTHER_GUARD_USER, filed_on_behalf: false, type: rowType, detachment_id: 'd1', submitted_at: '2026-09-10T10:00:00.000Z', shift: 'DS', hours_rendered: null }
  session = fakeSupabase({
    user: { id: CALLER },
    tables: {
      guard_soundoffs: {
        select: { data: row, error: null },
        update: { data: [{ id: 'so-1' }], error: null },
      },
      profiles: { select: { data: { roles, status: 'active' }, error: null } },
    },
  })
  // The service role reads the target row (by id), and no neighbouring start/end rows (the re-anchored-neighbour check).
  adminFake = fakeSupabase({ tables: {
    employees: { select: { data: ownEmployeeIds.map((id) => ({ id })), error: null } },
    guard_soundoffs: {
    select: (filters) => (filters.some((f) => f[0] === 'eq' && f[1] === 'id') ? { data: row, error: null } : { data: [], error: null }),
    update: { data: [{ id: 'so-1' }], error: null },
  } } })
}
const sessionUpdates = () => session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')
const adminSelects = () => adminFake.calls.filter((c) => c.op === 'select')
const lockedEdits = () => adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')
const adminUpdates = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

// The baseline a real form carries (R7-B2 / R7-B3): the loaded row's shift, hours, store and type.
let loadedType = 'start'
function editForm(type: string, hours: string | null = type === 'end' ? '8' : null) {
  const fd = new FormData()
  fd.set('id', 'so-1')
  fd.set('type', type)
  if (hours !== null) fd.set('hours_rendered', hours)
  fd.set('expected_shift', 'DS'); fd.set('expected_hours', ''); fd.set('expected_detachment_id', 'd1'); fd.set('expected_type', loadedType)
  // The admin form's reason fields: a material End change needs one (#3342, Fable P1-1).
  fd.set('edit_reason_code', 'incorrect_soundoff_data')
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionEdit.mockResolvedValue({ ok: true })
})

describe('updateGuardSoundoff — admin tier without the legacy admin role', () => {
  it.each([
    ['department_manager only', ['department_manager']],
    ['super_admin only', ['super_admin']],
  ])('%s: may edit another person\'s sound-off AND change its type', async (_n, roles) => {
    setup(roles, 'start')
    const res = await updateGuardSoundoff({}, editForm('end'))
    expect(res?.error).toBeUndefined()
    expect(sessionUpdates()).toHaveLength(0)
    expect(adminUpdates()).toHaveLength(1)
    expect(adminUpdates()[0].payload).toMatchObject({ type: 'end' })
    expect(adminFake.rpcCalls[0]).toMatchObject({ fn: 'edit_guard_soundoff_locked', args: { p_right: 'admin', p_actor: CALLER } })
  })

  it('the one-store-per-day read really goes through the ADMIN client (not vacuous: the session fake never serves it), pinned to the row\'s guard', async () => {
    setup(['department_manager'], 'start')
    const res = await updateGuardSoundoff({}, editForm('end'))
    expect(res?.error).toBeUndefined()
    // checkOneStorePerDay reads through oneStoreReadClient(): the admin fake must have been asked, or the passing edit above proves nothing about it.
    // Its only table is guard_soundoffs (SA-filed rows live there too); sa_soundoffs / deployment_soundoffs are not part of that read.
    // (The End edit's app-side belt, #3342, also reads the caller's employees and the End's linked reports on the admin client: those are not this read.)
    const reads = adminSelects().filter((c) => !['employees', 'duty_extensions', 'undertime_reports'].includes(c.table))
    expect(reads.length).toBeGreaterThan(0)
    expect([...new Set(reads.map((c) => c.table))]).toEqual(['guard_soundoffs'])
    expect(reads.some((c) => c.filters.some((flt) => flt[0] === 'eq' && flt[1] === 'guard_id' && flt[2] === 'g1'))).toBe(true)
    // and the session client did not serve that read: its only select on guard_soundoffs is the row lookup by id
    expect(session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select' && c.filters.some((flt) => flt[1] === 'guard_id'))).toHaveLength(0)
  })

  // Catches: an admin whose reports-guard section is read-only changing a guard report's type / store / hours through the service-role RPC (R6-B1).
  it('R6-B1: an admin with read-only reports-guard access is refused before the locked write; the same admin with edit access is not', async () => {
    setup(['department_manager'], 'start')
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const denied = await updateGuardSoundoff({}, editForm('end'))
    expect(denied).toEqual({ error: 'Read-only access for your classification' })
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-guard')
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
    requireSectionEdit.mockResolvedValue({ ok: true })
    const allowed = await updateGuardSoundoff({}, editForm('end'))
    expect(allowed?.error).toBeUndefined()
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(1)
  })

  // Catches: a form opened before another correction landed writing its stale shift / hours over it (R6-B2); the pin under the lock gets the loaded values.
  it('R6-B2: a form whose loaded shift no longer matches the row is refused without writing; a matching form pins the loaded values', async () => {
    setup(['department_manager'], 'start')
    const stale = editForm('start')
    stale.set('expected_shift', 'NS')
    const res = await updateGuardSoundoff({}, stale)
    expect(res?.error).toMatch(/changed by someone else since you opened it/)
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
    const fresh = editForm('start')
    fresh.set('expected_shift', 'DS')
    fresh.set('expected_hours', '')
    const ok = await updateGuardSoundoff({}, fresh)
    expect(ok?.error).toBeUndefined()
    expect(adminFake.rpcCalls.find((c) => c.fn === 'edit_guard_soundoff_locked')?.args).toMatchObject({ p_expected_row: { shift: 'DS', hours_rendered: null } })
  })

  // Catches (R7-B2): a hand-built request with no baseline overwriting a correction that landed while the edit waited.
  it('R7-B2: a form with no loaded baseline is refused as stale and the RPC is never called', async () => {
    setup(['department_manager'], 'start')
    const bare = new FormData()
    bare.set('id', 'so-1'); bare.set('type', 'start')
    const res = await updateGuardSoundoff({}, bare)
    expect(res?.error).toMatch(/changed by someone else since you opened it/)
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })

  // Catches (R7-B3): a second editor who changed only hours saving a form that still carries the old store, silently moving the row back.
  it('R7-B3: a form that loaded another store or type than the row now holds is refused as stale', async () => {
    setup(['department_manager'], 'start')
    const otherStore = editForm('start')
    otherStore.set('expected_detachment_id', 'd2')
    expect((await updateGuardSoundoff({}, otherStore))?.error).toMatch(/changed by someone else since you opened it/)
    const otherType = editForm('start')
    otherType.set('expected_type', 'end')
    expect((await updateGuardSoundoff({}, otherType))?.error).toMatch(/changed by someone else since you opened it/)
    expect(adminFake.rpcCalls.filter((c) => c.fn === 'edit_guard_soundoff_locked')).toHaveLength(0)
  })

  it('a supervisor who is not the submitter is refused', async () => {
    setup(['supervisor'], 'start')
    const res = await updateGuardSoundoff({}, editForm('start'))
    expect(res).toEqual({ error: 'You do not have permission to edit this sound-off.' })
    expect(sessionUpdates()).toHaveLength(0)
  })

  it('a non-admin submitter cannot change the type (the type lock stays for non-tier roles)', async () => {
    session = fakeSupabase({
      user: { id: CALLER },
      tables: {
        guard_soundoffs: { select: { data: { id: 'so-1', submitted_by: CALLER, filed_on_behalf: false, type: 'start' }, error: null } },
        profiles: { select: { data: { roles: ['guard'], status: 'active' }, error: null } },
      },
    })
    const form = editForm('end')
    form.set('expected_shift', ''); form.set('expected_detachment_id', '') // this row carries neither
    const res = await updateGuardSoundoff({}, form)
    expect(res?.error).toMatch(/Type cannot be changed/)
    expect(sessionUpdates()).toHaveLength(0)
  })
})

// #2450: the edit action parseFloat-ed whatever was posted: 99999 overflowed numeric(5,2), 500 was billed, 'abc' / empty stored an End with no hours.
describe('updateGuardSoundoff — hours_rendered of an End', () => {
  const HOURS_ERROR = 'Hours must be between 0 and 48.'
  it.each(['99999', '500', '48.5', '-1', 'abc', 'Infinity', '', '8oops'])('refuses %j and writes nothing', async (hours) => {
    setup(['department_manager'], 'end')
    expect(await updateGuardSoundoff({}, editForm('end', hours))).toEqual({ error: HOURS_ERROR })
    expect(lockedEdits()).toHaveLength(0)
  })
  it('refuses an End with no hours field at all', async () => {
    setup(['department_manager'], 'end')
    expect(await updateGuardSoundoff({}, editForm('end', null))).toEqual({ error: HOURS_ERROR })
    expect(lockedEdits()).toHaveLength(0)
  })
  it.each(['0', '8', '24.5', '48'])('still saves %s', async (hours) => {
    setup(['department_manager'], 'end')
    expect((await updateGuardSoundoff({}, editForm('end', hours)))?.error).toBeUndefined()
    expect(lockedEdits()[0].args).toMatchObject({ p_patch: { hours_rendered: Number(hours) } })
  })
  // #2695: the admin tier editing an End on its OWN employee record keeps the 0.5-24 filing range; a colleague's End keeps 0-48 (the case above).
  it('refuses 30 on an End of the admin\'s OWN employee record and writes nothing', async () => {
    setup(['department_manager'], 'end', ['g1'])
    expect(await updateGuardSoundoff({}, editForm('end', '30'))).toEqual({ error: 'Hours rendered must be a number between 0.5 and 24.' })
    expect(lockedEdits()).toHaveLength(0)
  })
})

// R2-B1: the row's own reporter files within 0.5-24, so their self-edit must not reach 48 (only the admin tier keeps the 0-48 correction range).
describe('updateGuardSoundoff — own reporter keeps the filing range', () => {
  const OWN_ERROR = 'Hours rendered must be a number between 0.5 and 24.'
  function setupOwn() {
    loadedType = 'end'
    session = fakeSupabase({
      user: { id: CALLER },
      tables: {
        guard_soundoffs: {
          select: { data: { id: 'so-1', guard_id: 'g1', submitted_by: CALLER, filed_on_behalf: false, type: 'end', detachment_id: 'd1', submitted_at: '2026-09-10T10:00:00.000Z', shift: 'DS', hours_rendered: null }, error: null },
          update: { data: [{ id: 'so-1' }], error: null },
        },
        profiles: { select: { data: { roles: ['guard'], status: 'active' }, error: null } },
      },
    })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: [], error: null } } } })
  }
  it.each(['24.5', '48', '0'])('refuses %s and writes nothing', async (hours) => {
    setupOwn()
    expect(await updateGuardSoundoff({}, editForm('end', hours))).toEqual({ error: OWN_ERROR })
    expect(lockedEdits()).toHaveLength(0)
  })
  // 24 is the top of the filing range: not refused as out of range (the later period-lock read is outside this fake's script).
  it('does not refuse 24 for the own reporter as out of range', async () => {
    setupOwn()
    expect((await updateGuardSoundoff({}, editForm('end', '24')))?.error).not.toBe(OWN_ERROR)
  })
})

describe('deleteGuardSoundoff — admin tier without the legacy admin role', () => {
  it.each([
    ['department_manager only', ['department_manager']],
    ['super_admin only', ['super_admin']],
  ])('%s: may delete another person\'s sound-off', async (_n, roles) => {
    setup(roles)
    await deleteGuardSoundoff('so-1', '/back')
    expect(adminUpdates()).toHaveLength(1)
  })

  it('a supervisor who is not the submitter is refused', async () => {
    setup(['supervisor'])
    await expect(deleteGuardSoundoff('so-1', '/back')).rejects.toThrow("You can't change this sound-off.")
    expect(adminUpdates()).toHaveLength(0)
  })
})
