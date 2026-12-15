import { beforeEach, describe, expect, it, vi } from 'vitest'

// tagAsStartEnd retypes SA sound-offs (changes the duty ledger). Since the sound-off guards the SA branch is: super-admin gate -> not the
// actor's own record -> the duty engine judges the retag -> retag_sa_soundoff_pair_guarded (service role, all-or-nothing, settled padded
// rule under the per-SA lock). It fails closed and NEVER writes through the session client. Guard-side retags are untouched.
let rows: Array<{ id: string; submitted_at: string; type: string; sa_id?: string | null }> = []
let selectCols = ''
let otherRows: Array<{ id: string; submitted_at: string; type: string }> = [] // the guard's OTHER rows, seen only by the snapshot loader
let readError: { message: string } | null = null
let updateErrors: Array<{ message: string } | null> = []
const updates: Array<{ table: string; id: string }> = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) },
    from: (table: string) => table === 'profiles'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: ['super_admin'] } }) }) }) }
      : {
          select: (cols: string) => { selectCols = cols; return { in: async () => ({ data: readError ? null : rows, error: readError }) } },
          update: () => ({ eq: async (_c: string, id: string) => { updates.push({ table, id }); return { error: updateErrors[updates.length - 1] ?? null } } }),
        },
  }),
}))
const audit = vi.hoisted(() => vi.fn(async (_e: unknown) => {}))
const hasAdminClient = vi.hoisted(() => vi.fn(() => true))
const rpc = vi.hoisted(() => vi.fn())
const assertNotOwn = vi.hoisted(() => vi.fn())
const ownEmployees = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/own-employees', () => ({ loadOwnEmployeeIds: ownEmployees }))
const prepare = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient, createAdminClient: () => ({ marker: 'admin', rpc }) }))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { soundoff_duplicate: { resolve: 'soundoff_duplicate.resolve' } },
  logAuditEvent: audit,
}))
// The guard branch commits through the locked edit RPC (#2355; suite: lib/soundoff/__tests__/locked-write.test.ts): scripted here.
const editLocked = vi.hoisted(() => vi.fn())
const readLive = vi.hoisted(() => vi.fn())
vi.mock('@/lib/soundoff/locked-write', async (orig) => ({
  ...(await orig<typeof import('@/lib/soundoff/locked-write')>()),
  editGuardSoundoffLocked: editLocked, readLiveRow: readLive,
}))
vi.mock('@/lib/soundoff/edit-lock', async (orig) => ({
  ...(await orig<typeof import('@/lib/soundoff/edit-lock')>()),
  loadGuardStartEndRows: async () => [...rows, ...otherRows].map((r) => ({ id: r.id, type: r.type, submitted_at: r.submitted_at, detachment_id: 'd1' })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/gate', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/corrections/gate')>()), assertNotOwnRecord: assertNotOwn }))
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: prepare }))

