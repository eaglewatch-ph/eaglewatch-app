// app/dashboard/reports/securityassistant/_shared/__tests__/ai-grammar-rates.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertActiveAccount = vi.hoisted(() => vi.fn())
const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const userRange = vi.hoisted(() => vi.fn())
// The viewer's cookie-client rpc: ai_grammar_viewer_reads_all (#1650). Default false = the pre-read path.
const userRpc = vi.hoisted(() => vi.fn())
const userCalls = vi.hoisted(() => [] as unknown[][])

vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
// The viewer's OWN cookie client (RLS applies): the readable-UIR-ids read. Every chained call is recorded in userCalls.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'is', 'gte', 'lt', 'eq', 'order']) q[m] = (...a: unknown[]) => { userCalls.push([m, ...a]); return q }
    q.range = (...a: unknown[]) => { userCalls.push(['range', ...a]); return userRange() }
    q.rpc = (...a: unknown[]) => userRpc(...a)
    return q
  },
}))

import { getUirGuardCorrectionRates, getGuardCoaching } from '../ai-grammar-actions'

const RANGE = { from: '2026-09-01', toExclusive: '2026-10-01' }
const G1 = '11111111-1111-4111-8111-111111111111'
const EMPTY_COACHING = { categories: {}, monthlyTrend: [], pairs: [] }
// The ids the viewer's RLS lets them read: the RPCs must receive EXACTLY these as p_report_ids.
const READABLE = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
const readableRows = (ids: string[]) => ({ data: ids.map((id) => ({ id })), error: null, status: 200 })

beforeEach(() => {
  vi.clearAllMocks()
  userCalls.length = 0
  userRange.mockResolvedValue(readableRows(READABLE))
  userRpc.mockResolvedValue({ data: false, error: null })
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
  requireSectionView.mockResolvedValue({ ok: true, access: {} })
  rpc.mockResolvedValue({ data: [{ guard_id: 'g1', checked: 10, proposed: 6, accepted: 4 }], error: null })
})

