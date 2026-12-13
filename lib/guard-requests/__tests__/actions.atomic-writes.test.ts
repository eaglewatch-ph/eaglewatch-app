import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2218 / #2216 at the action layer: filing and revising are ONE rpc each, neither looks up or sends co-guards (the database seeds the votes,
// #2272), the revise sends the snapshot it READ, a vote's closed / not-a-co-guard 0-row result has its own sentence, and the vote fan-out reads the request
// with the service-role client AFTER the vote landed (the co-guard cannot read guard_requests, so a session read never fired it, F7).

type Res = { data: unknown; error: { code?: string; message?: string } | null; status?: number }

const m = vi.hoisted(() => ({
  user: 'sup-1',
  isAdmin: false,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  rpcReply: (name: string): Res => (name === 'guard_request_file'
    ? { data: { id: 'req-new', request_type: 'swap_day_off', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1', detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-01', status: 'pending' }, error: null, status: 200 }
    : { data: { status: 'ok' }, error: null, status: 200 }),
  coguards: { data: [{ id: 'c1' }, { id: 'c2' }], error: null } as Res,
  existing: null as Record<string, unknown> | null,
  subjectStore: 'd1' as string | null,   // employees.detachment_id of every employee row the mock returns (the subject guard's store)
  voteRows: [{ id: 'v1' }] as unknown[],
  prevVote: 'no_response' as string | null,   // the caller's stored vote (null = no row)
  voteAfter: undefined as string | null | undefined,   // the caller's stored vote AFTER the UPDATE ran (a write from another tab); undefined = unchanged
  voteUpdated: false,
  voteNeq: [] as Array<[string, unknown]>,    // .neq() filters the vote UPDATE carried (the atomic "did it change" compare)
  gate: vi.fn(async () => ({ allowed: true })),
  sectionEdit: vi.fn(async (_section: string): Promise<{ ok: true } | { ok: false; error: string }> => ({ ok: true })),
  voteError: null as { code?: string; message?: string } | null,
  nowError: null as { code?: string; message?: string } | null,   // the error of the vote re-read AFTER a 0-row UPDATE (#2276)
  voteStatus: undefined as number | undefined,   // the HTTP status the vote UPDATE reply carried
  tables: [] as string[],
  coguardLookups: 0,   // the co-guard SELECT is the only query that uses .not()
  adminCalls: [] as string[],
  adminReq: { data: null, error: null } as Res,
  fanOut: vi.fn(async () => undefined),
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ isAdmin: m.isAdmin })),
  assertDetachmentAccess: vi.fn(async () => true),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (section: string) => m.sectionEdit(section) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: m.gate, rateLimitError: vi.fn(() => ({ message: 'rate limited' })) }))
vi.mock('../notifications', () => ({ fanOutNotifications: m.fanOut, COGUARD_EXCLUDED_STATUS_IN_LIST: '(x)' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      m.adminCalls.push(`from:${table}`)
      const q: Record<string, unknown> = {
        select: (cols: string) => { m.adminCalls.push(`select:${cols}`); return q },
        eq: () => q,
        maybeSingle: async () => m.adminReq,
      }
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: m.user } } }) },
    rpc: async (name: string, args: Record<string, unknown>) => { m.rpcCalls.push({ name, args }); return m.rpcReply(name) },
    from: (table: string) => {
      m.tables.push(table)
      let op = 'select'
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        neq: (col: string, v: unknown) => { if (table === 'guard_request_coguard_votes') m.voteNeq.push([col, v]); return q },
        not: () => { m.coguardLookups++; return q },
        or: () => q,
        insert: () => { op = 'insert'; return q },
        update: () => { op = 'update'; return q },
        delete: () => { op = 'delete'; return q },
        single: async () => (table === 'guard_requests' ? { data: m.existing, error: null } : { data: { allows_consecutive_do: true }, error: null }),
        maybeSingle: async () => (table === 'guard_request_coguard_votes' && m.voteUpdated && m.nowError ? { data: null, error: m.nowError } : {
          data: table === 'employees' ? { id: 'emp-1', full_name: 'Voter One', status: 'on_duty', detachment_id: m.subjectStore }
            : table === 'guard_request_coguard_votes' ? ((m.voteUpdated && m.voteAfter !== undefined ? m.voteAfter : m.prevVote) === null ? null : { vote: m.voteUpdated && m.voteAfter !== undefined ? m.voteAfter : m.prevVote })
            : null,
          error: null,
        }),
        then: (res: (v: unknown) => unknown) => {
          if (table === 'guard_request_coguard_votes' && op === 'update') {
            m.voteUpdated = true
            // The database applies the .neq('vote', x) filter: a stored vote equal to x matches no row.
            const same = m.voteNeq.some(([col, v]) => col === 'vote' && v === m.prevVote)
            return Promise.resolve({ data: m.voteError ? null : same ? [] : m.voteRows, error: m.voteError, status: m.voteStatus }).then(res)
          }
          if (table === 'employees') return Promise.resolve(m.coguards).then(res)
          return Promise.resolve({ data: null, error: null }).then(res)
        },
      }
      return q
    },
  }),
}))

