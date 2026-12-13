import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// createEmployee is ONE call to hr_create_employee_v3 (which wraps hr_create_employee_v2; the allowlist and position CASE checked below live in v2's file): the database writes the employee and, when a detachment is set, the
// `new_guard` movement in the same transaction. The action used to write the movement itself afterwards and, when that second
// insert failed, landed on the profile with ?notice=movement_not_recorded (an employee with no entry movement).

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
  rpc: vi.fn(),
  claimed: vi.fn(),
  findByEmail: vi.fn(),
  movementInsert: vi.fn(),
  wxInsert: vi.fn(),
  appUpdate: vi.fn(),
  inserted: { id: 'emp-1', detachment_id: 'det-1', status: 'active' } as Record<string, unknown>,
}))

class Redirected extends Error {
  constructor(public readonly url: string) {
    super('NEXT_REDIRECT')
  }
}

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('next/navigation', () => ({
  // The real redirect() throws; mirror that so nothing after it runs.
  redirect: (url: string) => {
    m.redirect(url)
    throw new Redirected(url)
  },
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // The claim lookup is counted apart from m.rpc, which the tests below read as "the v3 call".
    rpc: async (fn: string, args: { p_row: unknown; p_override_reason: unknown; p_submission_id: unknown; p_application: unknown }) =>
      fn === 'hr_employee_create_submission_claimed' ? m.claimed(args) : m.rpc(fn, args),
    from: (table: string) => {
      if (table === 'employees') return { select: () => ({ ilike: () => ({ limit: async () => ({ data: [], error: null }) }) }) }
      if (table === 'guard_movement_reports') return { insert: (row: unknown) => m.movementInsert(row) }
      if (table === 'employee_work_experience') return { insert: async (row: unknown) => m.wxInsert(row) }
      if (table === 'website_applications') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: APP, experience: 'Five years as a mall guard', meta: {} }, error: null }) }) }),
          update: (meta: unknown) => ({ eq: async () => m.appUpdate(meta) }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }),
}))

vi.mock('@/lib/employees/pii-lookup', () => ({ findEmployeesByEmails: (...a: unknown[]) => m.findByEmail(...a) }))

import { POSITION_TO_TYPE } from '@/lib/employees'
import { createEmployee } from '../actions'

const APP = 'ab0ab0ab-0000-4000-8000-00000000000a'
const PROFILE = '/dashboard/admin/human-resources/employees/emp-1'
const MIGRATION = join(process.cwd(), 'supabase/migrations/20270128100000_hr_create_employee_v2.sql')

function form(submissionId?: string) {
  const fd = new FormData()
  if (submissionId !== undefined) fd.set('submission_id', submissionId)
  fd.set('first_name', 'Test')
  fd.set('last_name', 'Guard')
  fd.set('position', 'Security Guard')
  fd.set('force_create', 'on') // skip the duplicate lookup; not what this file tests
  return fd
}

async function run(submissionId?: string): Promise<unknown> {
  return createEmployee({}, form(submissionId)).then(
    () => null,
    (e: unknown) => e,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  m.inserted = { id: 'emp-1', detachment_id: 'det-1', status: 'active' }
  m.claimed.mockResolvedValue({ data: false, error: null })
  m.findByEmail.mockResolvedValue([])
  m.rpc.mockImplementation(async () => ({
    data: { status: 'committed', id: m.inserted.id, employee_status: m.inserted.status, detachment_id: m.inserted.detachment_id, movement_id: 'mv-1' },
    error: null,
  }))
})