describe('getUirGuardCorrectionRates', () => {
  it('an admin passes NULL scope arrays (sees every guard)', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_uir_guard_rates', expect.objectContaining({ p_store_ids: null, p_detachment_ids: null }))
  })
  it('a non-admin SA passes their OWN store/detachment ids, never null', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] })
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_uir_guard_rates', expect.objectContaining({ p_store_ids: ['s1'], p_detachment_ids: ['d1'] }))
  })
  it('a non-admin with only ONE scope array present sends the other as [], never null/undefined', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: undefined, detachmentIds: ['d1'] })
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_uir_guard_rates', expect.objectContaining({ p_store_ids: [], p_detachment_ids: ['d1'] }))
  })
  it.each([
    ['both null', null, null],
    ['both undefined', undefined, undefined],
    ['both empty (an SA with no assignments)', [], []],
  ])('FAIL CLOSED: a non-admin whose scope is %s is refused — the RPC (null,null = ALL guards) is never called', async (_n, storeIds, detachmentIds) => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds, detachmentIds })
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ ok: true, data: [] })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('contract-v2 #5: dates are converted through phtDayBoundsUtc, never forwarded raw — September 1 starts at Aug 31 16:00 UTC (PHT midnight), and the EXCLUSIVE upper bound is October 1 PHT midnight, not September 30 23:59:59 UTC', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_uir_guard_rates', expect.objectContaining({
      p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z',
    }))
  })
  it('an inactive account gets refused before requireSaOrAdmin is consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getUirGuardCorrectionRates({ from: '2026-09-01', toExclusive: '2026-09-02' })).toMatchObject({ error: expect.any(String) })
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
  })
  it('a classification with no VIEW access to reports-sa gets an empty result, no RPC call', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    requireSectionView.mockResolvedValue({ ok: false, error: 'denied' })
    expect(await getUirGuardCorrectionRates({ from: '2026-09-01', toExclusive: '2026-09-02' })).toEqual({ ok: true, data: [] })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an admin with reports-sa but NOT reports-admin (UIR Statistics permission) gets an empty result, no RPC', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    requireSectionView.mockImplementation(async (key: string) => (key === 'reports-admin' ? { ok: false, error: 'denied' } : { ok: true, access: {} }))
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ ok: true, data: [] })
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ ok: true, data: EMPTY_COACHING })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an admin with BOTH reports-sa and reports-admin reaches the RPC', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    requireSectionView.mockImplementation(async () => ({ ok: true, access: {} }))
    await getUirGuardCorrectionRates(RANGE)
    expect(requireSectionView).toHaveBeenCalledWith('reports-admin')
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a non-admin SA is not asked for reports-admin', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1'], detachmentIds: [] })
    requireSectionView.mockImplementation(async (key: string) => (key === 'reports-admin' ? { ok: false, error: 'denied' } : { ok: true, access: {} }))
    await getUirGuardCorrectionRates(RANGE)
    expect(requireSectionView).not.toHaveBeenCalledWith('reports-admin')
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a guard / supervisor (requireSaOrAdmin throws Forbidden) gets an empty result, no RPC call', async () => {
    requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ ok: true, data: [] })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('re-throws a NEXT_REDIRECT from requireSaOrAdmin (signed-out) instead of swallowing it', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    requireSaOrAdmin.mockRejectedValue(redirect)
    await expect(getUirGuardCorrectionRates(RANGE)).rejects.toBe(redirect)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an unexpected (non-denial) failure surfaces as a plain error, never as an empty "no data" result', async () => {
    requireSaOrAdmin.mockRejectedValue(new Error('connection reset'))
    expect(await getUirGuardCorrectionRates(RANGE)).toMatchObject({ error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a malformed date range is refused before any RPC call', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    for (const bad of [
      { from: 'nope', toExclusive: '2026-10-01' },
      { from: '2026-09-01', toExclusive: '2026-13-45' },
      { from: '2026-10-01', toExclusive: '2026-09-01' },
      { from: '2026-09-01', toExclusive: '2026-09-01' },
      { from: '2024-01-01', toExclusive: '2026-01-01' }, // longer than the 400-day cap
      null,
    ]) {
      expect(await getUirGuardCorrectionRates(bad as never)).toMatchObject({ error: expect.any(String) })
    }
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an RPC error is returned as an error, not swallowed', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ error: "Couldn't load correction rates. Try again." }) // never the raw DB text
  })
  it('maps the RPC rows to camelCase numbers', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ ok: true, data: [{ guardId: 'g1', checked: 10, proposed: 6, accepted: 4 }] })
  })
})

describe('getGuardCoaching', () => {
  it('scopes exactly like the rates action and returns the RPC payload', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds: ['s1'], detachmentIds: [] })
    rpc.mockResolvedValue({ data: { categories: { grammar: 3 }, monthlyTrend: [], pairs: [] }, error: null })
    const r = await getGuardCoaching(G1, RANGE)
    expect(r).toMatchObject({ ok: true, data: { categories: { grammar: 3 } } })
    expect(rpc).toHaveBeenCalledWith('ai_grammar_guard_coaching', expect.objectContaining({
      p_guard_id: G1, p_store_ids: ['s1'], p_detachment_ids: [],
      p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z',
    }))
  })
  it('an admin passes NULL scope arrays', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: ['x'], detachmentIds: [] })
    await getGuardCoaching(G1, RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_guard_coaching', expect.objectContaining({ p_store_ids: null, p_detachment_ids: null }))
  })
  it.each([
    ['both null', null, null],
    ['both undefined', undefined, undefined],
    ['both empty', [], []],
  ])('FAIL CLOSED: a non-admin whose scope is %s is refused — the RPC is never called', async (_n, storeIds, detachmentIds) => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: false, storeIds, detachmentIds })
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ ok: true, data: EMPTY_COACHING })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an inactive account is refused before any role gate; a guard/supervisor and a no-view classification get empty data with no RPC', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await getGuardCoaching(G1, RANGE)).toMatchObject({ error: expect.any(String) })
    expect(requireSaOrAdmin).not.toHaveBeenCalled()
    assertActiveAccount.mockResolvedValue({ ok: true, userId: 'u1' })
    requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ ok: true, data: EMPTY_COACHING })
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    requireSectionView.mockResolvedValue({ ok: false, error: 'denied' })
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ ok: true, data: EMPTY_COACHING })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('re-throws a NEXT_REDIRECT', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    requireSaOrAdmin.mockRejectedValue(redirect)
    await expect(getGuardCoaching(G1, RANGE)).rejects.toBe(redirect)
  })
  it('a non-UUID guard id is refused before any RPC call', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    expect(await getGuardCoaching('not-a-uuid', RANGE)).toMatchObject({ error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('an RPC error is returned as an error', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ error: "Couldn't load coaching data. Try again." }) // never the raw DB text
  })
})

