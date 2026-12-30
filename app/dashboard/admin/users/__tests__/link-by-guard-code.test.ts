import { beforeEach, describe, expect, it, vi } from 'vitest'

// linkEmployeeByGuardCode / previewLinkByGuardCode: the lookup, the confirmation and the preview, against a small
// recording fake of the Supabase reads. The write is ONE database step (link_account_to_employee, a spy here; its
// races are proven by the database tests of #2516). Each test says what the production failure was: a code shown by
// the page that the action then fails to find, an admin confirming employee A and the link landing on employee B, a
// link granting or moving something the confirmation never showed.

type Row = Record<string, unknown>
const db = vi.hoisted(() => ({
  employees: [] as Row[],
  profiles: [] as Row[],
  roster: [] as Row[],
  writes: [] as Array<{ table: string; patch: Row }>,
  profileReadError: null as string | null,
  denied: false,
  redirect: false,
  empContact: null as string | null,
  hrEdit: true,
  rpc: vi.fn(),
}))

vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
// The gate returns the target's roles and status as it read them (the snapshot the database step re-checks).
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireUserEditPermission: vi.fn(async () => undefined),
  authorizeUserEdit: vi.fn(async (id: string) => {
    if (db.redirect) throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    if (db.denied) throw new Error('Forbidden')
    const p = db.profiles.find((r) => r.id === id)
    return {
      actorId: 'admin-1', actorIsSuperAdmin: false, targetFound: !!p,
      targetRoles: p ? [...(p.roles as string[])] : null, targetStatus: p ? (p.status as string) : null,
    }
  }),
}))
// The HR write gate the employee form uses: canEditSection(access, 'human-resources'). hrEdit false = an admin classified read-only there.
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ hrEdit: db.hrEdit })),
  canEditSection: (access: { hrEdit: boolean } | null, key: string) => !!access?.hrEdit && key === 'human-resources',
}))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadOneEmployeePii: vi.fn(async () => ({ contact_number: db.empContact, email: null, emails: [] })),
}))

// ilike pattern -> RegExp: `\` escapes the next char, `%` is any run, `_` any one char.
function likeToRegExp(pattern: string): RegExp {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\') { out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue }
    out += c === '%' || c === '*' ? '.*' : c === '_' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

function table(name: string) {
  const source = (): Row[] => (name === 'employees' ? db.employees : name === 'profiles' ? db.profiles : name === 'detachment_supervisors' ? db.roster : [])
  const filters: Array<(r: Row) => boolean> = []
  let max = Infinity
  // profiles reads return only the selected columns, as PostgREST does: a column the action forgets to select must read as missing
  let cols: string[] | null = null
  const pick = (r: Row): Row => (cols ? Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])) : r)
  const rows = () => source().filter((r) => filters.every((f) => f(r))).slice(0, max).map(pick)
  const resolve = (): { data: unknown; error: { message: string } | null } => {
    if (name === 'profiles' && db.profileReadError) return { data: null, error: { message: db.profileReadError } }
    return { data: rows(), error: null }
  }
  const q: Record<string, unknown> = {
    select: (s?: string) => { if (name === 'profiles' && s) cols = s.split(',').map((c) => c.trim()); return q },
    update: (p: Row) => { db.writes.push({ table: name, patch: p }); return q },
    eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
    is: (c: string, v: null) => { filters.push((r) => (r[c] ?? null) === v); return q },
    ilike: (c: string, p: string) => { filters.push((r) => typeof r[c] === 'string' && likeToRegExp(p).test(r[c] as string)); return q },
    in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q },
    contains: (c: string, v: unknown[]) => { filters.push((r) => v.every((x) => ((r[c] as unknown[]) ?? []).includes(x))); return q },
    limit: (n: number) => { max = n; return q },
    order: () => q,
    maybeSingle: async () => {
      const res = resolve()
      return { data: (res.data as Row[] | null)?.[0] ?? null, error: res.error }
    },
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(resolve()).then(ok, bad),
  }
  return q
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => table(t) }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ from: (t: string) => table(t), rpc: db.rpc }),
}))