describe('createEmployee atomic create', () => {
  it('calls hr_create_employee_v3 once, never writes the movement itself, and lands on the plain profile', async () => {
    const err = await run()
    expect(err).toBeInstanceOf(Redirected)
    expect((err as Redirected).url).toBe(PROFILE)
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc.mock.calls[0][0]).toBe('hr_create_employee_v3')
    // A second, separate movement write is the partial-create bug: employee saved, entry movement lost.
    expect(m.movementInsert).not.toHaveBeenCalled()
  })

  it('lands on the plain profile when no detachment is set (nothing to record)', async () => {
    m.inserted = { id: 'emp-1', detachment_id: null, status: 'active' }
    m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: null, movement_id: null }, error: null })
    const err = await run()
    expect((err as Redirected).url).toBe(PROFILE)
  })

  it('a store_closed conflict reply returns the fixed error, never redirects and writes no movement itself', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'conflict', reason: 'store_closed', detachment_id: 'det-1', detachment_name: 'Closed Store (Juan)', end_date: '2026-06-30' }, error: null })
    const result = await createEmployee({}, form())
    expect(result).toEqual({ error: 'That store is no longer open, so nothing was saved. Pick an open store.' })
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.movementInsert).not.toHaveBeenCalled()
  })

  // Failure: without `field` the form cannot put the clash under the Guard code input, so the admin reads a banner on another tab.
  it('a guard-code clash names the guard_code field next to the friendly text', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "employees_guard_code_unique" (Juan Dela Cruz)' } })
    const result = await createEmployee({}, form())
    expect(result).toEqual({ error: 'Guard code is already in use by another employee.', field: 'guard_code' })
    expect(m.redirect).not.toHaveBeenCalled()
  })

  it.each([
    ['42501', 'permission denied for function hr_create_employee_v3 (Juan Dela Cruz)', 'Could not save the employee. Please try again.'],
  ])('a %s error returns the friendly text, never redirects and never leaks the database text', async (code, message, friendly) => {
    m.rpc.mockResolvedValue({ data: null, error: { code, message } })
    const result = await createEmployee({}, form())
    expect(result).toEqual({ error: friendly })
    expect(m.redirect).not.toHaveBeenCalled()
    expect(m.movementInsert).not.toHaveBeenCalled()
  })
})

// Failure caught: the form's per-submission key never reaching the database (every double send commits a second employee), or a stale page without a key breaking every create.
describe('createEmployee submission key', () => {
  const KEY = '0f0f0f0f-1111-4222-8333-444444444444'
  const sentKey = () => (m.rpc.mock.calls[0][1] as { p_submission_id: unknown }).p_submission_id

  it('passes the form\'s submission id to hr_create_employee_v3', async () => {
    await run(KEY)
    expect(sentKey()).toBe(KEY)
  })

  it.each([[undefined], ['not-a-uuid'], ['']])('a missing or malformed id (%s) gets a server-generated UUID, and the create still goes through', async (bad) => {
    const err = await run(bad)
    expect(err).toBeInstanceOf(Redirected)
    expect(sentKey()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(sentKey()).not.toBe(bad)
  })

  it('a replayed reply (the first create answered again) still lands on that employee\'s profile', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: 'det-1', movement_id: 'mv-1', replayed: true }, error: null })
    const err = await run(KEY)
    expect((err as Redirected).url).toBe(PROFILE)
  })

  // Failure caught (R1-B5): the editor changed the form after a first save whose reply was lost, and the same key came back as success for the OLD data, so the edit was discarded silently.
  it('a submission_changed conflict is an error naming the saved record and where to edit it, never a redirect', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'conflict', reason: 'submission_changed', id: 'emp-1' }, error: null })
    const result = (await createEmployee({}, form(KEY))) as { error?: string }
    expect(result.error).toContain('already saved')
    expect(result.error).toContain('/dashboard/admin/human-resources/employees/emp-1')
    expect(m.redirect).not.toHaveBeenCalled()
  })

  // Failure caught (R1-B4): a delayed retry of a send whose employee was since deleted was shown a generic failure (or, before the claim survived the delete, created the person again).
  it('an employee_deleted conflict is a plain message that nothing was saved again, never a redirect', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'conflict', reason: 'employee_deleted' }, error: null })
    const result = (await createEmployee({}, form(KEY))) as { error?: string }
    expect(result.error).toContain('has since been deleted')
    expect(result.error).toContain('nothing was saved again')
    expect(m.redirect).not.toHaveBeenCalled()
  })

  // Failure caught (R2-B1): the first send's reply was lost after the database committed, so the retry (a replayed reply) skipped the import and still marked the application hired: the applicant's
  // work history was lost for good. The import now runs on a replay too; the unique key makes a second insert a 23505, which counts as imported.
  it('imports the application work experience on a first send AND on a replayed reply, keyed by the application', async () => {
    m.wxInsert.mockResolvedValue({ error: null })
    m.appUpdate.mockResolvedValue({ error: null })
    const fd = form(KEY)
    fd.set('from_application', APP)
    m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: 'det-1', movement_id: 'mv-1', replayed: true }, error: null })
    await createEmployee({}, fd).catch(() => null)
    expect(m.wxInsert).toHaveBeenCalledTimes(1)
    expect(m.wxInsert.mock.calls[0][0]).toMatchObject({ employee_id: 'emp-1', imported_from_application: APP })

    m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: 'det-1', movement_id: 'mv-1' }, error: null })
    await createEmployee({}, fd).catch(() => null)
    expect(m.wxInsert).toHaveBeenCalledTimes(2)
  })

  it('a 23505 from the import (the first send already inserted it) counts as imported; any other error leaves the import retryable', async () => {
    m.appUpdate.mockResolvedValue({ error: null })
    const fd = form(KEY)
    fd.set('from_application', APP)
    m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: 'det-1', movement_id: 'mv-1', replayed: true }, error: null })
    m.wxInsert.mockResolvedValue({ error: { code: '23505' } })
    await createEmployee({}, fd).catch(() => null)
    expect((m.appUpdate.mock.calls[0][0] as { meta: unknown }).meta).toMatchObject({ work_experience_imported: true })

    m.appUpdate.mockClear()
    m.wxInsert.mockResolvedValue({ error: { code: '42501' } })
    await createEmployee({}, fd).catch(() => null)
    expect((m.appUpdate.mock.calls[0][0] as { meta: unknown }).meta).not.toHaveProperty('work_experience_imported')
  })

  // Failure caught (R2-B2): the retry naming another application was answered with the first employee and then marked THAT application hired. The application rides into the database call (it is part of the claim).
  it('sends the form\'s application as p_application, or null when absent or not a uuid', async () => {
    const fd = form(KEY)
    fd.set('from_application', APP)
    await createEmployee({}, fd).catch(() => null)
    expect((m.rpc.mock.calls[0][1] as { p_application: unknown }).p_application).toBe(APP)
    m.rpc.mockClear()
    await run(KEY)
    expect((m.rpc.mock.calls[0][1] as { p_application: unknown }).p_application).toBeNull()
    m.rpc.mockClear()
    const bad = form(KEY)
    bad.set('from_application', 'not-a-uuid')
    await createEmployee({}, bad).catch(() => null)
    expect((m.rpc.mock.calls[0][1] as { p_application: unknown }).p_application).toBeNull()
  })

  // Failure caught (R3-B1): a hyphen-less uuid failed isUuid so the claim recorded NULL, but Postgres reads that spelling as a uuid, so the import and the hired stamp still hit that application.
  it('a non-canonical from_application sends p_application null and runs no application import or hired stamp', async () => {
    const fd = form(KEY)
    fd.set('from_application', APP.replaceAll('-', ''))
    await createEmployee({}, fd).catch(() => null)
    expect((m.rpc.mock.calls[0][1] as { p_application: unknown }).p_application).toBeNull()
    expect(m.wxInsert).not.toHaveBeenCalled()
    expect(m.appUpdate).not.toHaveBeenCalled()
  })
})