// The UIR twin of the CI readable-ids rule. resolveRatesScope is own + head-client stores/detachments, but the
// guard_uirs SELECT policy ("guard_uirs: read scoped") has no head-client arm: an SA-only head SA would otherwise get
// counts and narrative text for UIRs they cannot open. The report set is what the VIEWER can SELECT; the scope arrays
// only narrow it further. MUTATIONS (performed, then reverted): drop p_report_ids from the rates RPC body -> the
// "exactly" and head-SA rates cases red; call the RPC on an empty read -> the empty cases red.
describe('only UIRs the caller can read (RLS) reach the rates / coaching RPCs', () => {
  const HEAD_SA = { isAdmin: false, storeIds: ['s1', 's-head-client'], detachmentIds: ['d1', 'd-head-client'] }
  it('rates, head SA: the scope covers a peer UIR the RLS read does not return -> the RPC gets EXACTLY p_report_ids [X]', async () => {
    requireSaOrAdmin.mockResolvedValue(HEAD_SA)
    userRange.mockResolvedValue(readableRows([READABLE[0]]))
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_uir_guard_rates', {
      p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z',
      p_store_ids: ['s1', 's-head-client'], p_detachment_ids: ['d1', 'd-head-client'], p_report_ids: [READABLE[0]], p_all_readable: false,
    }])
  })
  it('coaching, head SA: the RPC gets EXACTLY the readable ids for that guard', async () => {
    requireSaOrAdmin.mockResolvedValue(HEAD_SA)
    userRange.mockResolvedValue(readableRows([READABLE[1]]))
    rpc.mockResolvedValue({ data: EMPTY_COACHING, error: null })
    await getGuardCoaching(G1, RANGE)
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_guard_coaching', {
      p_guard_id: G1, p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z',
      p_store_ids: ['s1', 's-head-client'], p_detachment_ids: ['d1', 'd-head-client'], p_report_ids: [READABLE[1]], p_all_readable: false,
    }])
  })
  it('the rates read uses the viewer\'s client over live UIRs in the same PHT window, id-ordered, with no guard filter', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    await getUirGuardCorrectionRates(RANGE)
    expect(userCalls).toEqual([
      ['from', 'guard_uirs'], ['select', 'id'], ['is', 'deleted_at', null],
      ['gte', 'incident_date', '2026-08-31T16:00:00.000Z'], ['lt', 'incident_date', '2026-09-30T16:00:00.000Z'],
      ['order', 'id', { ascending: true }], ['range', 0, 999],
    ])
  })
  it('the coaching read adds the guard filter', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    rpc.mockResolvedValue({ data: EMPTY_COACHING, error: null })
    await getGuardCoaching(G1, RANGE)
    expect(userCalls).toContainEqual(['eq', 'guard_id', G1])
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
  })
  it('an admin is not special-cased: the RLS read still decides the ids', async () => {
    requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] })
    userRange.mockResolvedValue(readableRows([READABLE[1]]))
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_uir_guard_rates', expect.objectContaining({ p_store_ids: null, p_detachment_ids: null, p_report_ids: [READABLE[1]] }))
  })
  it('zero readable UIRs -> { ok: true, data: ... } empty and the RPC is NOT called (rates and coaching)', async () => {
    requireSaOrAdmin.mockResolvedValue(HEAD_SA)
    userRange.mockResolvedValue(readableRows([]))
    expect(await getUirGuardCorrectionRates(RANGE)).toEqual({ ok: true, data: [] })
    expect(await getGuardCoaching(G1, RANGE)).toEqual({ ok: true, data: EMPTY_COACHING })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a read error -> the fixed string, the RPC is NOT called, the error text is not leaked, a constant message is logged', async () => {
    requireSaOrAdmin.mockResolvedValue(HEAD_SA)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    userRange.mockResolvedValue({ data: null, error: { message: 'permission denied for table secret_table', code: '42501' }, status: 403 })
    const rates = await getUirGuardCorrectionRates(RANGE)
    const coaching = await getGuardCoaching(G1, RANGE)
    expect(rates).toEqual({ error: "Couldn't load correction rates. Try again." })
    expect(coaching).toEqual({ error: "Couldn't load coaching data. Try again." })
    expect(JSON.stringify([rates, coaching])).not.toContain('secret_table')
    expect(rpc).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith('[ai-grammar] readable UIR ids failed', { error: expect.any(Error) })
    spy.mockRestore()
  })
  it('a denied viewer never reaches the read (no wasted query)', async () => {
    requireSaOrAdmin.mockRejectedValue(new Error('Forbidden: SA or admin role required'))
    await getUirGuardCorrectionRates(RANGE)
    await getGuardCoaching(G1, RANGE)
    expect(userCalls).toEqual([])
  })
})

