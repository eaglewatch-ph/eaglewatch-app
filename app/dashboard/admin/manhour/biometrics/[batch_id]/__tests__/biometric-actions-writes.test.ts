import { beforeEach, describe, expect, it, vi } from 'vitest'

// Two writes of the biometric review actions whose result used to be dropped:
//  - createIASFromBioViolation links the new IAS draft to its violation; a link that matches no row (the
//    violation moved or changed under a site merge) was reported as success, so the case sat unlinked.
//  - createIASFromBioViolation also refuses a violation that is no longer pending BEFORE it files a draft, and
//    voids the draft it just filed when the link changes no row (a lost race or a merge), so no orphan case stays.
//  - publishViolations is one database call (publish_biometric_batch); its refusals are shown as written.
//  - Both writes call the database function through the SERVICE-ROLE client with the signed-in admin's id (p_actor) and the audit context the server
//    read (p_audit: email, role, ip, user agent): the audit row is written there, in the change's own transaction, and the functions are closed to every
//    session role so no caller can choose the ip, user agent or actor a row records (R2-B5; R1-B3: the rows used to lose both).

const mocks = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  writes: [] as Array<{ table: string; op: string; filters: Array<[string, unknown]> }>,
  // Per-key queue of results, consumed one per read; falls back to `results` when empty.
  seq: {} as Record<string, unknown[]>,
  reads: [] as string[],                           // every single-row read, as '<table>.select' (R6-B2: how many requests a decision took)
  rpcCalls: [] as Array<[string, unknown]>,       // the SERVICE-ROLE client's calls to the two functions
  sessionRpcCalls: [] as Array<[string, unknown]>, // the signed-in session's rpc calls (none are allowed for them)
  blotterCalls: 0,                                 // next_ias_blotter_no calls: a blotter number is burned for every draft filed
  actor: { id: 'admin-1', email: 'Admin@Example.Test', role: 'super_admin' } as { id?: string; email?: string; role?: string },
}))