import { tagAsStartEnd } from '../actions'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'
import { guardedChangeRefusalMessage, settledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

const E = '11111111-1111-4111-8111-111111111111'
const L = '22222222-2222-4222-8222-222222222222'
const T1 = '2026-05-10T01:00:00Z'
const T2 = '2026-05-10T09:00:00Z'
const pair = (sa: string | null = 'sa1') => [
  { id: E, submitted_at: T1, type: 'start', sa_id: sa },
  { id: L, submitted_at: T2, type: 'start', sa_id: sa },
]
const OK_REPLY = { data: { status: 'retagged', windows: [], before: [{}, {}], after: [{}, {}] }, error: null }
const sessionSaWrites = () => updates.filter((u) => u.table === 'sa_soundoffs')

beforeEach(() => {
  rows = pair(); otherRows = []; selectCols = ''; updates.length = 0; readError = null; updateErrors = []
  hasAdminClient.mockReset().mockReturnValue(true)
  rpc.mockReset().mockResolvedValue(OK_REPLY)
  audit.mockClear()
  editLocked.mockReset().mockResolvedValue({ status: 'ok' })
  readLive.mockReset().mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: T2, submitted_by: 'u', filed_on_behalf: false } })
  assertNotOwn.mockReset().mockResolvedValue({ ok: true })
  ownEmployees.mockReset().mockResolvedValue({ ok: true, ids: new Set<string>() })
  prepare.mockReset().mockResolvedValue({ ok: true, fingerprint: 'fp-1', ts: [T1, T2] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('tagAsStartEnd — SA rows (guarded retag)', () => {
  it('judges the retag on the canonical read, then calls the locked RPC with its fingerprint + instants; the SESSION client writes nothing', async () => {
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(prepare).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      saId: 'sa1', change: { kind: 'retag', earlierId: E, laterId: L },
    }))
    expect(rpc).toHaveBeenCalledWith('retag_sa_soundoff_pair_guarded', {
      p_actor: 'me', p_start_id: E, p_end_id: L, p_expected_fingerprint: 'fp-1', p_ts: [T1, T2],
    })
    expect(sessionSaWrites()).toEqual([])
    expect(selectCols).toContain('sa_id')
  })

  it('REFUSES inside a settled window (the RPC reply under the lock) with the period copy; nothing is written', async () => {
    rpc.mockResolvedValue({ data: { status: 'submitted_window', periods: ['0926'] }, error: null })
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: settledPeriodMessage('0926') })
    expect(sessionSaWrites()).toEqual([])
  })

  it('ENGINE REFUSAL: fixed copy naming what it would break, and the RPC is never called', async () => {
    prepare.mockResolvedValue({ ok: false, reason: 'engine', error: guardedChangeRefusalMessage(['orphan_end', 'unpaired_start']), kinds: ['orphan_end', 'unpaired_start'] })
    const res = await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('This change would') })
    expect(rpc).not.toHaveBeenCalled()
  })

  it.each([
    [{ status: 'conflict', detail: 'sound-offs changed' }, 'Sound-offs changed'],
    [{ status: 'invalid', detail: 'shape' }, "can't be saved"],
    [{ status: 'invalid', detail: 'ids' }, 'no longer be changed'],
    [{ status: 'forbidden' }, "don't have permission"],
    [{ status: 'surprise' }, "Couldn't confirm the result"],
  ])('%j -> fixed copy containing "%s"; no audit-worthy success', async (reply, fragment) => {
    rpc.mockResolvedValue({ data: reply, error: null })
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining(fragment) })
  })

  it('retries ONCE on a deadlock (40P01), then succeeds', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: '40P01', message: 'deadlock detected' } }).mockResolvedValueOnce(OK_REPLY)
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('an RPC error never leaks its text', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'retag_sa_soundoff_pair_guarded: secret' } })
    const res = await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })
    expect(JSON.stringify(res)).not.toContain('secret')
    expect(res).toEqual({ ok: false, error: expect.stringContaining("Couldn't confirm the result") })
  })

  it("REFUSES the actor's own record (alias-aware gate); the engine is not even read", async () => {
    assertNotOwn.mockResolvedValue({ ok: false, error: "You can't correct your own sound-offs — another admin has to." })
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: "You can't correct your own sound-offs — another admin has to." })
    expect(assertNotOwn).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'me' }), 'sa1')
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('FAIL CLOSED: no service role, a row with no sa_id, or rows of two different SAs refuse; nothing is written', async () => {
    hasAdminClient.mockReturnValue(false)
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    hasAdminClient.mockReturnValue(true)
    rows = pair(null)
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    rows = [{ ...pair()[0], sa_id: 'sa1' }, { ...pair()[1], sa_id: 'sa2' }]
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN })
    expect(rpc).not.toHaveBeenCalled()
    expect(sessionSaWrites()).toEqual([])
  })

  it('two Ends are still refused before any gate or RPC', async () => {
    rows = pair().map((r) => ({ ...r, type: 'end' }))
    expect(await tagAsStartEnd({ source: 'sa', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('Only two Start sound-offs') })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('tagAsStartEnd — guard rows commit under the guard lock (R1-B1)', () => {
  const TAG_FAILED = 'Tag failed — check your connection and try again.'
  const guardPair = () => pair().map(({ sa_id: _s, ...r }) => r)
  it('the retag is ONE locked edit with the super-admin right (type + hours, snapshot pinned); the session client writes nothing and the SA engine is not involved', async () => {
    rows = guardPair()
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(prepare).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    expect(selectCols).not.toContain('sa_id')
    expect(updates).toEqual([])
    expect(editLocked).toHaveBeenCalledTimes(1)
    expect(editLocked.mock.calls[0][1]).toMatchObject({
      actorId: 'me', right: 'super-admin', row: { id: L }, patch: { type: 'end', hours_rendered: 8 },
      rows: [{ id: E, type: 'start' }, { id: L, type: 'start' }],
    })
  })

  // Catches (#2497): a retag the database refuses as a two-store day reading as "busy" after a pointless second judgment, or as "Tag failed".
  it('#2497: a one-store refusal from the trigger returns the fixed sentence on the FIRST attempt, with no retry and never the busy text', async () => {
    rows = guardPair()
    editLocked.mockResolvedValue({ status: 'one-store', error: { code: 'EWS01', message: 'one_store_clash' } })
    const res = await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('only work one store per day') })
    expect((res as { error: string }).error).not.toContain('in progress')
    expect(editLocked).toHaveBeenCalledTimes(1)
  })

  it('a conflict (the guard\'s rows changed under the lock) judges again once, then reports the busy text', async () => {
    rows = guardPair()
    editLocked.mockResolvedValueOnce({ status: 'conflict' }).mockResolvedValueOnce({ status: 'ok' })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(editLocked).toHaveBeenCalledTimes(2)
    editLocked.mockReset().mockResolvedValue({ status: 'conflict' })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('in progress') })
  })

  it('refuses without a write, with fixed text, when another live Start / End of the guard sits between the pair (the End would close a different Start than the hours were computed from) (R2-B5)', async () => {
    rows = guardPair(); otherRows = [{ id: 'mid', submitted_at: '2026-05-10T05:00:00Z', type: 'start' }]
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('sits between these two sound-offs') })
    otherRows = [{ id: 'mid', submitted_at: '2026-05-10T05:00:00Z', type: 'end' }]
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('sits between these two sound-offs') })
    expect(editLocked).not.toHaveBeenCalled()
    // a row OUTSIDE the pair (before the earlier or after the later) does not block it
    otherRows = [{ id: 'before', submitted_at: '2026-05-09T05:00:00Z', type: 'end' }, { id: 'after', submitted_at: '2026-05-10T10:00:00Z', type: 'end' }]
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
  })

  it('R3-B3: hours and audit use the snapshot the RPC pins, not the first read (the later row moved to 4 h after the earlier one between the two reads)', async () => {
    rows = guardPair()
    readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-05-10T05:00:00Z', submitted_by: 'u', filed_on_behalf: false } })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(editLocked.mock.calls[0][1]).toMatchObject({ patch: { type: 'end', hours_rendered: 4 } })
    expect(audit.mock.calls[0][0]).toMatchObject({ metadata: { hours_rendered: 4 } })
  })

  it('R3-B3: refuses, fixed text and no write, when the later row now sits at or before the earlier one', async () => {
    rows = guardPair()
    readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: T1, submitted_by: 'u', filed_on_behalf: false } })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('no longer comes after') })
    expect(editLocked).not.toHaveBeenCalled()
  })

  it('refuses without a write when the later row is no longer a live Start (converted or trashed in another tab)', async () => {
    rows = guardPair()
    readLive.mockResolvedValue({ kind: 'gone' })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('Submission order changed') })
    readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'end', detachment_id: 'd1', submitted_at: T2, submitted_by: 'u', filed_on_behalf: false } })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('Submission order changed') })
    expect(editLocked).not.toHaveBeenCalled()
  })

  it.each([
    ['source', 'sa' as const],
    ['source', 'guard' as const],
  ])('a failed re-read (%s=%s) returns fixed copy and never leaks the database text', async (_l, source) => {
    readError = { message: 'relation "secret_table" permission denied' }
    const res = await tagAsStartEnd({ source, earlierId: E, laterId: L })
    expect(res).toEqual({ ok: false, error: TAG_FAILED })
    expect(JSON.stringify(res)).not.toContain('secret_table')
    expect(updates).toEqual([])
  })

  // R1-F2. Catches: the database's own-record / pending-report refusals of the retag falling to the generic "check your connection and try again", a retry that can never work.
  it.each([
    ['own_record_locked', "You can't change your own End of Duty. Ask another SA or admin."],
    ['end_report_pending', "Review the guard's pending report first, then correct the hours."],
  ])('the locked edit answering %s returns its fixed sentence, not the retry text', async (status, copy) => {
    rows = guardPair()
    editLocked.mockResolvedValue({ status })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: copy })
    expect(editLocked).toHaveBeenCalledTimes(1)
  })

  it('a failed locked edit returns fixed copy (no raw text)', async () => {
    rows = guardPair()
    editLocked.mockResolvedValue({ status: 'failed', error: { code: '22023', message: 'violates constraint secret_check' } })
    const res = await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })
    expect(res).toEqual({ ok: false, error: TAG_FAILED })
    expect(JSON.stringify(res)).not.toContain('secret_check')
  })

  // #2450: the End's hours come from the Start-to-End gap; a ~64-day gap is ~1536 h, which overflows numeric(5,2) on the write.
  // Refuse before any write what cannot be stored; the cap is now the 48 h correction cap (#2690, below).
  // #2695 / R1-B4: the locked RPC is the service role, which the hours trigger exempts, so a super-admin could retag two Starts 30 h apart on
  // their OWN employee record into an over-cap own End.
  it('refuses a 30 h retag on the actor\'s OWN employee record (and fails closed when the set is unreadable); a colleague\'s 30 h still tags', async () => {
    rows = [{ id: E, submitted_at: '2026-05-10T01:00:00Z', type: 'start' }, { id: L, submitted_at: '2026-05-11T07:00:00Z', type: 'start' }]
    readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-05-11T07:00:00Z', submitted_by: 'u', filed_on_behalf: false } })
    ownEmployees.mockResolvedValue({ ok: true, ids: new Set(['g1']) })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: 'Hours rendered must be a number between 0.5 and 24.' })
    ownEmployees.mockResolvedValue({ ok: false })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: TAG_FAILED })
    expect(editLocked).not.toHaveBeenCalled()
    ownEmployees.mockResolvedValue({ ok: true, ids: new Set(['someone-else']) })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(editLocked).toHaveBeenCalledTimes(1)
  })

  // #2690: the tool shares the 48 h correction cap (MAX_CORRECTION_HOURS), not just the numeric(5,2) storage limit: two Starts 30 DAYS apart
  // used to store hours_rendered = 720 on the End. 48 h itself still tags; the cap is judged on the attempt's snapshot as well as the first read.
  it('refuses a gap over 48 h before writing either row (30 days, 64 days, 48.5 h); 48 h and a colleague\'s 30 h still tag', async () => {
    const gap = (later: string) => { rows = [{ id: E, submitted_at: '2026-05-10T01:00:00Z', type: 'start' }, { id: L, submitted_at: later, type: 'start' }]; readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: later, submitted_by: 'u', filed_on_behalf: false } }) }
    const tooFar = { ok: false, error: expect.stringContaining('over 48 hours') }
    gap('2026-06-09T01:00:00Z')  // 30 days = 720 h
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual(tooFar)
    gap('2026-07-13T01:00:00Z')  // ~64 days, beyond numeric(5,2) too
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual(tooFar)
    gap('2026-05-12T01:30:00Z')  // 48.5 h
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual(tooFar)
    expect(editLocked).not.toHaveBeenCalled()
    gap('2026-05-12T01:00:00Z')  // exactly 48 h
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(editLocked.mock.calls[0][1]).toMatchObject({ patch: { type: 'end', hours_rendered: 48 } })
    gap('2026-05-11T07:00:00Z')  // 30 h
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: true })
    expect(editLocked).toHaveBeenCalledTimes(2)
  })

  it('#2690: the cap is re-judged on the attempt\'s snapshot (first read 8 h apart, the later row has since moved 100 h out): refused, nothing written', async () => {
    rows = guardPair()
    readLive.mockResolvedValue({ kind: 'row', row: { id: L, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-05-14T05:00:00Z', submitted_by: 'u', filed_on_behalf: false } })
    expect(await tagAsStartEnd({ source: 'guard', earlierId: E, laterId: L })).toEqual({ ok: false, error: expect.stringContaining('over 48 hours') })
    expect(editLocked).not.toHaveBeenCalled()
  })
})