// Failure caught (#3486): the first send committed but its reply was lost; the resent form (same key, "create anyway" unticked, an email that now belongs to the employee it created) met the duplicate
// warning instead of v3's replay of the committed create, so the editor never saw the success they had earned.
describe('createEmployee resent form: duplicate pre-check order', () => {
  const KEY = '0f0f0f0f-1111-4222-8333-444444444444'
  const DUPE = [{ id: 'emp-1', full_name: 'Test Guard', employee_type: 'guard' }]
  const resend = (key: string | undefined = KEY, extra: Record<string, string> = {}) => {
    const fd = form(key)
    for (const [k, v] of Object.entries(extra)) fd.set(k, v)
    fd.delete('force_create')
    fd.set('email', 'resent.guard@example.invalid')
    return createEmployee({}, fd).then(
      (r) => r,
      (e: unknown) => e,
    )
  }
  const replayed = { data: { status: 'committed', id: 'emp-1', employee_status: 'active', detachment_id: null, movement_id: 'mv-1', replayed: true }, error: null }

  beforeEach(() => {
    m.findByEmail.mockResolvedValue(DUPE)
  })

  it('a claimed key skips the duplicate lookup and the closed-store check, lands on the replayed record, v3 called with the same key', async () => {
    m.claimed.mockResolvedValue({ data: true, error: null })
    m.rpc.mockResolvedValue(replayed)
    const err = await resend(KEY, { detachment_id: 'det-1', status: 'on_duty' })
    expect(err).toBeInstanceOf(Redirected)
    expect((err as Redirected).url).toBe(PROFILE)
    expect(m.claimed).toHaveBeenCalledWith({ p_submission_id: KEY })
    expect(m.findByEmail).not.toHaveBeenCalled()
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc.mock.calls[0][0]).toBe('hr_create_employee_v3')   // no gm_closed_store_conflict
    expect((m.rpc.mock.calls[0][1] as { p_submission_id: unknown }).p_submission_id).toBe(KEY)
  })

  // Failure caught: the first send committing between the claim lookup and the duplicate reads, so the resend returned the duplicate warning for its own employee.
  it('a claim that turns true after the first lookup (the first send committed meanwhile) is re-asked before the warning and replays instead', async () => {
    m.claimed.mockResolvedValueOnce({ data: false, error: null }).mockResolvedValueOnce({ data: true, error: null })
    m.rpc.mockResolvedValue(replayed)
    const err = await resend()
    expect(err).toBeInstanceOf(Redirected)
    expect((err as Redirected).url).toBe(PROFILE)
    expect(m.claimed).toHaveBeenCalledTimes(2)
    expect(m.rpc).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the first send committing between the claim lookup and the closed-store check (its store closed since), so the resend was refused with the closed-store error for its own saved employee.
  it('a claim that turns true after the closed-store check refused is re-asked before that error and replays instead', async () => {
    m.findByEmail.mockResolvedValue([])
    m.claimed.mockResolvedValueOnce({ data: false, error: null }).mockResolvedValueOnce({ data: true, error: null })
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'gm_closed_store_conflict' ? { data: { detachment_id: 'det-1', detachment_name: 'Closed Store', end_date: '2026-10-03' }, error: null } : replayed,
    )
    const err = await resend(KEY, { detachment_id: 'det-1', status: 'on_duty' })
    expect(err).toBeInstanceOf(Redirected)
    expect((err as Redirected).url).toBe(PROFILE)
    expect(m.claimed).toHaveBeenCalledTimes(2)
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual(['gm_closed_store_conflict', 'hr_create_employee_v3'])
  })

  it('an unclaimed key still gets the duplicate warning and never reaches v3', async () => {
    m.claimed.mockResolvedValue({ data: false, error: null })
    const res = (await resend()) as { error?: string }
    expect(res.error).toContain('already exists')
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['an error reply', { data: null, error: { code: '42501', message: 'x' } }],
    ['a rejected call', null],
  ])('a failed lookup (%s) falls back to the duplicate warning, never fails the save', async (_n, reply) => {
    if (reply) m.claimed.mockResolvedValue(reply)
    else m.claimed.mockRejectedValue(new Error('network'))
    const res = (await resend()) as { error?: string }
    expect(res.error).toContain('already exists')
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a form with no valid key is never looked up (a fresh fallback key cannot be claimed)', async () => {
    const res = (await resend('')) as { error?: string }
    expect(res.error).toContain('already exists')
    expect(m.claimed).not.toHaveBeenCalled()
  })
})