import { linkEmployeeByGuardCode, previewLinkByGuardCode, type LinkConfirmation } from '../actions'

const employee = (extra: Row = {}): Row => ({
  id: 'e1', user_id: null, linked_user_ids: [], full_name: 'Test Guard', employee_type: 'guard', status: 'active',
  position: 'Security Guard', employment_type: 'field_employee', guard_code: 'GC-001',
  first_name: 'Test', middle_name: null, last_name: 'Guard', suffix: null, links_version: 3, start_date: '2024-09-14', ...extra,
})
const profile = (extra: Row = {}): Row => ({
  id: 'u1', first_name: 'Tess', middle_name: null, last_name: 'Guardian', suffix: null, contact_number: null,
  email: 'tess+synthetic@example.com', roles: ['guard'], status: 'pending', ...extra,
})
const confirmed = (extra: Partial<LinkConfirmation> = {}): LinkConfirmation => ({
  slot: 'primary', newRoles: ['guard'], removedRoles: [], movedFromIds: [], sets: {}, linksVersion: 3, ...extra,
} as LinkConfirmation)
// The offer the dialog showed: the number on file and the number the account typed (the profile's, '0900 002 0002'); replace = box ticked.
const offer = (onFile: string, replace = true) => ({ onFile, typed: '0900 002 0002', replace })
const CONFIRM_AGAIN = { error: 'What this link does changed — close and confirm again.' }
const rpcArgs = () => (db.rpc.mock.calls.at(-1) as [string, Record<string, unknown>])[1]

beforeEach(() => {
  db.employees = [employee()]
  db.profiles = [profile()]
  db.roster = []
  db.writes = []
  db.profileReadError = null
  db.denied = false
  db.redirect = false
  db.empContact = null
  db.hrEdit = true
  db.rpc.mockReset().mockImplementation(async (_fn: string, a: Record<string, unknown>) => ({
    data: { status: 'ok', granted_roles: a.p_new_roles, moved_from: [] }, error: null,
  }))
})