import { cancelRequest, reviseRequest, submitGuardRequest, unapproveRequest, voteOnRequest } from '../actions'
import {
  ALREADY_MOVED_MESSAGE, REQUEST_BUSY_MESSAGE, REQUEST_CHANGED_MESSAGE, VOTE_MAYBE_SAVED_MESSAGE, VOTE_READ_FAILED_MESSAGE,
} from '../status-transitions'

const swapInput = {
  request_type: 'swap_day_off', subject_guard_id: 'g1', detachment_id: 'd1', start_date: '2030-01-01', end_date: null,
  date_submitted: '2029-12-01', reason: 'swap', request_letter_url: 'u', supervisor_recommendation: 'yes', supervisor_reason: null, supervisor_remarks: null,
} as const
const leaveInput = { ...swapInput, request_type: 'vacation_leave', end_date: '2030-01-05' } as const

const existing = (over: Record<string, unknown> = {}) => ({
  id: 'req-1', status: 'pending', request_type: 'swap_day_off', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1',
  detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-01', reason: '', ...over,
})
const writesTo = (name: string) => m.rpcCalls.filter((c) => c.name === name)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
  m.user = 'sup-1'
  m.isAdmin = false
  m.rpcCalls = []
  m.rpcReply = (name) => (name === 'guard_request_file'
    ? { data: { id: 'req-new', request_type: 'swap_day_off', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1', detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-01', status: 'pending' }, error: null, status: 200 }
    : { data: { status: 'ok' }, error: null, status: 200 })
  m.coguards = { data: [{ id: 'c1' }, { id: 'c2' }], error: null }
  m.existing = existing()
  m.subjectStore = 'd1'
  m.voteRows = [{ id: 'v1' }]
  m.prevVote = 'no_response'
  m.voteNeq = []
  m.voteAfter = undefined
  m.voteUpdated = false
  m.gate.mockResolvedValue({ allowed: true })
  m.sectionEdit.mockResolvedValue({ ok: true })
  m.voteError = null
  m.voteStatus = undefined
  m.nowError = null
  m.tables = []
  m.coguardLookups = 0
  m.adminCalls = []
  m.adminReq = { data: { id: 'req-1', request_type: 'swap_day_off', status: 'pending' }, error: null }
})