function builder(table: string) {
  let op = ''
  const filters: Array<[string, unknown]> = []
  const q: any = {
    select: () => { if (!op) op = 'select'; return q },
    update: () => { op = 'update'; return q },
    insert: () => { op = 'insert'; return q },
    eq: (c: string, v: unknown) => { filters.push([c, v]); return q },
    is: (c: string, v: unknown) => { filters.push([`${c} is`, v]); return q },
    gte: () => q,
    lte: () => q,
    maybeSingle: async () => { mocks.reads.push(`${table}.select`); return mocks.seq[`${table}.select`]?.length ? mocks.seq[`${table}.select`].shift() : mocks.results[`${table}.select`] },
    single: async () => mocks.results[`${table}.insert`],
    then: (resolve: (v: unknown) => unknown) => {
      mocks.writes.push({ table, op, filters })
      return Promise.resolve(mocks.results[`${table}.${op}`]).then(resolve)
    },
  }
  return q
}

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) }, from: builder,
    rpc: async (fn: string, args: unknown) => { mocks.sessionRpcCalls.push([fn, args]); return { data: null, error: { code: '42501', message: 'permission denied for function' } } } }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: unknown) => {
      if (fn === 'next_ias_blotter_no') { mocks.blotterCalls += 1; return { data: 7, error: null } }
      mocks.rpcCalls.push([fn, args])
      return mocks.results[`rpc.${fn}`]
    },
    from: builder,
  }),
}))
vi.mock('@/lib/supabase/user-facing-error', () => ({
  userFacingDbError: (e: { code?: string; message?: string }, fallback: string) => (e.code === 'P0001' && e.message ? e.message : fallback),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(),
  resolveAuditContext: async () => ({ actor: mocks.actor, ip: '203.0.113.9', userAgent: 'vitest-agent' }),
  AUDIT_ACTIONS: { biometric: { escalate_ias: 'a', publish: 'b' }, ias: { void: 'c' } },
}))
vi.mock('@/lib/biometrics/escalate-to-ias', () => ({
  prefillIASFromViolation: () => ({
    guard_id: 'g1', detachment_id: 'd1', deviation: 'x', time_observed: null,
    incident_who: 'w', incident_what: 'w', incident_where: 'w', incident_when: 'w', incident_why: 'w',
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-08' }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { formatBlotterCase } from '@/lib/ias/blotter'
import { createIASFromBioViolation } from '../escalate-action'
import { publishViolations, resolveBioViolation } from '../actions'
import { logAuditEvent } from '@/lib/audit-log'

beforeEach(() => {
  mocks.results = {}
  mocks.writes = []
  mocks.seq = {}
  mocks.reads = []
  mocks.rpcCalls = []
  mocks.sessionRpcCalls = []
  mocks.blotterCalls = 0
  mocks.actor = { id: 'admin-1', email: 'Admin@Example.Test', role: 'super_admin' }
  vi.mocked(logAuditEvent).mockClear()
})

describe('createIASFromBioViolation: the link write', () => {
  const violation = { id: 'v1', guard_id: 'g1', detachment_id: 'd1', ias_id: null, status: 'pending', employees: null, detachments: null }

  beforeEach(() => {
    mocks.results['biometric_violations.select'] = { data: violation, error: null }
    mocks.results['ias_records.insert'] = { data: { id: 'ias-1' }, error: null }
    mocks.results['ias_records.update'] = { data: [{ id: 'ias-1' }], error: null }   // the auto-void changed the draft (select('id') returns the rows it changed)
    mocks.results['biometric_violations.update'] = { data: null, error: null }   // the auto-void's violation cleanup
  })
  // The link is one database function (link_biometric_violation_ias): the row count it returns is the number of violations it changed.
  const LINK = 'rpc.link_biometric_violation_ias'

  // #3290: the escalate row is written by the database in the link's own transaction (trigger on biometric_violations.ias_id), so an
  // app-side row here would be a duplicate, and the app can no longer lose it when the link's response or the verification read fails.
  it('reports success when the link changed exactly one violation, and writes no escalate audit itself', async () => {
    mocks.results[LINK] = { data: 1, error: null }
    expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'a' }))
  })

  // R2-B5 / R1-B3: the function is closed to every session role, so a session-client call (or a direct table update) would be refused by the database and the
  // escalation would always fail; the action must call it as the service role, naming the signed-in admin and the server-read audit context.
  it('links through the service-role client with p_actor and p_audit, never a session call or a direct table update', async () => {
    mocks.results[LINK] = { data: 1, error: null }
    await createIASFromBioViolation('v1')
    expect(mocks.rpcCalls).toEqual([['link_biometric_violation_ias', {
      p_violation_id: 'v1', p_ias_id: 'ias-1', p_actor: 'admin-1',
      p_audit: { actor_email: 'Admin@Example.Test', actor_role: 'super_admin', ip: '203.0.113.9', user_agent: 'vitest-agent' },
    }]])
    expect(mocks.sessionRpcCalls).toEqual([])
    expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
  })

  // The function refuses an 'anonymous' / 'system' audit role (a failed session read) and an actor that is not the signed-in user: refuse before a blotter number or a draft.
  it('files nothing and calls no function when the audit actor cannot be resolved to the signed-in admin', async () => {
    mocks.actor = { role: 'anonymous' }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect(mocks.rpcCalls).toEqual([])
    expect(mocks.writes.some((w) => w.table === 'ias_records')).toBe(false)
  })

  it('does NOT report success when the link matched no row (violation moved or changed under a merge)', async () => {
    mocks.results[LINK] = { data: 0, error: null }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/batch queue/i)
  })

  it('does NOT report success when the link write errors', async () => {
    mocks.results[LINK] = { data: null, error: { message: 'duplicate key' } }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/batch queue/i)
  })

  it('files no draft for a violation that is not pending (a merge auto-resolved it)', async () => {
    mocks.results['biometric_violations.select'] = { data: { ...violation, status: 'auto_resolved' }, error: null }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/batch queue/i)
    expect(mocks.writes.some((w) => w.table === 'ias_records')).toBe(false)
  })

  // (the link's "ias_id is null" and "status = pending" conditions now live in the database function; supabase/tests/biometric_audit_in_txn.test.sql proves them.)
  it('voids its own draft when the link changed no row (a lost race or a merge)', async () => {
    mocks.results[LINK] = { data: 0, error: null }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/already escalated/i)
    expect(mocks.writes.some((w) => w.table === 'ias_records' && w.op === 'update' && w.filters.some(([c, x]) => c === 'id' && x === 'ias-1'))).toBe(true)
  })

  // R4-B1 (an exemption granted between the first read and the link must win) is the function's "status = 'pending'" condition, proven in pgTAP.

  // R4-B2: a link that committed but whose response was lost must not void the case the violation now points to.
  it('keeps the draft (and writes no escalate audit itself) when the link errored but the violation already points to it', async () => {
    mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
    mocks.seq['biometric_violations.select'] = [
      { data: violation, error: null },
      { data: { ias_id: 'ias-1', status: 'escalated', ias_records: { id: 'ias-1', blotter_case_no: 'IAS-2026-0007', voided_at: null } }, error: null },
    ]
    expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
    expect(mocks.writes.some((w) => w.table === 'ias_records' && w.op === 'update')).toBe(false)
    expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'a' }))
  })

  // R5-B2: when the verification read itself fails nothing proves the link failed, so the case is kept and named for reconciliation.
  it('keeps the case and names it when the link errored and the verification read errored too', async () => {
    mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
    mocks.seq['biometric_violations.select'] = [
      { data: violation, error: null },
      { data: null, error: { message: 'connection reset' } },
    ]
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toContain(formatBlotterCase(2026, 7))
    expect(mocks.writes.some((w) => w.table === 'ias_records' && w.op === 'update')).toBe(false)
  })

  // R4-B2: a failed auto-void cleanup leaves the violation pointing at a VOIDED case. A retry used to see the surviving ias_id and answer "ok" with that closed case.
  // R5-B1/B2/B3: the retry's reset is one locked, row-counting database function (reset_biometric_violation_voided_link): a plain update could detach a case just
  // reopened, overwrite an 'exempt' status and, matching no row, still let the retry burn a blotter number and file a draft.
  describe('a violation that already points at a case (retry after a failed cleanup)', () => {
    const linked = (status = 'escalated') => ({ ...violation, ias_id: 'ias-old', status })   // fresh per test: the action sets ias_id null on its copy
    const RESET = 'rpc.reset_biometric_violation_voided_link'
    // R6-B2 (#3335): the link and its case's voided_at come back in ONE request (embed on the ias_id FK), not two, so the decision never joins values that were not true together.
    const embed = (iasId: string | null, status: string, voidedAt: string | null) =>
      ({ data: { ias_id: iasId, status, ias_records: iasId ? { id: iasId, voided_at: voidedAt } : null }, error: null })
    const VOID_AT = '2026-12-01T00:00:00Z'
    const resetCall = ['reset_biometric_violation_voided_link', { p_violation_id: 'v1', p_ias_id: 'ias-old', p_actor: 'admin-1' }]
    const filedNothing = () => {
      expect(mocks.writes.some((w) => w.table === 'ias_records' && w.op !== 'select')).toBe(false)
      expect(mocks.blotterCalls).toBe(0)
      expect(mocks.rpcCalls.some(([fn]) => fn === 'link_biometric_violation_ias')).toBe(false)
    }

    it('a VOIDED linked case: resets the violation through the function (service role, as the signed-in reviewer, no table update) and files a fresh escalation', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed('ias-old', 'escalated', VOID_AT)]
      mocks.results[RESET] = { data: 1, error: null }
      mocks.results[LINK] = { data: 1, error: null }
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
      expect(mocks.writes.filter((w) => w.table === 'biometric_violations' && w.op === 'update')).toEqual([])
      expect(mocks.rpcCalls).toEqual([resetCall, ['link_biometric_violation_ias', expect.objectContaining({ p_violation_id: 'v1', p_ias_id: 'ias-1' })]])
      expect(mocks.blotterCalls).toBe(1)
    })

    it('a VOIDED linked case whose reset fails: an actionable error, no new draft, no link', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed('ias-old', 'escalated', VOID_AT)]
      mocks.results[RESET] = { data: null, error: { message: 'down' } }
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).toMatch(/voided/i)
      expect((r as { error: string }).error).not.toMatch(/down/)
      expect(mocks.rpcCalls).toEqual([resetCall])
      filedNothing()
    })

    // R5-B1 / R5-B3: the function returns 0 when the case was unvoided between the read and the reset (or the row changed): the retry files nothing and answers with
    // what the violation is NOW: linked to a live case (idempotent success) ...
    it('the reset changed 0 rows because the case was reopened: files nothing and returns the live case', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed('ias-old', 'escalated', VOID_AT), embed('ias-old', 'escalated', null)]
      mocks.results[RESET] = { data: 0, error: null }
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-old' })
      expect(mocks.rpcCalls).toEqual([resetCall])
      expect(mocks.reads).not.toContain('ias_records.select')   // the re-read decides on its own embedded case
      filedNothing()
    })

    // ... or no longer pending (the row was resolved / moved, no live case): the existing refusal, still no draft and no blotter number.
    it('the reset changed 0 rows and the violation is no longer linked to a live case: refuses as no longer pending, files nothing', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed('ias-old', 'escalated', VOID_AT), embed(null, 'auto_resolved', null)]
      mocks.results[RESET] = { data: 0, error: null }
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).toMatch(/no longer pending/i)
      expect(mocks.rpcCalls).toEqual([resetCall])
      filedNothing()
    })

    // R5-B2: 'exempt' keeps its case link (resolveBioViolation does not clear ias_id): it is not escalated, so no reset is attempted and it is never re-escalated.
    it('a VOIDED linked case on a row that is no longer escalated (exempt): no reset, no draft, no blotter number', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked('exempt'), error: null }, embed('ias-old', 'exempt', VOID_AT), embed('ias-old', 'exempt', VOID_AT)]
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).toMatch(/no longer pending/i)
      expect(mocks.rpcCalls).toEqual([])
      expect(mocks.writes.filter((w) => w.table === 'biometric_violations' && w.op === 'update')).toEqual([])
      filedNothing()
    })

    it('a LIVE linked case stays an idempotent success and writes nothing, from ONE request for the link and its case', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed('ias-old', 'escalated', null)]
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-old' })
      expect(mocks.writes.filter((w) => w.op !== 'select')).toEqual([])
      expect(mocks.rpcCalls).toEqual([])
      // R6-B2: the session read of the violation + one embedded read; the case is never read in a request of its own
      expect(mocks.reads).toEqual(['biometric_violations.select', 'biometric_violations.select'])
    })

    // R6-B2: a void cleanup that cleared the link after the first read: the decision uses what the ONE read shows (no link, pending), not a case id read earlier.
    it('the link was cleared after the first read: decides on the embedded row (pending, unlinked) and files a fresh escalation, never answering with the old case', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, embed(null, 'pending', null)]
      mocks.results[LINK] = { data: 1, error: null }
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
      expect(mocks.rpcCalls.map(([fn]) => fn)).toEqual(['link_biometric_violation_ias'])
      expect(mocks.reads).not.toContain('ias_records.select')
    })

    it('a linked case that the embedded read cannot return: an actionable error, nothing filed', async () => {
      mocks.seq['biometric_violations.select'] = [{ data: linked(), error: null }, { data: { ias_id: 'ias-old', status: 'escalated', ias_records: null }, error: null }]
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).toMatch(/could not be checked/i)
      filedNothing()
    })
  })

  // R6-B1 / R7: ias_records_biometric_source_live_uniq allows one live case per violation. A draft insert that hits it (an old case reopened, or a concurrent escalation) is REFUSED
  // (owner decision 12-09: refuse, don't adopt): nothing more is filed, linked or voided, and the reviewer is pointed at the case that exists. Adopting let two requests share one
  // draft (the creator then voided what the adopter had linked, R7-B1), attached another guard's case (R7-B2) and named a burned blotter number (R7-B4).
  describe('the draft insert meets an existing live case for the violation (23505)', () => {
    const DUP = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
    beforeEach(() => {
      mocks.results['ias_records.insert'] = DUP
      mocks.results['ias_records.select'] = { data: { blotter_case_no: 'IAS-2026-0042' }, error: null }
    })

    it('refuses naming the existing live case, and links, voids and resets nothing', async () => {
      const r = await createIASFromBioViolation('v1')
      expect(r).toEqual({ ok: false, error: 'This violation already has an active IAS case (IAS-2026-0042). Open that case instead of escalating again.' })
      expect(mocks.rpcCalls).toEqual([])
      expect(mocks.writes.some((w) => w.table === 'ias_records' && w.op !== 'select')).toBe(false)
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op !== 'select')).toBe(false)
      // the existing case is found by ONE read: biometric source, this violation, not voided
      expect(mocks.reads.filter((x) => x === 'ias_records.select')).toHaveLength(1)
    })

    it('never names the blotter number the rejected draft burned', async () => {
      const r = await createIASFromBioViolation('v1')
      expect((r as { error: string }).error).not.toContain(formatBlotterCase(2026, 7))
    })

    // R9-B3: a lookup that ERRORS proves nothing about a live case (a 23505 may be a blotter-number collision): never "an active case exists, open that".
    it('R9-B3: when the existing case cannot be read, says the check failed and to retry, never that an active case exists', async () => {
      mocks.results['ias_records.select'] = { data: null, error: { message: 'down' } }
      const r = await createIASFromBioViolation('v1')
      expect(r).toEqual({ ok: false, error: 'Could not check for an existing IAS case. Go back to the batch queue and try again.' })
      expect(mocks.rpcCalls).toEqual([])
    })

    // R8-B4: ias_records.blotter_case_no is unique on its own, so a 23505 does not prove a live case names THIS violation. A lookup that succeeds and finds none is a
    // retryable filing failure (the sibling single-post-recon action's "Failed to create"), never "an active case exists, open that".
    it('R8-B4: a 23505 with no live case for this violation (a blotter-number collision) is a retryable filing failure, not an active-case refusal', async () => {
      mocks.results['ias_records.select'] = { data: null, error: null }
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).toMatch(/^Failed to create IAS draft/)
      expect((r as { error: string }).error).toMatch(/try again/i)
      expect((r as { error: string }).error).not.toMatch(/active IAS case/i)
      expect(mocks.rpcCalls).toEqual([])
    })
  })

  // R7-B1: nobody else can link THIS call's draft, but a link whose response was lost may have committed. The decision re-reads the violation WITH its case in one request.
  describe('after a link that errored or changed no row: re-read the violation with its case (one request)', () => {
    const own = (voidedAt: string | null = null) => ({ data: { ias_id: 'ias-1', status: 'escalated', ias_records: { id: 'ias-1', blotter_case_no: 'IAS-2026-0007', voided_at: voidedAt } }, error: null })
    const other = { data: { ias_id: 'ias-other', status: 'escalated', ias_records: { id: 'ias-other', blotter_case_no: 'IAS-2026-0003', voided_at: null } }, error: null }
    const voidedOwnWrites = () => mocks.writes.filter((w) => w.table === 'ias_records' && w.op === 'update')

    it('the violation points at this live draft (link changed no row): success, nothing voided', async () => {
      mocks.results[LINK] = { data: 0, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, own()]
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
      expect(voidedOwnWrites()).toEqual([])
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
    })

    it('another live case holds the link: voids only this draft and refuses naming that case', async () => {
      mocks.results[LINK] = { data: 0, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, other]
      const r = await createIASFromBioViolation('v1')
      expect(r).toEqual({ ok: false, error: 'This violation already has an active IAS case (IAS-2026-0003). Open that case instead of escalating again.' })
      const voids = voidedOwnWrites()
      expect(voids).toHaveLength(1)
      expect(voids[0].filters).toContainEqual(['id', 'ias-1'])
      expect(mocks.writes.some((w) => w.table === 'ias_records' && w.filters.some(([, x]) => x === 'ias-other'))).toBe(false)
    })

    // R7-B3 / R9-B2: a violation still linked to this draft while the draft is voided (an editor voided it and its cleanup failed) is not success, and it is reset through the
    // case-locked function, as the signed-in reviewer, never by a second void + link clearing (an editor may have reopened the case since the re-read).
    const RESET = 'rpc.reset_biometric_violation_voided_link'
    it('R9-B2: the violation still points at this draft but the draft is voided: resets through the function, no void, no link clearing, not success', async () => {
      mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
      mocks.results[RESET] = { data: 1, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, own('2026-12-09T00:00:00Z')]
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect(mocks.rpcCalls).toContainEqual(['reset_biometric_violation_voided_link', { p_violation_id: 'v1', p_ias_id: 'ias-1', p_actor: 'admin-1' }])
      expect(voidedOwnWrites()).toEqual([])
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
      expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'c' }))
    })

    it('R9-B2: an editor reopened the case in between (the reset changed 0 rows): no void, no link clearing; answers with the live case', async () => {
      mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
      mocks.results[RESET] = { data: 0, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, own('2026-12-09T00:00:00Z'), own()]
      expect(await createIASFromBioViolation('v1')).toEqual({ ok: true, iasId: 'ias-1' })
      expect(voidedOwnWrites()).toEqual([])
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
    })

    it('R9-B2: the reset fails: an actionable error, no void, no link clearing', async () => {
      mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
      mocks.results[RESET] = { data: null, error: { message: 'down' } }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, own('2026-12-09T00:00:00Z')]
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect(voidedOwnWrites()).toEqual([])
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
    })

    // R8-B2: a discipline editor voided this draft (their voided_at / voided_by / void_reason) before the re-read, and the link never landed: the auto-void must not overwrite it, but the cleanup still runs.
    // R9-B1: it changed no row, so this reviewer logs no void either (the log would credit them with the editor's void).
    it('R9-B1: the draft was already voided by someone else (0 rows changed): keeps the original void, logs no ias.void, and the violation cleanup still runs', async () => {
      mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
      mocks.results['ias_records.update'] = { data: [], error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, { data: { ias_id: null, status: 'pending', ias_records: null }, error: null }]
      await createIASFromBioViolation('v1')
      const voids = voidedOwnWrites()
      expect(voids).toHaveLength(1)
      expect(voids[0].filters).toContainEqual(['voided_at is', null])
      expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update' && w.filters.some(([c, x]) => c === 'ias_id' && x === 'ias-1'))).toBe(true)
      expect(logAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'c' }))
    })

    it('R9-B1: a void that changed the draft (1 row) logs ias.void once, as this reviewer', async () => {
      mocks.results[LINK] = { data: 0, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, { data: { ias_id: null, status: 'pending', ias_records: null }, error: null }]
      await createIASFromBioViolation('v1')
      const logs = vi.mocked(logAuditEvent).mock.calls.filter(([e]) => (e as { action: string }).action === 'c')
      expect(logs).toHaveLength(1)
      expect(logs[0][0]).toMatchObject({ resourceId: 'ias-1', metadata: expect.objectContaining({ void_failed: false }) })
    })

    // R8-B3: the violation was deleted while the draft was being filed (ias_records.source_id is a soft reference): an empty re-read is not a failed read; our own draft is voided.
    it('R8-B3: the re-read finds no violation (deleted during filing): voids this draft, refuses "Violation not found."', async () => {
      mocks.results[LINK] = { data: 0, error: null }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, { data: null, error: null }]
      const r = await createIASFromBioViolation('v1')
      expect(r).toEqual({ ok: false, error: 'Violation not found.' })
      const voids = voidedOwnWrites()
      expect(voids).toHaveLength(1)
      expect(voids[0].filters).toContainEqual(['id', 'ias-1'])
      expect(voids[0].filters).toContainEqual(['voided_at is', null])
    })

    it('the re-read cannot return the linked case: not success, nothing voided', async () => {
      mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
      mocks.seq['biometric_violations.select'] = [{ data: violation, error: null }, { data: { ias_id: 'ias-1', status: 'escalated', ias_records: null }, error: null }]
      const r = await createIASFromBioViolation('v1')
      expect(r).toMatchObject({ ok: false })
      expect(voidedOwnWrites()).toEqual([])
    })
  })

  // R3-F1 (#3330): the auto-void used to be a plain ias_records update, so a violation that got linked to the draft afterwards stayed escalated to a voided
  // case. It now runs the cleanup voidIas runs (reset the violations pointing at that case to pending, ias_id NULL), after the void, in that order.
  it('after voiding its draft resets any violation pointing at it, the cleanup voidIas runs, void first', async () => {
    mocks.results[LINK] = { data: null, error: { message: 'fetch failed' } }
    mocks.seq['biometric_violations.select'] = [
      { data: violation, error: null },
      { data: { ias_id: null, status: 'pending', ias_records: null }, error: null },
    ]
    mocks.results['biometric_violations.update'] = { data: null, error: null }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    const voidAt = mocks.writes.findIndex((w) => w.table === 'ias_records' && w.op === 'update' && w.filters.some(([c, x]) => c === 'id' && x === 'ias-1'))
    const cleanAt = mocks.writes.findIndex((w) => w.table === 'biometric_violations' && w.op === 'update' && w.filters.some(([c, x]) => c === 'ias_id' && x === 'ias-1'))
    expect(voidAt).toBeGreaterThanOrEqual(0)
    expect(cleanAt).toBeGreaterThan(voidAt)
  })

  it('runs no violation cleanup when the void itself failed (voidIas stops there too)', async () => {
    mocks.results[LINK] = { data: 0, error: null }
    mocks.results['ias_records.update'] = { data: null, error: { message: 'down' } }
    await createIASFromBioViolation('v1')
    expect(mocks.writes.some((w) => w.table === 'biometric_violations' && w.op === 'update')).toBe(false)
  })

  // R4-B3: a void that failed leaves an active unlinked case; the message must say so and name it, not claim it was cancelled.
  it('names the case and says it must be voided by hand when the void itself fails', async () => {
    mocks.results[LINK] = { data: 0, error: null }
    mocks.results['ias_records.update'] = { data: null, error: { message: 'down' } }
    const r = await createIASFromBioViolation('v1')
    expect(r).toMatchObject({ ok: false })
    const msg = (r as { error: string }).error
    expect(msg).toContain(formatBlotterCase(2026, 7))
    expect(msg).toMatch(/by hand/i)
    expect(msg).not.toMatch(/cancelled/i)
  })
})

