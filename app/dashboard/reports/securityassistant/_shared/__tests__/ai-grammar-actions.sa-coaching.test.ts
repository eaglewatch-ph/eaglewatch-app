// app/dashboard/reports/securityassistant/_shared/__tests__/ai-grammar-actions.sa-coaching.test.ts
//
// getSaCoaching: the CI review switch (modeAllows) AND the shared rates scope (resolveRatesScope) gate the RPC; every
// deny reads as the empty coaching shape and the RPC is not called. The RPC is mocked; nothing here can make a model call.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertActiveAccount = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const getGrammarModes = vi.hoisted(() => vi.fn())
const getAdminAccess = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const userRange = vi.hoisted(() => vi.fn())
// The viewer's cookie-client rpc: ai_grammar_viewer_reads_all (#1650). Default false = the pre-read path.
const userRpc = vi.hoisted(() => vi.fn())
const userCalls = vi.hoisted(() => [] as unknown[][])

vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess }))
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes, grammarConfigured: () => true }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
// The viewer's OWN cookie client (RLS applies): the readable-CI-ids read. Every chained call is recorded in userCalls.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'is', 'gte', 'lt', 'eq', 'order']) q[m] = (...a: unknown[]) => { userCalls.push([m, ...a]); return q }
    q.range = (...a: unknown[]) => { userCalls.push(['range', ...a]); return userRange() }
    q.rpc = (...a: unknown[]) => userRpc(...a)
    return q
  },
}))

import { getSaCoaching } from '../ai-grammar-actions'

const SA = '11111111-1111-4111-8111-111111111111'
const RANGE = { from: '2026-09-01', toExclusive: '2026-10-01' }
const MODES = { ci_review: 'on', uir_review: 'on', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
const ADMIN = { isAdmin: true, storeIds: [], detachmentIds: [] }
const EMPTY = { ok: true, data: { categories: {}, monthlyTrend: [], pairs: [] } }
// The ids the viewer's RLS lets them read (R1-B1): the RPC must receive EXACTLY these as p_report_ids.
const READABLE = ['c0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002']
const readableRows = (ids: string[]) => ({ data: ids.map((id) => ({ id })), error: null, status: 200 })
const COACHING = { categories: { grammar: 3 }, monthlyTrend: [{ month: '2026-09', checked: 5, proposed: 2 }], pairs: [{ original: 'a', suggested: 'b' }] }

beforeEach(() => {
  vi.clearAllMocks()
  userCalls.length = 0
  userRange.mockResolvedValue(readableRows(READABLE))
  userRpc.mockResolvedValue({ data: false, error: null })
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
  requireSectionView.mockResolvedValue({ ok: true, access: {} })
  requireSaOrAdmin.mockResolvedValue(ADMIN)
  getGrammarModes.mockResolvedValue(MODES)
  getAdminAccess.mockResolvedValue({ isSuperAdmin: false })
  rpc.mockResolvedValue({ data: COACHING, error: null })
})

describe('getSaCoaching: allow', () => {
  it('an admin with ci_review on calls the RPC with p_sa_id, NULL scope arrays and PHT-converted bounds', async () => {
    expect(await getSaCoaching(SA, RANGE)).toEqual({ ok: true, data: COACHING })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_sa_coaching', {
      p_sa_id: SA, p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z', p_store_ids: null, p_detachment_ids: null,
      p_report_ids: READABLE, p_all_readable: false,
    })
  })
  it('a non-admin SA with a scope passes their OWN concrete arrays', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] })
    await getSaCoaching(SA, RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_sa_coaching', expect.objectContaining({ p_store_ids: ['s1'], p_detachment_ids: ['d1'] }))
  })
  it('Pilot + super-admin is allowed', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'pilot' })
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true })
    await getSaCoaching(SA, RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('null data is the same empty shape a denial returns (parity)', async () => {
    rpc.mockResolvedValue({ data: null, error: null })
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
  })
})

// R1-B1: the report set is what the VIEWER can SELECT (their own cookie client, RLS decides), not the broader scope.
// MUTATIONS (performed, then reverted): send the scope only (drop p_report_ids) -> the "exactly" case red; drop the sa_id
// filter from the read -> the sa_id case red; call the RPC on an empty read -> the empty case red.
describe('getSaCoaching: only CIs the caller can read (RLS) reach the RPC', () => {
  it('head SA reading a peer: the scope covers the peer\'s private incident but the RLS read returns only X -> p_report_ids is EXACTLY [X]', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1', 's-head-client'], detachmentIds: ['d1', 'd-head-client'] })
    userRange.mockResolvedValue(readableRows([READABLE[0]]))
    await getSaCoaching(SA, RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][1]).toEqual({
      p_sa_id: SA, p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z',
      p_store_ids: ['s1', 's-head-client'], p_detachment_ids: ['d1', 'd-head-client'], p_report_ids: [READABLE[0]], p_all_readable: false,
    })
  })
  it('the read is filtered by sa_id, over live CIs in the same PHT window, id-ordered, on the viewer\'s client', async () => {
    await getSaCoaching(SA, RANGE)
    expect(userCalls).toEqual([
      ['from', 'sa_critical_incidents'], ['select', 'id'], ['is', 'deleted_at', null],
      ['gte', 'incident_date', '2026-08-31T16:00:00.000Z'], ['lt', 'incident_date', '2026-09-30T16:00:00.000Z'],
      ['eq', 'sa_id', SA], ['order', 'id', { ascending: true }], ['range', 0, 999],
    ])
  })
  it('zero readable CIs -> the empty coaching shape and the RPC is NOT called', async () => {
    userRange.mockResolvedValue(readableRows([]))
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a read error -> the fixed string, the RPC is NOT called, the error text is not leaked, a constant message is logged', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    userRange.mockResolvedValue({ data: null, error: { message: 'permission denied for table secret_table', code: '42501' }, status: 403 })
    const res = await getSaCoaching(SA, RANGE)
    expect(res).toEqual({ error: "Couldn't load coaching data. Try again." })
    expect(JSON.stringify(res)).not.toContain('secret_table')
    expect(rpc).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith('[ai-grammar] readable CI ids failed', { error: expect.any(Error) })
    spy.mockRestore()
  })
})

