// updateSASoundoff / deleteSASoundoff vs a submitted payroll period (SA payroll
// PR 1): a non-admin may not edit or Trash a sound-off inside a period they
// already submitted; an unreadable window refuses too (fail closed). FU-2: an ADMIN
// edit is refused inside any settled (submitted or decided) window. Since the sound-off guards the Edit's
// settled check runs UNDER the per-SA lock inside edit_sa_soundoff_guarded (self: Manila period; admin tier: padded
// windows) and comes back as submitted_window; the action itself no longer pre-checks, so the RPC reply is what is scripted here.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
const loadSubmittedWindows = vi.hoisted(() => vi.fn())
const hasAdminClient = vi.hoisted(() => vi.fn(() => true))
const softDeleteSoundoffs = vi.hoisted(() => vi.fn())
const settledPeriodsForInstants = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const loadOwn = vi.hoisted(() => vi.fn())
const prepare = vi.hoisted(() => vi.fn())
const adminGate = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient, createAdminClient: () => ({ rpc }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: adminGate }))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()), loadOwnEmployeeIds: loadOwn }))
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: prepare }))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'sa1',
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs }))
vi.mock('@/lib/sa-payroll/corrections/settled-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/settled-window')>()),
  settledPeriodsForInstants,
}))
vi.mock('@/lib/sa-payroll/submitted-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submitted-window')>()),
  loadSubmittedWindows,
}))