describe('hr_create_employee_v2 key allowlist', () => {
  // Catches: a new form field the database would refuse with 22023 (every create broken), or a database key the app no longer sends.
  it('the keys createEmployee sends in p_row equal the v_allowed list in the migration', async () => {
    await run()
    const sent = Object.keys((m.rpc.mock.calls[0][1] as { p_row: Record<string, unknown> }).p_row).sort()
    const sql = readFileSync(MIGRATION, 'utf8')
    const literal = /v_allowed\s+constant\s+text\[\]\s*:=\s*ARRAY\[([^\]]*)\]/.exec(sql)
    expect(literal, 'v_allowed literal not found in the migration').not.toBeNull()
    const allowed = [...literal![1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort()
    expect(sent).toEqual(allowed)
  })
})

describe('hr_create_employee_v2 employee_type mirror', () => {
  // Catches: a position added (or retyped) in POSITION_TO_TYPE that the database CASE does not know, so every create of that position is refused 22023
  // (or the CASE accepting a type the app would never derive, the HR-only "Security Guard as office" licence bypass).
  it('the WHEN/THEN pairs of the CASE in the migration equal POSITION_TO_TYPE exactly', () => {
    const sql = readFileSync(MIGRATION, 'utf8')
    const block = /v_type := CASE p_row->>'position'([\s\S]*?)\bEND;/.exec(sql)
    expect(block, 'the v_type CASE was not found in the migration').not.toBeNull()
    expect(block![1]).toMatch(/ELSE 'guard'\s*$/)
    const pairs = Object.fromEntries([...block![1].matchAll(/WHEN '([^']+)' THEN '([^']+)'/g)].map((x) => [x[1], x[2]]))
    expect(pairs).toEqual(POSITION_TO_TYPE)
    expect([...block![1].matchAll(/WHEN /g)]).toHaveLength(Object.keys(POSITION_TO_TYPE).length)
  })
})