describe('linkEmployeeByGuardCode', () => {
  it('matches the claimed code case-insensitively, like the page that offered the Link button (was "No employee found")', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'gc-001')
    expect(res).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    expect(rpcArgs()).toMatchObject({ p_employee_id: 'e1', p_slot: 'primary', p_expect: { guard_code: 'GC-001' } })
  })

  it('treats % and _ in the typed code literally (a wildcard must not link someone else)', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-%')
    expect(res).toEqual({ error: 'No employee found with guard code "GC-%".' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // PostgREST turns `*` into `%` inside ilike, which the % / _ escape does not cover: GC-00* resolved to the one employee whose code is GC-001.
  it('does not let a * in the typed code stand in for other characters (GC-00* is not GC-001)', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-00*')
    expect(res).toEqual({ error: 'No employee found with guard code "GC-00*".' })
    expect(db.rpc).not.toHaveBeenCalled()
    expect(await previewLinkByGuardCode('u1', 'GC-00*')).toEqual({ error: 'No employee found with guard code "GC-00*".' })
  })

  // Case-variant twins are ambiguous by code alone; the employee profile knows which one it is on and must still be able to link.
  it('links the employee the profile is on when two employees share the code in different case', async () => {
    db.employees = [employee(), employee({ id: 'e2', guard_code: 'gc-001' })]
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e2')
    expect(res).toMatchObject({ ok: true, data: { outcome: 'linked' } })
    expect(rpcArgs()).toMatchObject({ p_employee_id: 'e2', p_expect: { guard_code: 'gc-001' } })
  })

  // The employee id survives a role change, so an id check alone lets a link grant roles the admin was never shown.
  it('calls nothing when the roles or slot the link would now grant differ from what the admin confirmed', async () => {
    db.employees = [employee({ position: 'Supervisor', employee_type: 'supervisor' })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual(CONFIRM_AGAIN)
    db.employees = [employee({ user_id: 'u0' })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // A confirmation is browser input: a forged one asking for more roles must be refused, and the roles sent to the
  // database step are always the ones the server computed.
  it('a tampered confirmation is denied, and the database step only ever gets the roles the server computed', async () => {
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ newRoles: ['guard', 'super_admin'] }))).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(rpcArgs().p_new_roles).toEqual(['guard'])
  })

  // A role hand-added to the account after the preview would be silently stripped by the link.
  it('refuses when the account gained a role the admin was not shown it would lose', async () => {
    db.profiles = [profile({ roles: ['guard', 'supervisor'] })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // #2495: the login sits on another employee now; linking takes it off them, which the admin must have been told.
  it('refuses when the link would take the login off an employee the confirmation did not name', async () => {
    db.employees = [employee({ id: 'e0', guard_code: 'GC-000', user_id: 'u1', full_name: 'Old Holder' }), employee()]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ movedFromIds: ['e0'] }))
    expect(res).toMatchObject({ ok: true, data: { outcome: 'linked' } })
    expect(rpcArgs()).toMatchObject({ p_employee_id: 'e1', p_expect: { holder_ids: ['e0'] } })
  })

  // R5-B1: the dialog shows "Also sets position: Supervisor"; a roster title added before the confirm changed the written position
  // to "Detachment Commander" (same role class, so the role check passed) without the admin seeing it.
  it('refuses when the position or employment type the link fills in differs from what the admin was shown', async () => {
    db.employees = [employee({ employee_type: 'supervisor', position: null })]
    const shown = confirmed({ newRoles: ['guard', 'supervisor'], removedRoles: [], sets: { position: 'Supervisor' } })
    db.roster = [{ employee_id: 'e1', position: 'Detachment Commander' }]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', shown)).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
    db.roster = []
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', shown)).toMatchObject({ ok: true, data: { outcome: 'linked' } })
    expect(rpcArgs().p_patch).toMatchObject({ position: 'Supervisor' })
  })

  it('links when the confirmed removed roles match in a different order', async () => {
    db.profiles = [profile({ roles: ['sa', 'supervisor', 'guard'] })]
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ removedRoles: ['supervisor', 'sa'] }))
    expect(res).toMatchObject({ ok: true, data: { outcome: 'linked' } })
  })

  it('links when the confirmed roles and slot still match', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(res).toMatchObject({ ok: true, data: { outcome: 'linked' } })
  })

  // The database step answers `changed` when anything it was told moved under its lock: fixed text, nothing claimed as done.
  it('reports a change found by the database step as "confirm again"', async () => {
    db.rpc.mockResolvedValue({ data: { status: 'changed', detail: 'user_id' }, error: null })
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual({
      error: 'This account or employee changed while you were linking — close and confirm again.',
    })
  })

  // authorizeUserEdit redirects to /login when the session is gone: that must navigate, not print "NEXT_REDIRECT" as an error.
  it('lets the sign-in redirect propagate from the link and the preview', async () => {
    db.redirect = true
    await expect(linkEmployeeByGuardCode('u1', 'GC-001')).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
    await expect(previewLinkByGuardCode('u1', 'GC-001')).rejects.toMatchObject({ digest: expect.stringMatching(/^NEXT_REDIRECT/) })
  })

  it('refuses when several employees share the code, calling nothing', async () => {
    db.employees = [employee(), employee({ id: 'e2', guard_code: 'gc-001' })]
    const res = await linkEmployeeByGuardCode('u1', 'GC-001')
    expect(res).toEqual({ error: 'Several employees share this code — link from the employee profile.' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('calls nothing when the code now belongs to another employee than the one the admin confirmed', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'someone-else')
    expect(res).toEqual({ error: 'The employee for this code changed — close and confirm again.' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('links when the confirmed employee is still the one the code resolves to', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1')
    expect(res).toMatchObject({ ok: true, data: { outcome: 'linked' } })
  })

  it('stops before the database step when the target profile cannot be read', async () => {
    db.profileReadError = 'boom'
    expect(await linkEmployeeByGuardCode('u1', 'GC-001')).toEqual({ error: "Couldn't read this account — try again." })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('stops before the database step when the target profile row does not exist', async () => {
    db.profiles = []
    expect(await linkEmployeeByGuardCode('u1', 'GC-001')).toEqual({ error: 'Account no longer exists. Refresh the page.' })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('reports already_linked (not linked) when the account is already on the employee, and calls nothing', async () => {
    db.employees = [employee({ user_id: 'u1' })]
    const res = await linkEmployeeByGuardCode('u1', 'GC-001')
    expect(res).toEqual({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('puts a second account in the alias slot and returns the roles it now holds, keeping admin-tier roles', async () => {
    db.employees = [employee({ user_id: 'u0' })]
    db.profiles = [profile({ roles: ['super_admin', 'supervisor'] })]
    const res = await linkEmployeeByGuardCode('u1', 'GC-001')
    expect(rpcArgs()).toMatchObject({ p_slot: 'alias', p_expect: { user_id: 'u0' } })
    expect(res).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard', 'super_admin'] } })
  })

  it('makes no per-table writes', async () => {
    db.employees = [employee({ id: 'e0', guard_code: 'GC-000', user_id: 'u1' }), employee()]
    await linkEmployeeByGuardCode('u1', 'GC-001')
    expect(db.rpc).toHaveBeenCalledTimes(1)
    expect(db.writes).toEqual([])
  })
})

describe('previewLinkByGuardCode', () => {
  it('returns the employee, the self-reported name and the same outcome the link would apply, calling nothing', async () => {
    db.profiles = [profile({ roles: ['guard', 'supervisor', 'sa'] })]
    const res = await previewLinkByGuardCode('u1', 'gc-001')
    expect(res).toMatchObject({
      ok: true,
      data: {
        employee: { id: 'e1', full_name: 'Test Guard' },
        selfReportedName: 'Tess Guardian',
        outcome: { kind: 'link', slot: 'primary', newRoles: ['guard'], removedRoles: ['supervisor', 'sa'], movedFrom: [] },
      },
    })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // #2495: the admin is told, before confirming, that the login leaves the employee it is on now.
  it('names every other employee the login is on now (primary or second login)', async () => {
    db.employees = [
      employee({ id: 'e0', guard_code: 'GC-000', user_id: 'u1', full_name: 'Old Holder' }),
      employee({ id: 'e9', guard_code: 'GC-009', user_id: 'u7', linked_user_ids: ['u1'], full_name: 'Alias Holder' }),
      employee(),
    ]
    const res = await previewLinkByGuardCode('u1', 'GC-001')
    expect(res).toMatchObject({ ok: true, data: { outcome: { kind: 'link' } } })
    const moved = 'ok' in res && res.data.outcome.kind === 'link' ? res.data.outcome.movedFrom : []
    expect([...moved].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'e0', fullName: 'Old Holder' },
      { id: 'e9', fullName: 'Alias Holder' },
    ])
  })

  it('reports an offboarded employee as blocked', async () => {
    db.employees = [employee({ status: 'resigned' })]
    const res = await previewLinkByGuardCode('u1', 'GC-001')
    expect(res).toMatchObject({ ok: true, data: { outcome: { kind: 'blocked_inactive', status: 'resigned' } } })
  })

  it('is gated like the link: a caller who may not edit this user gets an error and no data', async () => {
    db.denied = true
    const res = await previewLinkByGuardCode('u1', 'GC-001')
    expect(res).toEqual({ error: 'Forbidden' })
  })

  it('errors on no match and on an ambiguous code', async () => {
    expect(await previewLinkByGuardCode('u1', 'nope')).toEqual({ error: 'No employee found with guard code "nope".' })
    db.employees = [employee(), employee({ id: 'e2' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toEqual({
      error: 'Several employees share this code — link from the employee profile.',
    })
  })

  // The employee profile is the one place that can link a shared code: its dialog must preview the employee it sits on, not dead-end on the ambiguity.
  it('previews the expected employee when case-variant employees share the code', async () => {
    db.employees = [employee(), employee({ id: 'e2', guard_code: 'gc-001' })]
    const res = await previewLinkByGuardCode('u1', 'GC-001', 'e1')
    expect(res).toMatchObject({ ok: true, data: { employee: { id: 'e1' }, outcome: { kind: 'link' } } })
  })
})

// Catches (#3351 R1-B4): two admins holding stale NAME suggestions for the same employee; after the first link, the second confirmed a namesake's
// account as an additional login on a name match alone. A name-matched link may add a first login, never a second; a code match keeps today's rule.
describe('a link started from a name-only suggestion', () => {
  const NAME_TAKEN = { error: expect.stringContaining('Employee link') }

  it('is refused (preview and link) when the employee already has a login, and writes nothing', async () => {
    db.employees = [employee({ user_id: 'u-other' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001', 'e1', true)).toEqual(NAME_TAKEN)
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ slot: 'additional' }), null, true)).toEqual(NAME_TAKEN)
    db.employees = [employee({ linked_user_ids: ['u-other'] })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed(), null, true)).toEqual(NAME_TAKEN)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // Catches (#3360 R1-B1): an admin deactivates the Pending account, then another admin confirms the stale name suggestion; the link passed the
  // inactive status on as the expected one and the database step set the account active again.
  it('is refused (preview and link) when the account is no longer pending, and writes nothing', async () => {
    db.profiles = [profile({ status: 'inactive' })]
    const NOT_PENDING = { error: expect.stringContaining('no longer pending') }
    expect(await previewLinkByGuardCode('u1', 'GC-001', 'e1', true)).toEqual(NOT_PENDING)
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed(), null, true)).toEqual(NOT_PENDING)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // Catches (#3360 R2-B1): a retry (or a second admin) confirming a name link that already succeeded; the account is active by now, so the not-pending
  // refusal answered "refresh the page" instead of the idempotent already-linked success.
  it('answers a retry of a name link that already succeeded with the already-linked success, writing nothing', async () => {
    db.employees = [employee({ user_id: 'u1' })]
    db.profiles = [profile({ status: 'active' })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed(), null, true)).toEqual({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('still links an employee with no login (allow), and a code-matched link keeps its second-login behaviour', async () => {
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed(), null, true)).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    db.employees = [employee({ user_id: 'u-other' })]
    expect('ok' in (await previewLinkByGuardCode('u1', 'GC-001', 'e1'))).toBe(true)
  })
})

// The contact-number replace: a link may swap the employee's number for the one the account typed, only when the admin ticked it AND the
// stored numbers really differ. Failures caught: a browser flag overwriting an equal/blank number, a replace over a number another admin
// edited after this admin looked, and a ticked box that silently never reaches the database step.
describe('replacing the contact number on link', () => {
  beforeEach(() => {
    db.profiles = [profile({ contact_number: '0900 002 0002' })]
    db.empContact = '09000010001'
  })

  it('sends the replace (typed number) and the number the admin saw only when the box was ticked and the numbers differ', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(res).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    expect(rpcArgs().p_patch).toMatchObject({ replace_contact_number: '0900 002 0002' })
    expect(rpcArgs().p_expect).toMatchObject({ contact_number: '09000010001' })
  })

  it('a box that was never offered (no contactOffer) never replaces: no replace key, no seen number, the occupied number is not carried', async () => {
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
    expect(rpcArgs().p_patch).not.toHaveProperty('contact_number')
    expect(rpcArgs().p_expect).not.toHaveProperty('contact_number')
  })

  it('refuses a replace flag when the numbers do not differ on the server (no client trust), writing nothing', async () => {
    db.empContact = '+63 900 002 0002' // the same number as the typed 0900 002 0002
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('+63 900 002 0002') }))).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('refuses when the number on file is no longer the one the admin saw, writing nothing', async () => {
    db.empContact = '09000010099'
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(res).toEqual({ error: "The contact number on this employee's record changed — close and confirm again." })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('reports the database step\'s stale-number refusal with the same fixed sentence', async () => {
    db.rpc.mockResolvedValue({ data: { status: 'changed', detail: 'contact_number' }, error: null })
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(res).toEqual({ error: "The contact number on this employee's record changed — close and confirm again." })
  })

  it('still fills a blank number on file from the typed one (blank-fill unchanged, no replace key)', async () => {
    db.empContact = null
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(rpcArgs().p_patch).toMatchObject({ contact_number: '0900 002 0002' })
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
  })

  it('the preview offers the replace (both full numbers) only when they differ and the link would proceed', async () => {
    const differs = await previewLinkByGuardCode('u1', 'GC-001')
    expect(differs).toMatchObject({ ok: true, data: { contactUpdate: { typed: '0900 002 0002', onFile: '09000010001' } } })
    db.empContact = '09000020002'
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: null } })
    db.empContact = null
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: null } })
  })

  // R1-B4: a stored number ending in a tab/newline. JS trim strips it, Postgres one-argument btrim does not, so the number the database
  // step is told to expect must be the stored value as read, or every retry answers "changed" over a number nobody changed.
  it('sends the stored number exactly as read (trailing tab/newline kept) as the number the database step must find', async () => {
    db.empContact = '09000010001\t\n'
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(res).toMatchObject({ ok: true })
    expect(rpcArgs().p_expect).toMatchObject({ contact_number: '09000010001\t\n' })
  })

  // R1-B1: an admin classified read-only on Human Resources cannot edit an employee's contact number on the employee form; the link must not
  // become a way around that. The link itself still works for them (blank-fill is unchanged).
  it('an admin without Human Resources edit: no offer in the preview, a forged replace refused, the link itself unaffected', async () => {
    db.hrEdit = false
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: null } })
    const forged = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(forged).toEqual({ error: "Your access doesn't let you change an employee's contact number — untick the box, or ask an admin who can." })
    expect(db.rpc).not.toHaveBeenCalled()
    const plain = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(plain).toMatchObject({ ok: true })
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
  })

  // R1-B5: profile-setup accepts any non-blank number; a junk "1" must not get a pre-ticked box over a working number.
  it('an implausible typed number: no offer in the preview, a forged replace refused, the link unaffected', async () => {
    db.profiles = [profile({ contact_number: '1' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: null } })
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: { ...offer('09000010001'), typed: '1' } }))).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toMatchObject({ ok: true })
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
  })

  // R2-B2: isValidPhPhone strips non-digits, so text with letters but seven digits passed and the whole phrase would be stored as the number.
  it('a typed value with letters ("employee ID 1234567"): no offer in the preview, a forged replace refused, the link unaffected', async () => {
    db.profiles = [profile({ contact_number: 'employee ID 1234567' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: null } })
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: { ...offer('09000010001'), typed: 'employee ID 1234567' } }))).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toMatchObject({ ok: true })
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
  })

  // R3-B3: lib/detachments/phone.ts supports dot separators, so a typed "0900.001.0002" is a real number; the character check must not drop its offer.
  it('a dotted typed number ("0900.002.0002") still gets the offer, and the link carries it as typed', async () => {
    db.profiles = [profile({ contact_number: '0900.002.0002' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { contactUpdate: { typed: '0900.002.0002', onFile: '09000010001' } } })
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: { ...offer('09000010001'), typed: '0900.002.0002' } }))
    expect(rpcArgs().p_patch).toMatchObject({ replace_contact_number: '0900.002.0002' })
  })

  // R1-B2: the admin saw an old number and unticked the box; HR cleared it before confirming. The link must not fill the blank with the
  // number the admin declined (blank-fill is for a number that was ALREADY blank when previewed).
  it.each([true, false])('the number on file went blank after the preview (box ticked: %s): refused, nothing written', async (replace) => {
    db.empContact = null
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001', replace) })))
      .toEqual({ error: "The contact number on this employee's record changed — close and confirm again." })
    expect(db.rpc).not.toHaveBeenCalled()
  })

  it('an unticked offer over an unchanged number links, never replaces, and still has the database step re-check both numbers', async () => {
    const res = await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001', false) }))
    expect(res).toMatchObject({ ok: true })
    expect(rpcArgs().p_patch).not.toHaveProperty('replace_contact_number')
    expect(rpcArgs().p_patch).not.toHaveProperty('contact_number')
    expect(rpcArgs().p_expect).toMatchObject({ contact_number: '09000010001', profile_contact_number: '0900 002 0002' })
  })

  // R1-B3: an admin edited the profile's number (no change to profile_form_submitted_at) after this admin looked: the replace must not
  // write a number nobody saw; the database step is told the number to find on the profile.
  it('the account\'s number was edited after the preview: refused, nothing written; else the seen number is what the database step checks', async () => {
    db.profiles = [profile({ contact_number: '0900 003 0003' })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') })))
      .toEqual({ error: "The contact number this account typed changed — close and confirm again." })
    expect(db.rpc).not.toHaveBeenCalled()
    db.profiles = [profile({ contact_number: '0900 002 0002' })]
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') }))
    expect(rpcArgs().p_expect).toMatchObject({ profile_contact_number: '0900 002 0002' })
    expect(rpcArgs().p_patch).toMatchObject({ replace_contact_number: '0900 002 0002' })
  })

  it('reports the database step\'s stale profile-number refusal with its own fixed sentence', async () => {
    db.rpc.mockResolvedValue({ data: { status: 'changed', detail: 'profile_contact_number' }, error: null })
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed({ contactOffer: offer('09000010001') })))
      .toEqual({ error: "The contact number this account typed changed — close and confirm again." })
  })
})