// #1650: a viewer whose RLS reads every row (admin tier / supervisor) skips the readable-id pre-read; the RPC gets
// p_report_ids null + p_all_readable true. Anything but an exact boolean true (error, non-boolean, throw) keeps today's path.
// MUTATIONS (performed, then reverted): trust a truthy non-boolean -> the non-boolean case red; send p_all_readable true
// on a failed check -> the error/throw cases red; pre-read anyway -> the "no table select" case red.
describe('getUirGuardCorrectionRates: read-all shortcut (#1650)', () => {
  beforeEach(() => { requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] }) })
  const expectedArgs = { p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z', p_store_ids: null, p_detachment_ids: null }
  it('a read-all viewer: no guard_uirs select for ids, the check is asked about "uir", the RPC gets p_report_ids null + p_all_readable true', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    await getUirGuardCorrectionRates(RANGE)
    expect(userRpc).toHaveBeenCalledWith('ai_grammar_viewer_reads_all', { p_kind: 'uir' })
    expect(userCalls).toEqual([])
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_uir_guard_rates', { ...expectedArgs, p_report_ids: null, p_all_readable: true }])
  })
  it('a read-all viewer still reaches the RPC when the window has no reports (the DB decides, not a pre-read)', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    userRange.mockResolvedValue(readableRows([]))
    await getUirGuardCorrectionRates(RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a non-read-all viewer: pre-read as before, the RPC gets the readable ids + p_all_readable false', async () => {
    userRpc.mockResolvedValue({ data: false, error: null })
    await getUirGuardCorrectionRates(RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_uir_guard_rates', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
  })
  it.each([
    ['a non-boolean answer', { data: 'true', error: null }],
    ['a null answer', { data: null, error: null }],
    ['an RPC error (even with data true)', { data: true, error: { message: 'boom', code: '42883' } }],
  ])('getUirGuardCorrectionRates: %s -> falls back to the pre-read path with p_all_readable false', async (_n, answer) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    userRpc.mockResolvedValue(answer)
    await getUirGuardCorrectionRates(RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_uir_guard_rates', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    spy.mockRestore()
  })
  it('the check throwing -> falls back to the pre-read path, logs a constant message + the Error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = new Error('network down')
    userRpc.mockRejectedValue(boom)
    await getUirGuardCorrectionRates(RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_uir_guard_rates', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    expect(spy).toHaveBeenCalledWith('[ai-grammar] viewer reads-all check failed', { error: boom })
    spy.mockRestore()
  })
  it('the check re-throws a Next control-flow error instead of swallowing it', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    userRpc.mockRejectedValue(redirect)
    await expect(getUirGuardCorrectionRates(RANGE)).rejects.toBe(redirect)
    expect(rpc).not.toHaveBeenCalled()
  })
})