describe('getSaCoaching: every deny is the empty shape and the RPC is NOT called', () => {
  // MUTATION: drop the ci_review modeAllows check -> the Off and Pilot cases red.
  it('ci_review Off', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'off' })
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('Pilot + non-super-admin', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, ci_review: 'pilot' })
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a supervisor (requireSaOrAdmin throws Forbidden)', async () => {
    requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an admin without reports-admin VIEW', async () => {
    requireSectionView.mockImplementation(async (key: string) => (key === 'reports-admin' ? { ok: false, error: 'denied' } : { ok: true, access: {} }))
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an SA with an empty scope on both axes (fail closed)', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: [], detachmentIds: [] })
    expect(await getSaCoaching(SA, RANGE)).toEqual(EMPTY)
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('getSaCoaching: refusals and failures', () => {
  it('an inactive account is refused before any other gate', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getSaCoaching(SA, RANGE)).toEqual({ error: 'inactive' })
    expect(getGrammarModes).not.toHaveBeenCalled()
  })
  it('a bad uuid or an invalid range is "Invalid request." before the switch is read', async () => {
    for (const [id, range] of [['abc', RANGE], ['../x', RANGE], [SA, { from: '2026-10-01', toExclusive: '2026-10-01' }], [SA, null]] as const) {
      expect(await getSaCoaching(id, range as never)).toEqual({ error: 'Invalid request.' })
    }
    expect(getGrammarModes).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an RPC error returns the fixed string, logs a constant message + the error object, and does not leak the text', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpc.mockResolvedValue({ data: null, error: new Error('relation "secret_table" does not exist') })
    const res = await getSaCoaching(SA, RANGE)
    expect(res).toEqual({ error: "Couldn't load coaching data. Try again." })
    expect(JSON.stringify(res)).not.toContain('secret_table')
    expect(spy).toHaveBeenCalledWith('[ai-grammar] ai_grammar_sa_coaching failed', { error: expect.any(Error) })
    spy.mockRestore()
  })
})

// #1650: a viewer whose RLS reads every row (admin tier / supervisor) skips the readable-id pre-read; the RPC gets
// p_report_ids null + p_all_readable true. Anything but an exact boolean true (error, non-boolean, throw) keeps today's path.
// MUTATIONS (performed, then reverted): trust a truthy non-boolean -> the non-boolean case red; send p_all_readable true
// on a failed check -> the error/throw cases red; pre-read anyway -> the "no table select" case red.
describe('getSaCoaching: read-all shortcut (#1650)', () => {
  
  const expectedArgs = { p_sa_id: SA, p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z', p_store_ids: null, p_detachment_ids: null }
  it('a read-all viewer: no sa_critical_incidents select for ids, the check is asked about "ci", the RPC gets p_report_ids null + p_all_readable true', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    await getSaCoaching(SA, RANGE)
    expect(userRpc).toHaveBeenCalledWith('ai_grammar_viewer_reads_all', { p_kind: 'ci' })
    expect(userCalls).toEqual([])
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_sa_coaching', { ...expectedArgs, p_report_ids: null, p_all_readable: true }])
  })
  it('a read-all viewer still reaches the RPC when the window has no reports (the DB decides, not a pre-read)', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    userRange.mockResolvedValue(readableRows([]))
    await getSaCoaching(SA, RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a non-read-all viewer: pre-read as before, the RPC gets the readable ids + p_all_readable false', async () => {
    userRpc.mockResolvedValue({ data: false, error: null })
    await getSaCoaching(SA, RANGE)
    expect(userCalls[0]).toEqual(['from', 'sa_critical_incidents'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_sa_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
  })
  it.each([
    ['a non-boolean answer', { data: 'true', error: null }],
    ['a null answer', { data: null, error: null }],
    ['an RPC error (even with data true)', { data: true, error: { message: 'boom', code: '42883' } }],
  ])('getSaCoaching: %s -> falls back to the pre-read path with p_all_readable false', async (_n, answer) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    userRpc.mockResolvedValue(answer)
    await getSaCoaching(SA, RANGE)
    expect(userCalls[0]).toEqual(['from', 'sa_critical_incidents'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_sa_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    spy.mockRestore()
  })
  it('the check throwing -> falls back to the pre-read path, logs a constant message + the Error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = new Error('network down')
    userRpc.mockRejectedValue(boom)
    await getSaCoaching(SA, RANGE)
    expect(userCalls[0]).toEqual(['from', 'sa_critical_incidents'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_sa_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    expect(spy).toHaveBeenCalledWith('[ai-grammar] viewer reads-all check failed', { error: boom })
    spy.mockRestore()
  })
  it('the check re-throws a Next control-flow error instead of swallowing it', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    userRpc.mockRejectedValue(redirect)
    await expect(getSaCoaching(SA, RANGE)).rejects.toBe(redirect)
    expect(rpc).not.toHaveBeenCalled()
  })
})