describe('submitGuardRequest (createRequest): one guard_request_file call', () => {
  beforeEach(() => { m.isAdmin = true })   // admin: skips the supervisor scope reads, which are not under test

  it('a swap request: ONE rpc carries the request columns and NO co-guard list (the database seeds the votes); no co-guard lookup; no table is written', async () => {
    const r = await submitGuardRequest({ ...swapInput })
    expect(r).toEqual({ ok: true, data: { id: 'req-new' } })
    expect(m.coguardLookups).toBe(0)
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].name).toBe('guard_request_file')
    expect(m.rpcCalls[0].args).not.toHaveProperty('p_coguards')
    expect(m.rpcCalls[0].args.p_request).toMatchObject({
      request_type: 'swap_day_off', status: 'pending', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1', detachment_id: 'd1',
      start_date: '2030-01-01', end_date: '2030-01-01', reason: 'swap',
    })
    expect(m.rpcCalls[0].args.p_request).not.toHaveProperty('id')
    expect(m.fanOut).toHaveBeenCalledWith(expect.objectContaining({ id: 'req-new' }), 'filed')
  })

  it('a failing co-guard read cannot refuse a filing any more: the action makes none (the database derives the co-guards)', async () => {
    m.coguards = { data: null, error: { code: 'XX000', message: 'SECRET-LOOKUP' } }
    expect((await submitGuardRequest({ ...swapInput })).ok).toBe(true)
    expect(m.coguardLookups).toBe(0)
    expect(m.rpcCalls).toHaveLength(1)
  })

  // R2-F2: the trigger refuses a swap / consecutive-DO whose subject guard is not in the request's store for EVERY role (42501, which the action words as a
  // generic "not allowed"); an admin gets the actionable sentence up front, and a type with no co-guards is not judged.
  it.each(['swap_day_off', 'consecutive_day_off'] as const)('an admin filing a %s for a guard of ANOTHER store (or none) gets the actionable sentence: no rpc', async (request_type) => {
    for (const store of ['d2', null]) {
      m.subjectStore = store
      m.rpcCalls = []
      expect(await submitGuardRequest({ ...swapInput, request_type })).toEqual({ ok: false, error: 'Forbidden: guard is not assigned to this detachment' })
      expect(m.rpcCalls).toHaveLength(0)
    }
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('twin: an admin filing a vacation leave for a guard of another store is not judged by this rule, and a swap for the guard\'s own store goes through', async () => {
    m.subjectStore = 'd2'
    expect((await submitGuardRequest({ ...leaveInput })).ok).toBe(true)
    m.subjectStore = 'd1'
    expect((await submitGuardRequest({ ...swapInput })).ok).toBe(true)
  })

  it('a vacation leave: no co-guard lookup, no p_coguards key', async () => {
    m.rpcReply = () => ({ data: { id: 'req-new', status: 'pending' }, error: null, status: 200 })
    expect((await submitGuardRequest({ ...leaveInput })).ok).toBe(true)
    expect(m.rpcCalls[0].args).not.toHaveProperty('p_coguards')
    expect(m.coguardLookups).toBe(0)
  })

  it('retired-photo errors keep their own sentence (F4); a lock timeout gets the busy sentence', async () => {
    m.rpcReply = () => ({ data: null, error: { code: 'EW410', message: 'storage_ref_retired' }, status: 400 })
    const retired = await submitGuardRequest({ ...swapInput })
    expect(retired.ok).toBe(false)
    expect((retired as { error: string }).error).toMatch(/photo/i)
    m.rpcReply = () => ({ data: null, error: { code: '55P03', message: 'lock timeout' }, status: 500 })
    expect(await submitGuardRequest({ ...swapInput })).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
    expect(m.fanOut).not.toHaveBeenCalled()
  })
})