// #1650: a viewer whose RLS reads every row (admin tier / supervisor) skips the readable-id pre-read; the RPC gets
// p_report_ids null + p_all_readable true. Anything but an exact boolean true (error, non-boolean, throw) keeps today's path.
// MUTATIONS (performed, then reverted): trust a truthy non-boolean -> the non-boolean case red; send p_all_readable true
// on a failed check -> the error/throw cases red; pre-read anyway -> the "no table select" case red.
describe('getGuardCoaching: read-all shortcut (#1650)', () => {
  beforeEach(() => { requireSaOrAdmin.mockResolvedValue({ isAdmin: true, storeIds: [], detachmentIds: [] }); rpc.mockResolvedValue({ data: EMPTY_COACHING, error: null }) })
  const expectedArgs = { p_guard_id: G1, p_from: '2026-08-31T16:00:00.000Z', p_to: '2026-09-30T16:00:00.000Z', p_store_ids: null, p_detachment_ids: null }
  it('a read-all viewer: no guard_uirs select for ids, the check is asked about "uir", the RPC gets p_report_ids null + p_all_readable true', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    await getGuardCoaching(G1, RANGE)
    expect(userRpc).toHaveBeenCalledWith('ai_grammar_viewer_reads_all', { p_kind: 'uir' })
    expect(userCalls).toEqual([])
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_guard_coaching', { ...expectedArgs, p_report_ids: null, p_all_readable: true }])
  })
  it('a read-all viewer still reaches the RPC when the window has no reports (the DB decides, not a pre-read)', async () => {
    userRpc.mockResolvedValue({ data: true, error: null })
    userRange.mockResolvedValue(readableRows([]))
    await getGuardCoaching(G1, RANGE)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a non-read-all viewer: pre-read as before, the RPC gets the readable ids + p_all_readable false', async () => {
    userRpc.mockResolvedValue({ data: false, error: null })
    await getGuardCoaching(G1, RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_guard_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
  })
  it.each([
    ['a non-boolean answer', { data: 'true', error: null }],
    ['a null answer', { data: null, error: null }],
    ['an RPC error (even with data true)', { data: true, error: { message: 'boom', code: '42883' } }],
  ])('getGuardCoaching: %s -> falls back to the pre-read path with p_all_readable false', async (_n, answer) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    userRpc.mockResolvedValue(answer)
    await getGuardCoaching(G1, RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_guard_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    spy.mockRestore()
  })
  it('the check throwing -> falls back to the pre-read path, logs a constant message + the Error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const boom = new Error('network down')
    userRpc.mockRejectedValue(boom)
    await getGuardCoaching(G1, RANGE)
    expect(userCalls[0]).toEqual(['from', 'guard_uirs'])
    expect(rpc.mock.calls[0]).toEqual(['ai_grammar_guard_coaching', { ...expectedArgs, p_report_ids: READABLE, p_all_readable: false }])
    expect(spy).toHaveBeenCalledWith('[ai-grammar] viewer reads-all check failed', { error: boom })
    spy.mockRestore()
  })
  it('the check re-throws a Next control-flow error instead of swallowing it', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    userRpc.mockRejectedValue(redirect)
    await expect(getGuardCoaching(G1, RANGE)).rejects.toBe(redirect)
    expect(rpc).not.toHaveBeenCalled()
  })
})