describe('the confirmation is bound to the logins it showed', () => {
  // Failure caught: a login is added or removed after the admin read the pop-up, and the link goes ahead on the old picture.
  it('refuses when links_version moved, or the confirmation carries none', async () => {
    db.employees = [employee({ links_version: 4 })]
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())).toEqual(CONFIRM_AGAIN)
    const without = { ...confirmed(), linksVersion: undefined } as unknown as LinkConfirmation
    expect(await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', without)).toEqual(CONFIRM_AGAIN)
    expect(db.rpc).not.toHaveBeenCalled()
  })

  // Failure caught (R1-B1): an e-mail or login edit lands after the app's check; without the seen version in p_expect the locked database
  // step cannot refuse the stale confirmation.
  it('hands the version the admin saw to the database step, and none without a confirmation', async () => {
    await linkEmployeeByGuardCode('u1', 'GC-001', 'e1', confirmed())
    expect(rpcArgs().p_expect).toMatchObject({ links_version: 3 })
    await linkEmployeeByGuardCode('u1', 'GC-001')
    expect(rpcArgs().p_expect).not.toHaveProperty('links_version')
  })
})

describe('previewLinkByGuardCode details', () => {
  // Failure caught: the record's contact number reaching the browser of an admin who may not edit it.
  it('gives an admin without HR edit rights the contact verdict and no number', async () => {
    db.hrEdit = false
    db.empContact = '0900 001 0001'
    db.profiles = [profile({ contact_number: '0900 002 0002' })]
    const res = await previewLinkByGuardCode('u1', 'GC-001')
    expect(res).toMatchObject({ ok: true, data: { contactUpdate: null, linksVersion: 3, details: { contact: 'differs' } } })
    expect(JSON.stringify(res)).not.toContain('0900 001 0001')
  })

  // Failure caught: a match by name alone, confirmed against "not on record", although the account has the name the suggestion was made from.
  it('compares the name on the account only when the sign-up typed none', async () => {
    db.profiles = [profile({ first_name: null, last_name: null, full_name: 'Test Guard' })]
    expect(await previewLinkByGuardCode('u1', 'GC-001')).toMatchObject({ ok: true, data: { selfReportedName: null, accountName: 'Test Guard', details: { name: 'same' } } })
    db.profiles = [profile({ first_name: 'Tess', last_name: null, full_name: 'Test Guard' })]
    const typed = await previewLinkByGuardCode('u1', 'GC-001')
    expect(typed).toMatchObject({ ok: true, data: { selfReportedName: 'Tess', details: { name: 'differs' } } })
    expect(typed).not.toHaveProperty('data.accountName')
  })

  // Failure caught: another employee's logins shown, a deleted login silently dropped, or a failed read shown as "no logins".
  it('lists the logins of the employee the link would use, counts missing ones, and says when the read failed', async () => {
    db.employees = [employee({ user_id: 'u9', linked_user_ids: ['u9', 'gone'] })]
    db.profiles = [profile(), profile({ id: 'u9', email: 'other+synthetic@example.com', status: 'active', last_seen_at: null })]
    const res = await previewLinkByGuardCode('u1', 'GC-001')
    expect(res).toMatchObject({ ok: true, data: { details: { logins: { rows: [{ id: 'u9', email: 'other+synthetic@example.com', accountStatus: 'active' }], missing: 1 } } } })
  })
})