describe('reviseRequest: one guard_request_transition call', () => {
  const edit = { request_id: 'req-1', start_date: '2030-01-09', end_date: null, reason: 'new reason' }

  it('no co-guard lookup is made: a failing one cannot refuse the revise (the database re-seeds from the locked row)', async () => {
    m.coguards = { data: null, error: { code: 'XX000', message: 'SECRET-LOOKUP' } }
    expect((await reviseRequest(edit)).ok).toBe(true)
    expect(m.coguardLookups).toBe(0)
    expect(m.rpcCalls).toHaveLength(1)
  })

  it('pending swap: ONE call, p_expected = the snapshot as READ (reason included), pending -> pending, no co-guard list', async () => {
    const r = await reviseRequest(edit)
    expect(r).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].name).toBe('guard_request_transition')
    expect(m.rpcCalls[0].args).toEqual({
      p_request_id: 'req-1', p_from_status: 'pending',
      p_update: { start_date: '2030-01-09', end_date: '2030-01-09', reason: 'new reason' },   // swap: end = start
      p_audit: { actor_role: 'supervisor', reason: 'edited in place (dates changed)' },
      p_expected: { start_date: '2030-01-01', end_date: '2030-01-01', reason: '' },           // '' stays raw
    })
    expect(m.tables).not.toContain('guard_request_audit')
    expect(m.fanOut).not.toHaveBeenCalled()   // a pending edit never notifies
  })

  it('flagged: the status change rides the same call (from_status flagged, edit in p_update) and notifies', async () => {
    m.existing = existing({ status: 'flagged', request_type: 'vacation_leave', end_date: '2030-01-05', reason: 'old' })
    const r = await reviseRequest({ ...edit, end_date: '2030-01-12' })
    expect(r.ok).toBe(true)
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].args).toMatchObject({
      p_from_status: 'flagged',
      p_update: expect.objectContaining({ status: 'pending', start_date: '2030-01-09', end_date: '2030-01-12', reason: 'new reason', flagged_at: null }),
      p_expected: { start_date: '2030-01-01', end_date: '2030-01-05', reason: 'old' },
    })
    expect(m.rpcCalls[0].args).not.toHaveProperty('p_coguards')
    expect(m.fanOut).toHaveBeenCalledWith(expect.anything(), 'resubmitted', { datesChanged: true })
  })

  it('a stale snapshot (request_changed): the sentence is returned and nothing else happens', async () => {
    m.rpcReply = () => ({ data: { status: 'conflict', reason: 'request_changed' }, error: null, status: 200 })
    expect(await reviseRequest(edit)).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('a lock timeout on revise gets the busy sentence (F3)', async () => {
    m.rpcReply = () => ({ data: null, error: { code: '40P01' }, status: 500 })
    expect(await reviseRequest(edit)).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
  })
})

describe('cancelRequest: a non-admin owner of a materialized request', () => {
  it('is refused up front with the admin message: no rpc, no table write', async () => {
    m.existing = existing({ status: 'approved', materialized_movement_id: 'mv-1' })
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r).toEqual({ ok: false, error: ALREADY_MOVED_MESSAGE })
    expect(m.rpcCalls).toEqual([])
    expect(m.tables.filter((t) => t !== 'guard_requests')).toEqual([])
  })
})

// h13: the classification axis on top of the role. A read-only Deployment admin could call these actions directly and cancel a request or undo an
// approval (deleting a started movement) although the page hides the buttons.
describe('cancelRequest / unapproveRequest: the Deployment edit gate', () => {
  const READ_ONLY = 'Read-only access for your classification'
  beforeEach(() => { m.sectionEdit.mockResolvedValue({ ok: false, error: READ_ONLY }) })
  const allowEditor = () => m.sectionEdit.mockResolvedValue({ ok: true })

  it('a read-only Deployment admin is refused cancelling: nothing is read or written', async () => {
    m.isAdmin = true; m.user = 'admin-1'
    expect(await cancelRequest({ request_id: 'req-1' })).toEqual({ ok: false, error: READ_ONLY })
    expect(m.sectionEdit).toHaveBeenCalledWith('deployment')
    expect(m.tables).toEqual([])
    expect(m.rpcCalls).toEqual([])
  })

  it('a read-only Deployment admin is refused undoing an approval: nothing is read or written', async () => {
    m.isAdmin = true; m.user = 'admin-1'; m.existing = existing({ status: 'approved' })
    expect(await unapproveRequest({ request_id: 'req-1' })).toEqual({ ok: false, error: READ_ONLY })
    expect(m.sectionEdit).toHaveBeenCalledWith('deployment')
    expect(m.tables).toEqual([])
    expect(m.rpcCalls).toEqual([])
  })

  it('a Deployment editor cancels', async () => {
    allowEditor(); m.isAdmin = true; m.user = 'admin-1'
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r.ok).toBe(true)
    expect(writesTo('guard_request_transition')).toHaveLength(1)
  })

  // Catches the restricted-admin cancel of a request the admin filed themselves being stamped 'supervisor': the write trigger refuses that stamp from a restricted admin.
  it('an admin who filed the request cancels it stamped cancelled_actor_role admin, not supervisor', async () => {
    allowEditor(); m.isAdmin = true; m.user = 'sup-1'   // sup-1 is also the filing_supervisor_id
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r.ok).toBe(true)
    const args = writesTo('guard_request_transition')[0].args as { p_update: Record<string, unknown>; p_audit: Record<string, unknown> }
    expect(args.p_update.cancelled_actor_role).toBe('admin')
    expect(args.p_audit.actor_role).toBe('admin')
  })

  it('a Deployment editor undoes an approval', async () => {
    allowEditor(); m.isAdmin = true; m.user = 'admin-1'; m.existing = existing({ status: 'approved' })
    const r = await unapproveRequest({ request_id: 'req-1' })
    expect(r.ok).toBe(true)
    expect(writesTo('guard_request_transition')).toHaveLength(1)
  })

  it('the filing supervisor (not an admin) cancels their own request without the Deployment gate', async () => {
    const r = await cancelRequest({ request_id: 'req-1' })   // m.user = sup-1 = filing_supervisor_id, m.isAdmin = false
    expect(r.ok).toBe(true)
    expect(m.sectionEdit).not.toHaveBeenCalled()
    expect(writesTo('guard_request_transition')).toHaveLength(1)
  })
})