describe('publishViolations: one database call does the whole publish', () => {
  // The old two-write shape (flip, then resolve, then re-read the site) is gone: a failure between the writes left a published
  // batch with pending violations and no Publish button, and a replayed publish resolved violations created since (R4-B4..B6).
  // The publish row is written by the database in the publish transaction (trigger on biometric_import_batches.status); an app-side row would be a duplicate.
  it('calls publish_biometric_batch once as the service role with p_actor and p_audit, writes no table itself, and writes no publish audit itself', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: null }
    expect(await publishViolations('b1')).toEqual({ ok: true })
    expect(mocks.rpcCalls).toEqual([['publish_biometric_batch', {
      p_batch_id: 'b1', p_actor: 'admin-1',
      p_audit: { actor_email: 'Admin@Example.Test', actor_role: 'super_admin', ip: '203.0.113.9', user_agent: 'vitest-agent' },
    }]])
    expect(mocks.sessionRpcCalls).toEqual([])
    expect(mocks.writes).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('calls no function when the audit actor cannot be resolved to the signed-in admin', async () => {
    mocks.actor = { id: 'someone-else', email: 'x@example.test', role: 'admin' }
    expect(await publishViolations('b1')).toMatchObject({ ok: false })
    expect(mocks.rpcCalls).toEqual([])
  })

  it('shows the function\'s own wording for a refusal (not ready / already published / moved) and audits nothing', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: { code: 'P0001', message: 'This batch is not ready to publish (it may still be uploading or already published).' } }
    const r = await publishViolations('b1')
    expect(r).toEqual({ ok: false, error: 'This batch is not ready to publish (it may still be uploading or already published).' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('reports a definite database refusal with a fixed sentence (no raw text), re-reads nothing and audits nothing', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const r = await publishViolations('b1')
    expect(r).toEqual({ ok: false, error: 'Publish failed. Nothing was changed; try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('says the batch is still ready when a lost response is followed by a re-read that shows it unpublished', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: { message: 'fetch failed' } }
    mocks.results['biometric_import_batches.select'] = { data: { status: 'ready' }, error: null }
    const r = await publishViolations('b1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/still ready.*try again/i)
    expect((r as { error: string }).error).not.toMatch(/fetch failed/)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // R5-B3: the publish may have committed with only its response lost; "Nothing was changed" would be false.
  // #3289: the re-read may show a batch ANOTHER reviewer published while this call never reached the database; logging a publish row
  // here would be a second event under the wrong reviewer. The one row is the database's, written with the publish under its own actor.
  it('reports ok but writes no publish audit when the call errored and the batch reads as published', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: { message: 'fetch failed' } }
    mocks.results['biometric_import_batches.select'] = { data: { status: 'published' }, error: null }
    expect(await publishViolations('b1')).toEqual({ ok: true })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('says the outcome is uncertain (never "nothing was changed") when the call errored and the re-read failed', async () => {
    mocks.results['rpc.publish_biometric_batch'] = { data: null, error: { message: 'fetch failed' } }
    mocks.results['biometric_import_batches.select'] = { data: null, error: { message: 'connection reset' } }
    const r = await publishViolations('b1')
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toMatch(/uncertain|could not be confirmed/i)
    expect((r as { error: string }).error).not.toMatch(/nothing was changed/i)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

// R3-B5: the TypeScript union does not validate a server-action payload. A request carrying the removed 'escalate_to_ias' (or junk) used to reach the update with
// status undefined, which wrote resolved_action 'escalate_to_ias' and the reviewer fields on a pending violation and returned success, with no case.
describe('resolveBioViolation: unsupported actions', () => {
  beforeEach(() => { mocks.results['biometric_violations.update'] = { data: null, error: null } })

  it.each(['escalate_to_ias', 'junk', 'constructor', '__proto__'])('refuses %s and writes nothing', async (action) => {
    const r = await resolveBioViolation('v1', action as never, 'note')
    expect(r).toMatchObject({ ok: false })
    expect(mocks.writes).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('still writes a supported action', async () => {
    expect(await resolveBioViolation('v1', 'acknowledge', 'ok')).toEqual({ ok: true })
    expect(mocks.writes.filter((w) => w.table === 'biometric_violations' && w.op === 'update')).toHaveLength(1)
  })
})