// "Link and next" links without the admin opening each person, so the server takes only the plain case.
describe('queue mode ("Link and next")', () => {
  const STAMP = '2026-11-01T00:00:00Z'
  const waiting = (extra: Row = {}): Row => profile({ profile_form_submitted_at: STAMP, guard_code_input: ' gc-001 ', ...extra })
  const queueLink = () => linkEmployeeByGuardCode('u1', 'GC-001', 'e1', undefined, (db.profiles[0].profile_form_submitted_at as string | null) ?? null, false, true)
  const queuePreview = () => previewLinkByGuardCode('u1', 'GC-001', 'e1', false, true)

  beforeEach(() => { db.profiles = [waiting()] })

  it('links the plain case, comparing the claimed code trimmed and without case', async () => {
    expect(await queueLink()).toMatchObject({ ok: true, data: { outcome: 'linked' } })
    expect(db.rpc).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a list read minutes ago moving a login off another employee, re-activating a switched-off account, linking a code
  // the person did not claim, or picking one of two employees who share it, all without anyone looking.
  it.each<[string, () => void, string]>([
    ['is no longer pending', () => { db.profiles = [waiting({ status: 'inactive' })] }, 'the account is no longer pending'],
    ['is held by another employee', () => { db.employees = [employee(), employee({ id: 'e9', guard_code: 'GC-009', linked_user_ids: ['u1'] })] }, 'this login is already linked to another employee'],
    ['claims a code two employees share', () => { db.employees = [employee(), employee({ id: 'e2', guard_code: 'gc-001' })] }, 'several employees share this guard code'],
    ['signed up with another code', () => { db.profiles = [waiting({ guard_code_input: 'GC-002' })] }, 'this is not the guard code they signed up with'],
    ['never sent the form', () => { db.profiles = [waiting({ profile_form_submitted_at: null })] }, 'they have not sent in the sign-up form'],
  ])('refuses an account that %s, in the preview and the link, and writes nothing', async (_name, arrange, reason) => {
    arrange()
    const refusal = { error: `This person needs an individual look: ${reason}. Skip them and link them from the list.` }
    expect(await queuePreview()).toEqual(refusal)
    expect(await queueLink()).toEqual(refusal)
    expect(db.rpc).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
    // the single link behaves as before for the same account
    const single = await previewLinkByGuardCode('u1', 'GC-001', 'e1')
    expect(single).toMatchObject({ ok: true })
  })

  // Failure caught: the re-read after a lost response refusing a link that did land, because the account is active by then.
  it('answers "already linked" for an account already on this employee', async () => {
    db.profiles = [waiting({ status: 'active' })]
    db.employees = [employee({ user_id: 'u1' })]
    expect(await queuePreview()).toMatchObject({ ok: true, data: { outcome: { kind: 'already_linked' } } })
    expect(await queueLink()).toMatchObject({ ok: true, data: { outcome: 'already_linked' } })
    expect(db.rpc).not.toHaveBeenCalled()
  })
})
