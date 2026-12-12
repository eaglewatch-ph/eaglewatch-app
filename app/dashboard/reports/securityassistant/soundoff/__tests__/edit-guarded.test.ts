// updateSASoundoff after the sound-off guards: who may edit (alias-aware own record / admin section gate [C7]), the duty-engine check
// (G3) BEFORE any write, and the single write path edit_sa_soundoff_guarded with a fixed-copy answer per RPC status. No session-client
// UPDATE of sa_soundoffs remains: every write is the service-role RPC.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'
import { guardedChangeRefusalMessage, ownSubmittedChangeMessage, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

let fake = fakeSupabase({ tables: {} })
const audit = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const adminGate = vi.hoisted(() => vi.fn())
const loadOwn = vi.hoisted(() => vi.fn())
const prepare = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const hasAdminClient = vi.hoisted(() => vi.fn(() => true))

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient, createAdminClient: () => ({ rpc }) }))
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({ requireUser: async () => ({ id: 'u1' }), findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: async () => 'sa1' }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: audit,
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: adminGate }))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()), loadOwnEmployeeIds: loadOwn }))
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: prepare }))

import { updateSASoundoff, submitSASoundoff } from '../actions'
import { OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'

const AT = '2026-05-10T03:00:00Z'
const RECORD = { id: 'r1', submitted_by: 'u1', status: 'on_duty', sa_id: 'sa1', type: 'start', submitted_at: AT, shift: 'DS', cities: ['Tarlac'] }

function setup(roles: string[], record: Record<string, unknown> | null = RECORD) {
  fake = fakeSupabase({ tables: { sa_soundoffs: { select: { data: record } }, profiles: { select: { data: { roles, status: 'active' } } } } })
}
function form(over: Record<string, string | null> = {}) {
  const fd = new FormData()
  const v: Record<string, string | null> = { id: 'r1', entry_type: 'end', shift: 'DS', version: 'v-1', ...over }
  for (const [k, val] of Object.entries(v)) if (val !== null) fd.set(k, val)
  fd.append('cities', 'Tarlac')
  return fd
}
const sessionWrites = () => fake.calls.filter((c) => c.table === 'sa_soundoffs' && c.op !== 'select')
const saved = (res: Promise<unknown>) => expect(res).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })

beforeEach(() => {
  audit.mockClear()
  rpc.mockReset().mockResolvedValue({ data: { status: 'edited', windows: [], before: {}, after: { status: 'on_duty', type: 'end', shift: 'DS', cities: ['Tarlac'] } }, error: null })
  adminGate.mockReset().mockResolvedValue({ ok: true, access: { userId: 'admin1', isAdmin: true } })
  loadOwn.mockReset().mockResolvedValue({ ok: true, ids: new Set(['sa1']) })
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp-1', ts: [AT] })
  hasAdminClient.mockReset().mockReturnValue(true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('updateSASoundoff — gates', () => {
  it('an SA editing their own record (primary or linked login, by employee id) reaches the RPC; no admin section gate', async () => {
    setup([])
    await saved(updateSASoundoff({}, form()))
    expect(adminGate).not.toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(sessionWrites()).toEqual([])
  })

  it('an alias login (the record is a LINKED employee row of the user) is own: the lookup, not submitted_by, decides', async () => {
    setup([], { ...RECORD, submitted_by: 'someone-else', sa_id: 'sa-alias' })
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-primary', 'sa-alias']) })
    await saved(updateSASoundoff({}, form()))
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it("someone else's record is refused for a non-admin (even when submitted_by is them): no engine read, no RPC", async () => {
    setup([])
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    expect(await updateSASoundoff({}, form())).toEqual({ error: 'You do not have permission to edit this sound-off.' })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('FAIL CLOSED: an own-record lookup failure refuses everyone, admins included', async () => {
    setup(['admin'])
    loadOwn.mockResolvedValue({ ok: false })
    expect(await updateSASoundoff({}, form())).toEqual({ error: OWN_LOOKUP_ERROR })
    expect(rpc).not.toHaveBeenCalled()
  })

  it("an admin editing someone else's record needs the reports-sa EDIT section gate", async () => {
    setup(['admin'])
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    await saved(updateSASoundoff({}, form()))
    expect(adminGate).toHaveBeenCalledWith('reports-sa', expect.any(String))
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('an admin without section edit is refused with the gate text, before any engine read or write', async () => {
    setup(['admin'])
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    adminGate.mockResolvedValue({ ok: false, error: 'You need edit access to reports.' })
    expect(await updateSASoundoff({}, form())).toEqual({ error: 'You need edit access to reports.' })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an admin who IS the SA is the record owner: no section gate (the RPC treats them as self)', async () => {
    setup(['admin'])
    await saved(updateSASoundoff({}, form()))
    expect(adminGate).not.toHaveBeenCalled()
  })

  it.each([
    ['no service role', () => hasAdminClient.mockReturnValue(false), RECORD],
    ['no sa_id', () => {}, { ...RECORD, sa_id: null }],
    ['no submitted_at', () => {}, { ...RECORD, submitted_at: null }],
  ])('FAIL CLOSED: %s refuses; nothing is read or written', async (_n, arm, record) => {
    setup([], record as Record<string, unknown>)
    ;(arm as () => void)()
    expect(await updateSASoundoff({}, form())).toEqual({ error: SUBMITTED_WINDOW_UNKNOWN })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a missing hidden version refuses before the engine read (never saves blind)', async () => {
    setup([])
    expect(await updateSASoundoff({}, form({ version: null }))).toEqual({ error: 'This page is out of date — reload it and try again.' })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('updateSASoundoff — the duty-engine check and the RPC call', () => {
  it('judges the edit on the canonical read (change kind edit, named row) and passes its fingerprint + instants and the form version to the RPC', async () => {
    setup([])
    await saved(updateSASoundoff({}, form()))
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      saId: 'sa1',
      change: { kind: 'edit', soundoffId: 'r1', patch: expect.objectContaining({ type: 'end', status: 'on_duty', shift: 'DS' }) },
      named: [expect.objectContaining({ id: 'r1', submitted_at: AT })],
    }))
    expect(rpc).toHaveBeenCalledWith('edit_sa_soundoff_guarded', {
      p_actor: 'u1', p_id: 'r1', p_expected_version: 'v-1', p_expected_fingerprint: 'fp-1', p_ts: [AT],
      p_status: 'on_duty', p_type: 'end', p_shift: 'DS', p_cities: ['Tarlac'],
    })
  })

  it('a Day-Off edit sends no shift and no cities', async () => {
    setup([])
    await saved(updateSASoundoff({}, form({ entry_type: 'day_off' })))
    expect(rpc).toHaveBeenCalledWith('edit_sa_soundoff_guarded', expect.objectContaining({ p_status: 'day_off', p_type: 'day_off', p_shift: null, p_cities: null }))
  })

  it('ENGINE REFUSAL: fixed copy naming what it would break, and the RPC is never called', async () => {
    setup([])
    prepare.mockResolvedValue({ ok: false, reason: 'engine', error: guardedChangeRefusalMessage(['orphan_end']), kinds: ['orphan_end'] })
    const res = await updateSASoundoff({}, form())
    expect(res).toEqual({ error: expect.stringContaining('an End of Duty with no Start') })
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('a Day-Off over an open duty keeps the day_off_blocked audit', async () => {
    setup([])
    prepare.mockResolvedValue({ ok: false, reason: 'engine', error: guardedChangeRefusalMessage(['day_off_over_open_duty']), kinds: ['day_off_over_open_duty'] })
    expect(await updateSASoundoff({}, form({ entry_type: 'day_off' }))).toEqual({ error: expect.stringContaining('Day-Off over a duty that is still open') })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'b', resourceId: 'r1' }))
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an unreadable canonical set refuses (read_failed) and never reaches the RPC', async () => {
    setup([])
    prepare.mockResolvedValue({ ok: false, reason: 'read_failed', error: "Couldn't read this SA's sound-offs — nothing was changed. Try again." })
    expect(await updateSASoundoff({}, form())).toEqual({ error: expect.stringContaining("Couldn't read") })
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('updateSASoundoff — every RPC status answers fixed copy, never raw text', () => {
  const answer = async (reply: unknown) => {
    setup([])
    rpc.mockResolvedValue({ data: reply, error: null })
    return updateSASoundoff({}, form())
  }

  it.each([
    [{ status: 'conflict', detail: 'version' }, 'changed since you opened it'],
    [{ status: 'conflict', detail: 'trashed' }, 'moved to Trash'],
    [{ status: 'conflict', detail: 'target_missing' }, 'changed or no longer exists'],
    [{ status: 'conflict', detail: 'sound-offs changed' }, 'Sound-offs changed'],
    [{ status: 'invalid', detail: 'version' }, 'out of date'],
    [{ status: 'invalid', detail: 'shape' }, "can't be saved"],
    [{ status: 'forbidden' }, "don't have permission"],
    [{ status: 'someday_new_status' }, "Couldn't confirm the result"],
    [null, "Couldn't confirm the result"],
  ])('%j -> a sentence containing "%s"', async (reply, fragment) => {
    const res = await answer(reply)
    expect(res).toEqual({ error: expect.stringContaining(fragment as string) })
    expect(audit).not.toHaveBeenCalled()
  })

  it('submitted_window on the SA\'s OWN record -> the own copy (Withdraw submission, then change it)', async () => {
    expect(await answer({ status: 'submitted_window', periods: ['2026-10-A', '2026-10-B'] })).toEqual({ error: ownSubmittedChangeMessage('2026-10-A, 2026-10-B') })
    expect(await answer({ status: 'submitted_window', periods: [] })).toEqual({ error: ownSubmittedChangeMessage(null) })
  })

  it('submitted_window on an admin edit of SOMEONE ELSE\'s record keeps the shared reviewer copy', async () => {
    setup(['admin'])
    loadOwn.mockResolvedValue({ ok: true, ids: new Set(['sa-mine']) })
    rpc.mockResolvedValue({ data: { status: 'submitted_window', periods: ['2026-10-A'] }, error: null })
    expect(await updateSASoundoff({}, form())).toEqual({ error: settledPeriodMessage('2026-10-A') })
  })

  it('an admin who IS the SA is own: the own copy', async () => {
    setup(['admin'])
    rpc.mockResolvedValue({ data: { status: 'submitted_window', periods: ['2026-10-A'] }, error: null })
    expect(await updateSASoundoff({}, form())).toEqual({ error: ownSubmittedChangeMessage('2026-10-A') })
  })

  it('one_day_off -> ONE_DAY_OFF_MESSAGE', async () => {
    expect(await answer({ status: 'one_day_off' })).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })

  it('an RPC error (even one carrying raw text) is the unavailable sentence and the text never leaks', async () => {
    setup([])
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'edit_sa_soundoff_guarded: secret detail' } })
    const res = await updateSASoundoff({}, form())
    expect(res).toEqual({ error: expect.stringContaining("Couldn't confirm the result") })
    expect(JSON.stringify(res)).not.toContain('secret detail')
  })

  it('a thrown RPC call is the unavailable sentence too (never an unhandled rejection)', async () => {
    setup([])
    rpc.mockRejectedValue(new Error('socket hang up'))
    expect(await updateSASoundoff({}, form())).toEqual({ error: expect.stringContaining("Couldn't confirm the result") })
  })
})

describe('updateSASoundoff — deadlock retry', () => {
  it('retries ONCE on 40P01 and succeeds when the second call does', async () => {
    setup([])
    rpc.mockResolvedValueOnce({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
      .mockResolvedValueOnce({ data: { status: 'edited', windows: [], before: {}, after: {} }, error: null })
    await saved(updateSASoundoff({}, form()))
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('stops after the one retry: two deadlocks -> the unavailable sentence, exactly two calls', async () => {
    setup([])
    rpc.mockResolvedValue({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
    expect(await updateSASoundoff({}, form())).toEqual({ error: expect.stringContaining("Couldn't confirm the result") })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('does not retry any other error', async () => {
    setup([])
    rpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'canceling statement' } })
    await updateSASoundoff({}, form())
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})

describe('updateSASoundoff — audit', () => {
  it('diffs against the STORED row the RPC returned (the trigger canonicalised the city)', async () => {
    setup([])
    rpc.mockResolvedValue({ data: { status: 'edited', windows: [], before: {}, after: { status: 'on_duty', type: 'end', shift: 'DS', cities: ['Tarlac'] } }, error: null })
    await saved(updateSASoundoff({}, form({ entry_type: 'end' })))
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'e', resourceId: 'r1',
      metadata: { sa: true, changed: ['type'], before: { type: 'start' }, after: { type: 'end' } },
    }))
  })
})

// #2096: a failed employees read on a (replayable) SA sound-off submit is "could not verify" (retryAfter), never "no employee linked".
describe('submitSASoundoff: employee-link read failure', () => {
  const fdOf = () => { const f = new FormData(); f.set('entry_type', 'start'); return f }
  it('a failed employee-link read (error or status 0) is retryable', async () => {
    employeeLink = 'failed'
    try { expect(await submitSASoundoff({}, fdOf())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 }) } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link keeps its message, without retryAfter', async () => {
    employeeLink = 'none'
    try { expect(await submitSASoundoff({}, fdOf())).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' }) } finally { employeeLink = 'ok' }
  })
})
