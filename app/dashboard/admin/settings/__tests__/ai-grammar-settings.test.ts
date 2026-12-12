import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSuperAdminAction = vi.hoisted(() => vi.fn())
const assertActiveAccount = vi.hoisted(() => vi.fn())
const setGrammarMode = vi.hoisted(() => vi.fn())
const setBudgetCap = vi.hoisted(() => vi.fn())
const addPilotTester = vi.hoisted(() => vi.fn())
const removePilotTester = vi.hoisted(() => vi.fn())
const getPilotTesters = vi.hoisted(() => vi.fn())
const getBudgetState = vi.hoisted(() => vi.fn())
const getGrammarMetricsThisMonth = vi.hoisted(() => vi.fn())
const getGrammarSpendHistory = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const resolveAuditContext = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const revalidatePath = vi.hoisted(() => vi.fn())
const batchRow = vi.hoisted(() => ({ current: null as { created_at: string; status: string } | null }))

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSuperAdminAction, requireSettingsEditAction: vi.fn() }))
vi.mock('@/lib/ai-grammar/active', () => ({ assertActiveAccount }))
vi.mock('@/lib/ai-grammar/settings', () => ({ setGrammarMode, setBudgetCap, addPilotTester, removePilotTester, getPilotTesters, getBudgetState, getGrammarMetricsThisMonth, getGrammarSpendHistory }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent, resolveAuditContext, AUDIT_ACTIONS: { ai_grammar: { switch: 'ai_grammar.switch', budget: 'ai_grammar.budget', batch_release: 'ai_grammar.batch_release', pilot_tester_add: 'ai_grammar.pilot_tester_add', pilot_tester_remove: 'ai_grammar.pilot_tester_remove' } }, settings: {} }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: batchRow.current, error: null }) }) }) }) }) }))

import { saveAiGrammarMode, saveAiGrammarBudget, releaseUnknownGrammarBatch, addAiGrammarPilotTester, removeAiGrammarPilotTester, loadAiGrammarPilotTesters } from '../actions'

const TESTER = '66666666-7777-4888-8999-000000000000'
const BATCH = '11111111-2222-4333-8444-555555555555'
const FRESH_METRICS = { available: true, rows: [], month: { day: 10, daysInMonth: 30 } }
const FRESH_BUDGET = { capUsd: 50, spendUsd: 35, filingPaused: true, reviewPaused: false, unavailable: false }

beforeEach(() => {
  vi.clearAllMocks()
  requireSuperAdminAction.mockResolvedValue({ ok: true, userId: 'super-1' })
  assertActiveAccount.mockResolvedValue({ ok: true, userId: 'super-1' })
  setGrammarMode.mockResolvedValue({ ok: true, before: 'off' })
  setBudgetCap.mockResolvedValue({ ok: true, before: 50 })
  addPilotTester.mockResolvedValue({ ok: true, added: true })
  removePilotTester.mockResolvedValue({ ok: true, removed: true })
  getPilotTesters.mockResolvedValue({ testers: [{ userId: TESTER, email: 'tester+synthetic@example.com', fullName: 'Test Guard', addedAt: '2026-11-27T00:00:00Z' }], unavailable: false })
  resolveAuditContext.mockResolvedValue({ actor: { id: 'super-1', email: 'sa@example.test', role: 'super_admin' }, ip: '203.0.113.5', userAgent: 'vitest' })
  batchRow.current = { created_at: new Date(Date.now() - 72 * 3_600_000).toISOString(), status: 'unknown' }
  rpc.mockResolvedValue({ data: 4.75, error: null })
  getBudgetState.mockResolvedValue(FRESH_BUDGET)
  getGrammarMetricsThisMonth.mockResolvedValue(FRESH_METRICS)
  getGrammarSpendHistory.mockResolvedValue({ available: false })
})