import { updateSASoundoff, deleteSASoundoff } from '../actions'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'
import { ownSubmittedChangeMessage, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

const RECORD = { id: 'r1', submitted_by: 'u1', status: 'on_duty', sa_id: 'sa1', type: 'start', submitted_at: '2026-05-10T03:00:00Z' }
const SUBMITTED = [{ saId: 'sa1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }]

function setup(roles: string[], record: Record<string, unknown> = RECORD) {
  fake = fakeSupabase({
    tables: {
      sa_soundoffs: { select: { data: record }, update: { error: null } },
      profiles: { select: { data: { roles, status: 'active' } } },
    },
  })
}
function editForm() {
  const fd = new FormData()
  fd.set('id', 'r1')
  fd.set('entry_type', 'start')
  fd.set('shift', 'DS')
  fd.set('version', 'v-1')
  return fd
}
const updates = () => fake.calls.filter((c) => c.table === 'sa_soundoffs' && c.op === 'update')

const SETTLED_REPLY = { data: { status: 'submitted_window', periods: ['0926'] }, error: null }
beforeEach(() => {
  rpc.mockReset().mockResolvedValue({ data: { status: 'edited', windows: [], before: {}, after: {} }, error: null })
  loadOwn.mockReset().mockResolvedValue({ ok: true, ids: new Set(['sa1']) })
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp', ts: ['2026-05-10T03:00:00Z'] })
  adminGate.mockReset().mockResolvedValue({ ok: true, access: { userId: 'u1', isAdmin: true } })
  loadSubmittedWindows.mockReset()
  settledPeriodsForInstants.mockReset().mockResolvedValue({ ok: true, codes: [] })
  hasAdminClient.mockReset().mockReturnValue(true)
  softDeleteSoundoffs.mockReset()
})

describe('updateSASoundoff — submitted payroll period', () => {
  it('refuses an SA editing a sound-off inside a submitted window (the RPC reply under the lock), with the own-record copy (Withdraw submission); nothing is written', async () => {
    setup([])
    rpc.mockResolvedValue(SETTLED_REPLY)
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: ownSubmittedChangeMessage('0926') })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(updates()).toHaveLength(0)
  })

  it('the action no longer pre-checks windows itself: neither window helper is consulted for an SA', async () => {
    setup([])
    await expect(updateSASoundoff({}, editForm())).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(settledPeriodsForInstants).not.toHaveBeenCalled()
    expect(loadSubmittedWindows).not.toHaveBeenCalled()
  })

  it('an unreadable canonical window set refuses with the engine read\'s fixed copy, and the RPC is never called', async () => {
    setup([])
    prepare.mockResolvedValue({ ok: false, reason: 'read_failed', error: SUBMITTED_WINDOW_UNKNOWN })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
    expect(updates()).toHaveLength(0)
  })

  it('no service-role client configured refuses (cannot check), and writes nothing', async () => {
    setup([])
    hasAdminClient.mockReturnValue(false)
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
    expect(updates()).toHaveLength(0)
  })

  it('a record with no sa_id refuses a non-admin (cannot attribute it to an SA), and writes nothing', async () => {
    setup([], { ...RECORD, sa_id: null })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
    expect(updates()).toHaveLength(0)
  })

  it('a record with no submitted_at refuses a non-admin (cannot place it in a period)', async () => {
    setup([], { ...RECORD, submitted_at: null })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an SA whose sound-off is outside every submitted window edits normally (one RPC, no session UPDATE)', async () => {
    setup([])
    await expect(updateSASoundoff({}, editForm())).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(updates()).toHaveLength(0)
  })
})

describe('deleteSASoundoff — payroll_submitted refusal', () => {
  it('redirects to the sound-off page with ?blocked=payroll_submitted, never throws an Error', async () => {
    softDeleteSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_submitted', error: 'x' })
    const err = await deleteSASoundoff('abc').catch((e) => e)
    expect(err).toMatchObject({
      message: 'NEXT_REDIRECT',
      digest: 'NEXT_REDIRECT;/dashboard/reports/securityassistant/soundoff/abc?blocked=payroll_submitted',
    })
  })

  it('an admin refusal carries the settled period codes on the redirect (the page renders 4a\'s copy from them)', async () => {
    softDeleteSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_submitted', error: 'x', periods: ['0926', '0927'] })
    const err = await deleteSASoundoff('abc').catch((e) => e)
    expect(err).toMatchObject({
      digest: 'NEXT_REDIRECT;/dashboard/reports/securityassistant/soundoff/abc?blocked=payroll_submitted&periods=0926%2C0927',
    })
  })

  it('an admin conflict / unconfirmed Trash redirects to ?blocked=trash_failed (a thrown Error would be redacted in production)', async () => {
    softDeleteSoundoffs.mockResolvedValue({ ok: false, code: 'trash_failed', error: 'Sound-offs changed' })
    const err = await deleteSASoundoff('abc').catch((e) => e)
    expect(err).toMatchObject({ digest: 'NEXT_REDIRECT;/dashboard/reports/securityassistant/soundoff/abc?blocked=trash_failed' })
  })

  it('any other refusal still throws its message', async () => {
    softDeleteSoundoffs.mockResolvedValue({ ok: false, error: 'Not signed in.' })
    await expect(deleteSASoundoff('abc')).rejects.toThrow('Not signed in.')
  })

  it('an unknown-window refusal redirects to ?blocked=payroll_unknown (a thrown Error would be redacted in production)', async () => {
    softDeleteSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_unknown', error: SUBMITTED_WINDOW_UNKNOWN })
    const err = await deleteSASoundoff('abc').catch((e) => e)
    expect(err).toMatchObject({
      message: 'NEXT_REDIRECT',
      digest: 'NEXT_REDIRECT;/dashboard/reports/securityassistant/soundoff/abc?blocked=payroll_unknown',
    })
  })
})

describe('updateSASoundoff — admin edit inside a settled period (FU-2)', () => {
  it('REFUSES an admin edit in a settled window (the RPC applies the padded rule for the admin tier) with the period copy; nothing is written', async () => {
    setup(['admin'], { ...RECORD, submitted_by: 'someone-else' })
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    rpc.mockResolvedValue(SETTLED_REPLY)
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: settledPeriodMessage('0926') })
    expect(adminGate).toHaveBeenCalledWith('reports-sa', expect.any(String))
    expect(updates()).toHaveLength(0)
  })

  it('allows an admin edit in an open period', async () => {
    setup(['admin'], { ...RECORD, submitted_by: 'someone-else' })
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    await expect(updateSASoundoff({}, editForm())).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(updates()).toHaveLength(0)
  })

  it('FAIL CLOSED: no service-role client, or a record with no sa_id / submitted_at, refuses an admin too', async () => {
    setup(['admin'], { ...RECORD, submitted_by: 'someone-else' })
    hasAdminClient.mockReturnValue(false)
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    hasAdminClient.mockReturnValue(true)
    setup(['admin'], { ...RECORD, sa_id: null })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    setup(['admin'], { ...RECORD, submitted_at: null })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
    expect(updates()).toHaveLength(0)
  })
})

// The admin tier is isAdminRole (admin | super_admin | department_manager): a profile with ONLY
// department_manager / super_admin (no injected legacy 'admin') may edit another SA's sound-off in an
// open period, and is refused in a settled one exactly like an admin.
describe('updateSASoundoff — admin tier without the legacy admin role', () => {
  it.each([
    ['department_manager only', ['department_manager']],
    ['super_admin only', ['super_admin']],
  ])('%s: edits another SA\'s sound-off in an open period, refused in a settled one', async (_n, roles) => {
    setup(roles, { ...RECORD, submitted_by: 'someone-else' })
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    await expect(updateSASoundoff({}, editForm())).rejects.toMatchObject({
      digest: expect.stringContaining('flash=saved'),
    })
    expect(rpc).toHaveBeenCalledTimes(1)

    rpc.mockResolvedValue(SETTLED_REPLY)
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: expect.stringMatching(/already submitted/) })
    expect(updates()).toHaveLength(0)
  })

  it('a supervisor who is not the SA is refused (not an admin, not the record\'s own login), even as the submitter', async () => {
    setup(['supervisor'], { ...RECORD, submitted_by: 'u1' })
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: 'You do not have permission to edit this sound-off.' })
    expect(rpc).not.toHaveBeenCalled()
    expect(updates()).toHaveLength(0)
  })
})