describe('voteOnRequest', () => {
  const REQ = '11111111-2222-3333-4444-555555555555'
  const CLOSED = 'Voting is closed for this request, or you are not one of its co-guards.'
  it('per-REQUEST cap reached: refused with the limiter sentence, no write, no fan-out (R1-F1)', async () => {
    m.gate.mockResolvedValueOnce({ allowed: true } as never).mockResolvedValueOnce({ allowed: false } as never)
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: 'rate limited' })
    expect(m.gate).toHaveBeenNthCalledWith(2, 'guard_request_vote', `user:sup-1:req:${REQ}`, expect.objectContaining({ resourceId: REQ }))
    expect(m.voteNeq).toEqual([])
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('per-USER cap reached (R3-F2): refused after the vote read, before the per-request gate, no write, no fan-out', async () => {
    m.gate.mockResolvedValueOnce({ allowed: false } as never)
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: 'rate limited' })
    expect(m.gate).toHaveBeenCalledTimes(1)
    expect(m.gate).toHaveBeenCalledWith('guard_request_decision', 'user:sup-1', expect.objectContaining({ userId: 'sup-1' }))
    expect(m.voteNeq).toEqual([])
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it.each([
    ['not a uuid', 'req-1'],
    ['hyphenless', '11111111222233334444555555555555'],
    ['padded', ` ${REQ}`],
    ['empty', ''],
    ['omitted', undefined],
  ])('a malformed request id (%s) is refused: no gate, no table, no write', async (_label, id) => {
    const r = await voteOnRequest({ request_id: id as unknown as string, vote: 'agree' })
    expect(r.ok).toBe(false)
    expect(m.gate).not.toHaveBeenCalled()
    expect(m.tables).toEqual([])
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('an UPPER-case id (isUuid accepts it) is canonicalised to lower-case: ONE bucket key for every spelling (R3-B1)', async () => {
    m.prevVote = 'agree'
    const upper = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'
    expect((await voteOnRequest({ request_id: upper, vote: 'disagree' })).ok).toBe(true)
    expect(m.gate).toHaveBeenCalledWith('guard_request_vote', `user:sup-1:req:${upper.toLowerCase()}`, expect.objectContaining({ resourceId: upper.toLowerCase() }))
    expect(m.gate).not.toHaveBeenCalledWith('guard_request_vote', expect.stringContaining('AAAAAAAA'), expect.anything())
  })

  it.each([
    ['omitted', undefined],
    ['bogus', 'maybe'],
    ['wrong case', 'Agree'],
    ['null', null],
  ])('a %s vote is refused: no gate, no table, no write, no fan-out (R3-F1)', async (_label, vote) => {
    const r = await voteOnRequest({ request_id: REQ, vote: vote as unknown as 'agree' })
    expect(r.ok).toBe(false)
    expect(m.gate).not.toHaveBeenCalled()
    expect(m.tables).toEqual([])
    expect(m.voteNeq).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('the SAME vote again: the UPDATE matches no row (neq), a quiet ok, no service-role read, no second notification (R1-F1)', async () => {
    m.prevVote = 'disagree'
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: true, data: { id: REQ } })
    expect(m.voteNeq).toEqual([['vote', 'disagree']])
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('a race (R2-B1): the vote read as a DIFFERENT value but the UPDATE matches no row and the request is CLOSED: the closed sentence, no fan-out', async () => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.adminReq = { data: { status: 'approved' }, error: null }
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: 'Voting is closed for this request, or you are not one of its co-guards.' })
    expect(m.adminCalls).toEqual(['from:guard_requests', 'select:status'])   // the status only, read with the service-role client
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it.each(['pending', 'flagged'])('0 rows, the request still %s and the caller\'s row exists (a re-seed replaced it under the vote, Fable 7): the busy sentence, never "closed"', async (status) => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.adminReq = { data: { status }, error: null }
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('0 rows and the request status cannot be read: "nothing was changed" (the UPDATE matched nothing), a code-only log', async () => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.adminReq = { data: null, error: { code: 'XX000', message: 'SECRET-STATUS' } }
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: VOTE_READ_FAILED_MESSAGE })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    expect(JSON.stringify(m.consoleError.mock.calls)).toContain('XX000')
  })

  it('#2276: the re-read after a 0-row UPDATE fails: "nothing was changed", a constant log + code (no database text), no fan-out', async () => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.nowError = { code: 'XX000', message: 'SECRET-REREAD' }
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: VOTE_READ_FAILED_MESSAGE })
    expect(m.consoleError).toHaveBeenCalledWith('[guard-requests] vote re-read failed', { request_id: REQ, code: 'XX000' })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('a CHANGED vote (agree -> disagree): the UPDATE carries neq(vote, new) and returns a row, so it fans out', async () => {
    m.prevVote = 'agree'
    expect((await voteOnRequest({ request_id: REQ, vote: 'disagree' })).ok).toBe(true)
    expect(m.voteNeq).toEqual([['vote', 'disagree']])
    expect(m.fanOut).toHaveBeenCalledWith(m.adminReq.data, 'voted_disagree', { voterName: 'Voter One' })
  })

  it('no vote row for the caller: the closed / not-a-co-guard sentence with no gate call and no write (R3-F2)', async () => {
    m.prevVote = null
    expect(await voteOnRequest({ request_id: REQ, vote: 'agree' })).toEqual({ ok: false, error: CLOSED })
    expect(m.gate).not.toHaveBeenCalled()
    expect(m.voteNeq).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('two identical votes at once (R3-F3): the 0-row UPDATE re-reads the caller\'s row, finds it already holds the vote: ok, no fan-out', async () => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.voteAfter = 'disagree'
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: true, data: { id: REQ } })
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('0 rows updated and the re-read holds a DIFFERENT vote (R3-F3) on a closed request: the closed sentence', async () => {
    m.prevVote = 'agree'
    m.voteRows = []
    m.voteAfter = 'no_response'
    m.adminReq = { data: { status: 'cancelled' }, error: null }
    expect(await voteOnRequest({ request_id: REQ, vote: 'disagree' })).toEqual({ ok: false, error: CLOSED })
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('0 rows updated, the request closed: the closed / not-a-co-guard sentence, no fan-out', async () => {
    m.voteRows = []
    m.adminReq = { data: { status: 'approved' }, error: null }
    const r = await voteOnRequest({ request_id: REQ, vote: 'agree' })
    expect(r).toEqual({ ok: false, error: 'Voting is closed for this request, or you are not one of its co-guards.' })
    expect(m.adminCalls).toEqual(['from:guard_requests', 'select:status'])   // only the status, never the fan-out columns
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('an update error: no service-role read and no fan-out', async () => {
    m.voteError = { message: 'boom' }
    expect((await voteOnRequest({ request_id: REQ, vote: 'agree' })).ok).toBe(false)
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  // Codex 7 / R2-4: a failed UPDATE is worded by what it PROVES. status 0, a 5xx / gateway reply without a rollback code and a reply
  // with no code leave the outcome unknown; 55P03 / 40P01 prove a rollback WHATEVER the status (PostgREST returns them as 5xx); 42501 and
  // other 4xx-with-code refusals prove nothing was changed. The database's own text is never returned or logged.
  describe('a failed vote UPDATE', () => {
    const fail = (error: { code?: string; message?: string }, status?: number) => { m.voteError = error; m.voteStatus = status }
    const vote = () => voteOnRequest({ request_id: REQ, vote: 'agree' })

    it.each([
      ['status 0 (reply lost)', { message: 'SECRET-NET' }, 0],
      ['a 502 gateway reply without a code', { message: 'SECRET-GW' }, 502],
      ['a 503 gateway reply without a code', { message: 'SECRET-GW' }, 503],
      ['an error with no code and no status', { message: 'SECRET-BOOM' }, undefined],
      ['a 500 with an unrelated code', { code: 'XX000', message: 'SECRET-XX' }, 500],
      ['status 0 even with a rollback code', { code: '55P03', message: 'SECRET-LOCK' }, 0],
    ] as const)('%s: unknown outcome -> "may already be saved" + outcomeUnknown', async (_l, error, status) => {
      fail(error, status)
      expect(await vote()).toEqual({ ok: false, error: VOTE_MAYBE_SAVED_MESSAGE, outcomeUnknown: true })
      expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    })

    it.each([
      ['55P03 with its real 500 status', '55P03', 500],
      ['55P03 with a 503 status', '55P03', 503],
      ['40P01 with its real 500 status', '40P01', 500],
      ['55P03, code only (no status)', '55P03', undefined],
    ] as const)('%s: a proven rollback -> the busy sentence', async (_l, code, status) => {
      fail({ code, message: 'SECRET-LOCK' }, status)
      expect(await vote()).toEqual({ ok: false, error: REQUEST_BUSY_MESSAGE })
      expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    })

    it.each([
      ['42501 (403)', '42501', 403],
      ['a 400 with a code', '23514', 400],
    ] as const)('%s: a definite refusal -> "nothing was changed"', async (_l, code, status) => {
      fail({ code, message: 'SECRET-REFUSED' }, status)
      expect(await vote()).toEqual({ ok: false, error: VOTE_READ_FAILED_MESSAGE })
      expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    })

    it('never returns the raw database text, and logs a constant with request_id, code and status only (h14)', async () => {
      fail({ code: '23514', message: 'SECRET-ROW-TEXT' }, 400)
      const r = await vote()
      expect(JSON.stringify(r)).not.toContain('SECRET')
      expect(m.consoleError).toHaveBeenCalledWith('[guard-requests] vote write failed', { request_id: REQ, code: '23514', status: 400 })
    })
  })

  it.each([
    ['agree', 'voted'],
    ['disagree', 'voted_disagree'],
  ])('%s: the request is read with the SERVICE-ROLE client after the vote, only the fan-out columns, then %s fires', async (vote, event) => {
    const r = await voteOnRequest({ request_id: REQ, vote: vote as 'agree' | 'disagree' })
    expect(r).toEqual({ ok: true, data: { id: REQ } })
    expect(m.tables).not.toContain('guard_requests')   // the session client never reads it
    expect(m.adminCalls).toEqual([
      'from:guard_requests',
      'select:id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, status',
    ])
    expect(m.fanOut).toHaveBeenCalledWith(m.adminReq.data, event, { voterName: 'Voter One' })
  })

  it('no_response: saved, no read, no fan-out', async () => {
    expect((await voteOnRequest({ request_id: REQ, vote: 'no_response' })).ok).toBe(true)
    expect(m.adminCalls).toEqual([])
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('a failed service-role read loses only the notification: the vote is still ok, the log has the code only', async () => {
    m.adminReq = { data: null, error: { code: 'XX000', message: 'SECRET' } }
    expect(await voteOnRequest({ request_id: REQ, vote: 'agree' })).toEqual({ ok: true, data: { id: REQ } })
    expect(m.fanOut).not.toHaveBeenCalled()
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
  })
})