describe('saveAiGrammarMode', () => {
  it('P1-1: an inactive account is refused BEFORE requireSuperAdminAction is even consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await saveAiGrammarMode('ci_review', 'on')).toEqual({ error: 'inactive' })
    expect(requireSuperAdminAction).not.toHaveBeenCalled()
    expect(setGrammarMode).not.toHaveBeenCalled()
  })
  it('refuses anyone who is not a super admin (admins and department managers included)', async () => {
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await saveAiGrammarMode('ci_review', 'on')).toEqual({ error: 'Forbidden — Super Admin only.' })
    expect(setGrammarMode).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('writes and audits before/after', async () => {
    expect(await saveAiGrammarMode('uir_review', 'pilot')).toEqual({ success: true })
    expect(setGrammarMode).toHaveBeenCalledWith('uir_review', 'pilot', 'super-1')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_grammar.switch', metadata: { kind: 'uir_review', before: 'off', after: 'pilot' } }))
    // The tab updates itself optimistically — no per-click full page re-render.
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('rejects unknown keys and modes', async () => {
    expect(await saveAiGrammarMode('not_a_key', 'on')).toMatchObject({ error: expect.any(String) })
    expect(await saveAiGrammarMode('ci_review', 'maybe')).toMatchObject({ error: expect.any(String) })
    expect(setGrammarMode).not.toHaveBeenCalled()
  })
  it('a failed write is an error and is NOT audited', async () => {
    setGrammarMode.mockResolvedValue({ ok: false, error: 'db down' })
    expect(await saveAiGrammarMode('ci_review', 'on')).toEqual({ error: 'db down' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

// #2546: the tester list decides who gets pilot features on live data, so only a super admin may change it.
describe.each([
  ['addAiGrammarPilotTester', addAiGrammarPilotTester, addPilotTester],
  ['removeAiGrammarPilotTester', removeAiGrammarPilotTester, removePilotTester],
] as const)('%s', (_name, action, write) => {
  it('an inactive account is refused BEFORE requireSuperAdminAction is consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await action(TESTER)).toEqual({ error: 'inactive' })
    expect(requireSuperAdminAction).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })
  it('refuses anyone who is not a super admin: no write, no audit', async () => {
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await action(TESTER)).toEqual({ error: 'Forbidden — Super Admin only.' })
    expect(write).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('rejects a malformed account id without writing', async () => {
    expect(await action('not-a-uuid')).toMatchObject({ error: expect.any(String) })
    expect(write).not.toHaveBeenCalled()
  })
  it('a super admin writes (the audit row rides in the same database call) and gets the fresh list back', async () => {
    const r = await action(TESTER)
    expect(r).toMatchObject({ success: true, roster: { testers: [{ userId: TESTER }], unavailable: false } })
    expect(write).toHaveBeenCalledWith(TESTER, 'super-1', { actor_email: 'sa@example.test', actor_role: 'super_admin', ip: '203.0.113.5', user_agent: 'vitest' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('an unresolvable or different session is refused before any write (the RPC cannot record it)', async () => {
    resolveAuditContext.mockResolvedValue({ actor: { role: 'anonymous' }, ip: null, userAgent: null })
    expect(await action(TESTER)).toMatchObject({ error: expect.any(String) })
    resolveAuditContext.mockResolvedValue({ actor: { id: 'someone-else', role: 'super_admin' }, ip: null, userAgent: null })
    expect(await action(TESTER)).toMatchObject({ error: expect.any(String) })
    expect(write).not.toHaveBeenCalled()
  })
  it('a session demoted to admin since the gate is refused before the write (only a resolved super_admin role may change the list)', async () => {
    resolveAuditContext.mockResolvedValue({ actor: { id: 'super-1', email: 'sa@example.test', role: 'admin' }, ip: null, userAgent: null })
    expect(await action(TESTER)).toMatchObject({ error: expect.any(String) })
    expect(write).not.toHaveBeenCalled()
  })
  it('a failed write is an error and is NOT audited', async () => {
    write.mockResolvedValue({ ok: false, error: 'db down' })
    expect(await action(TESTER)).toEqual({ error: 'db down' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('loadAiGrammarPilotTesters', () => {
  it('the roster (who is a tester) is only for an active super admin', async () => {
    expect(await loadAiGrammarPilotTesters()).toMatchObject({ roster: { unavailable: false } })
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await loadAiGrammarPilotTesters()).toEqual({ error: 'Forbidden — Super Admin only.' })
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await loadAiGrammarPilotTesters()).toEqual({ error: 'inactive' })
  })
})

describe('saveAiGrammarBudget', () => {
  it('P1-1: an inactive account is refused BEFORE requireSuperAdminAction is even consulted', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await saveAiGrammarBudget(75)).toEqual({ error: 'inactive' })
    expect(requireSuperAdminAction).not.toHaveBeenCalled()
    expect(setBudgetCap).not.toHaveBeenCalled()
  })
  it('refuses a non-super-admin without writing', async () => {
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await saveAiGrammarBudget(75)).toEqual({ error: 'Forbidden — Super Admin only.' })
    expect(setBudgetCap).not.toHaveBeenCalled()
  })
  it('super-admin-only, audited with the new cap', async () => {
    expect(await saveAiGrammarBudget(75)).toEqual({ success: true })
    expect(setBudgetCap).toHaveBeenCalledWith(75, 'super-1')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_grammar.budget', metadata: { before: 50, after: 75 } }))
  })
  it.each([[NaN], [Infinity], [-Infinity], [-1], [10000.01], [1e9], ['75' as unknown as number], [null as unknown as number], [undefined as unknown as number]])(
    'validates server-side: %s is refused and never written',
    async (bad) => {
      expect(await saveAiGrammarBudget(bad)).toMatchObject({ error: expect.any(String) })
      expect(setBudgetCap).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
    },
  )
  it('accepts 0 and the upper bound, and rounds to 2 decimals before writing and auditing', async () => {
    expect(await saveAiGrammarBudget(0)).toEqual({ success: true })
    expect(await saveAiGrammarBudget(10000)).toEqual({ success: true })
    expect(await saveAiGrammarBudget(12.3456)).toEqual({ success: true })
    expect(setBudgetCap).toHaveBeenLastCalledWith(12.35, 'super-1')
    expect(logAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: { before: 50, after: 12.35 } }))
  })
  it('a failed write is an error and is NOT audited', async () => {
    setBudgetCap.mockResolvedValue({ ok: false, error: 'db down' })
    expect(await saveAiGrammarBudget(75)).toEqual({ error: 'db down' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('releaseUnknownGrammarBatch', () => {
  it('P1-1: an inactive account is refused BEFORE requireSuperAdminAction is even consulted, no RPC call', async () => {
    assertActiveAccount.mockResolvedValue({ ok: false, error: 'inactive' })
    expect(await releaseUnknownGrammarBatch(BATCH)).toEqual({ error: 'inactive' })
    expect(requireSuperAdminAction).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('refuses a non-super-admin with no RPC call', async () => {
    requireSuperAdminAction.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(await releaseUnknownGrammarBatch(BATCH)).toEqual({ error: 'Forbidden — Super Admin only.' })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('rejects a malformed batch id without calling the RPC', async () => {
    expect(await releaseUnknownGrammarBatch('batch-1')).toMatchObject({ error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('P1-7: the ENTIRE release is one RPC call — never a select-then-loop-then-update sequence in TS (which would race the collector\'s adoption)', async () => {
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(r).toEqual({ success: true, releasedUsd: 4.75, budget: FRESH_BUDGET, metrics: FRESH_METRICS })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('ai_grammar_release_unknown_batch', { p_batch_id: BATCH, p_actor: 'super-1' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_grammar.batch_release', resourceId: BATCH, metadata: expect.objectContaining({ released_usd: 4.75, batch_status: 'unknown', batch_age_hours: 72 }) }))
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('2d (Codex #5): returns the server fresh current-month budget read AFTER the release — the client must not subtract a possibly previous-month batch', async () => {
    const order: string[] = []
    rpc.mockImplementation(async () => { order.push('rpc'); return { data: 4.75, error: null } })
    getBudgetState.mockImplementation(async () => { order.push('budget'); return FRESH_BUDGET })
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(getBudgetState).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['rpc', 'budget'])
    expect(r.budget).toEqual(FRESH_BUDGET)
  })
  it('2d (Codex #5): when the budget read is unavailable the release still succeeds but carries NO budget (the tab then keeps what it shows)', async () => {
    getBudgetState.mockResolvedValue({ capUsd: 50, spendUsd: 0, filingPaused: true, reviewPaused: true, unavailable: true })
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(r).toEqual({ success: true, releasedUsd: 4.75, metrics: FRESH_METRICS })
    expect('budget' in r).toBe(false)
  })
  it('2d review: a rejecting budget read after the release still reports success (the release already committed) with NO budget', async () => {
    getBudgetState.mockRejectedValue(new Error('budget read exploded'))
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(r).toEqual({ success: true, releasedUsd: 4.75, metrics: FRESH_METRICS })
    expect('budget' in r).toBe(false)
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })
  it('R1-B1: returns the fresh usage metrics read AFTER the release, so the rows and forecast match the budget', async () => {
    const order: string[] = []
    rpc.mockImplementation(async () => { order.push('rpc'); return { data: 4.75, error: null } })
    getGrammarMetricsThisMonth.mockImplementation(async () => { order.push('metrics'); return FRESH_METRICS })
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(order).toEqual(['rpc', 'metrics'])
    expect(r.metrics).toEqual(FRESH_METRICS)
  })
  it('R1-B1: unavailable or rejecting metrics read is omitted (release still succeeds with its budget)', async () => {
    getGrammarMetricsThisMonth.mockResolvedValue({ available: false })
    const r1 = await releaseUnknownGrammarBatch(BATCH)
    expect(r1).toEqual({ success: true, releasedUsd: 4.75, budget: FRESH_BUDGET })
    expect('metrics' in r1).toBe(false)
    getGrammarMetricsThisMonth.mockRejectedValue(new Error('metrics exploded'))
    const r2 = await releaseUnknownGrammarBatch(BATCH)
    expect(r2).toEqual({ success: true, releasedUsd: 4.75, budget: FRESH_BUDGET })
  })
  it('returns the fresh Spend by month table read AFTER the release; an unavailable or rejecting read is omitted', async () => {
    const FRESH_HISTORY = { available: true, months: [{ month: '2026-11', rows: [] }] }
    getGrammarSpendHistory.mockResolvedValue(FRESH_HISTORY)
    expect((await releaseUnknownGrammarBatch(BATCH)).spendHistory).toEqual(FRESH_HISTORY)
    getGrammarSpendHistory.mockResolvedValue({ available: false })
    expect('spendHistory' in (await releaseUnknownGrammarBatch(BATCH))).toBe(false)
    getGrammarSpendHistory.mockRejectedValue(new Error('history exploded'))
    expect(await releaseUnknownGrammarBatch(BATCH)).toEqual({ success: true, releasedUsd: 4.75, budget: FRESH_BUDGET, metrics: FRESH_METRICS })
  })
  it('maps the RPC\'s ineligible refusal to plain English (never raw Postgres text), flags the list stale and refreshes the page', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'ai_grammar_release_unknown_batch: batch x is not an eligible unknown batch (already resolved, too new, or create was never attempted)' } })
    expect(await releaseUnknownGrammarBatch(BATCH)).toEqual({ error: 'This batch was already settled or is too new to release.', stale: true })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledTimes(1)
  })
  it('any other RPC failure is a generic error, not the raw database message', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'connection reset by peer' } })
    const r = await releaseUnknownGrammarBatch(BATCH)
    expect(r.error).toBe('Could not release this batch. Try again in a moment.')
    expect(JSON.stringify(r)).not.toContain('connection reset')
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
