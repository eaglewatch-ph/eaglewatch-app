// lib/ai-grammar/__tests__/settings.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

let switchRows: { key: string; mode: string }[] = [{ key: 'ci_review', mode: 'pilot' }]
let budgetRow: { month: string; cap_usd: number; spend_usd: number } | null = { month: '2026-09', cap_usd: 50, spend_usd: 10 }
let upserted: Record<string, unknown> | null = null
let hasAdmin = true
let upsertError: { code?: string; message: string } | null = null
let budgetError: { message: string } | null = null
let pilotRpcError: { code?: string; message: string } | null = null
let usageRows: { kind: string; checks: number; cost_usd: string | number }[] = []
let metricsResult: { data: unknown; error: { message: string } | null } = { data: [], error: null }
let metricsThrows = false
let metricsCalls: { name: string; args: { p_from: string; p_to: string } }[] = []
let metricsByFrom: Record<string, { data: unknown; error: { message: string } | null }> = {}

vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => hasAdmin,
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => Promise.resolve({ data: table === 'ai_grammar_switches' ? switchRows : null, error: null }),
      upsert: async (r: Record<string, unknown>) => { upserted = r; return { error: upsertError } },
    }),
    // Codex recheck finding 8: production calls
    // `db().rpc('ai_grammar_budget_state').maybeSingle()` — chaining
    // `.maybeSingle()` directly onto the RETURN VALUE of `rpc(...)`. The
    // original `rpc: async () => (...)` made `rpc(...)` return a bare
    // Promise, which has no `.maybeSingle` method — this mock never actually
    // exercised getBudgetState/setBudgetCap's real read path and would throw
    // `TypeError: ...maybeSingle is not a function` the moment it did. `rpc`
    // must be a SYNCHRONOUS function returning an object that is itself
    // chainable (`.maybeSingle()`) — exactly like the real supabase-js
    // PostgrestFilterBuilder `rpc(...)` returns.
    rpc: (name: string, args: { p_from: string; p_to: string }) => name.startsWith('ai_grammar_pilot_tester_') ? Promise.resolve({ data: null, error: pilotRpcError }) : name === 'ai_grammar_month_metrics' ? (metricsCalls.push({ name, args }), metricsThrows ? Promise.reject(new Error('boom')) : Promise.resolve(metricsByFrom[args.p_from] ?? metricsResult)) : name === 'ai_grammar_month_usage' ? Promise.resolve({ data: usageRows, error: null }) : ({ maybeSingle: async () => ({ data: budgetError ? null : budgetRow, error: budgetError }) }),
  }),
}))
// setBudgetCap now calls evaluateBudgetAlerts() (P2-14) — mocked here so this
// unit test exercises settings.ts alone (the fake admin client above has no
// `.insert()`/`.eq()` etc. budget.ts's real code would need).
const evaluateBudgetAlerts = vi.hoisted(() => vi.fn())
vi.mock('../budget', () => ({ evaluateBudgetAlerts }))

import { addPilotTester, removePilotTester, getGrammarModes, setGrammarMode, grammarConfigured, getBudgetState, setBudgetCap, getGrammarUsageThisMonth, getGrammarMetricsThisMonth, getGrammarSpendHistory } from '../settings'
import { usageDetail } from '../usage-line'

beforeEach(() => {
  switchRows = [{ key: 'ci_review', mode: 'pilot' }]
  usageRows = []
  metricsResult = { data: [], error: null }
  metricsThrows = false
  metricsCalls = []
  metricsByFrom = {}
  budgetRow = { month: '2026-09', cap_usd: 50, spend_usd: 10 }
  upserted = null
  upsertError = null
  hasAdmin = true
  budgetError = null
  evaluateBudgetAlerts.mockClear()
})

describe('getGrammarModes', () => {
  it('returns all seven switch keys; a missing row (uir_review, and all five filing keys) reads as off', async () => {
    const modes = await getGrammarModes()
    expect(modes.ci_review).toBe('pilot')
    expect(modes.uir_review).toBe('off')
    expect(modes.uir_filing).toBe('off')
    expect(Object.keys(modes)).toHaveLength(7)
  })
  it('no admin client ⇒ every key off', async () => {
    hasAdmin = false
    expect((await getGrammarModes()).ci_review).toBe('off')
  })
})

describe('setGrammarMode', () => {
  it('writes ONE key and returns the previous mode', async () => {
    const r = await setGrammarMode('uir_review', 'on', 'super-1')
    expect(r).toEqual({ ok: true, before: 'off' })
    expect(upserted).toMatchObject({ key: 'uir_review', mode: 'on', updated_by: 'super-1' })
  })
})

describe('setGrammarMode DB errors', () => {
  it('never returns a raw Postgres message — the fixed fallback instead', async () => {
    upsertError = { code: '23505', message: 'duplicate key value violates unique constraint "ai_grammar_switches_pkey"' }
    const r = await setGrammarMode('ci_review', 'on', 'u1')
    expect(r).toEqual({ ok: false, error: 'Could not save the grammar switch. Please try again.' })
  })
  it('logs the raw error with a constant message and allowlisted ids', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    upsertError = { code: '23505', message: 'duplicate key value violates unique constraint "ai_grammar_switches_pkey"' }
    await setGrammarMode('ci_review', 'on', 'u1')
    expect(spy).toHaveBeenCalledWith('[ai-grammar] grammar switch save failed', { switchKey: 'ci_review', userId: 'u1', error: upsertError })
    spy.mockRestore()
  })
  it('lets a deliberate P0001 business message through', async () => {
    upsertError = { code: 'P0001', message: 'Switch is locked.' }
    expect(await setGrammarMode('ci_review', 'on', 'u1')).toEqual({ ok: false, error: 'Switch is locked.' })
  })
})

// The pilot-tester RPCs raise P0001 sentinels; userFacingDbError would pass them to the toast verbatim.
describe('addPilotTester / removePilotTester refusals', () => {
  const audit = { actor_email: 'sa@example.test', actor_role: 'super_admin', ip: null, user_agent: null }
  it.each([
    ['pilot_tester_not_super_admin', 'Forbidden — Super Admin only.'],
    ['pilot_tester_bad_audit', 'Could not record the change. Please try again.'],
  ])('maps the %s sentinel to fixed copy, never the sentinel', async (message, text) => {
    pilotRpcError = { code: 'P0001', message }
    expect(await addPilotTester('u1', 'a1', audit)).toEqual({ ok: false, error: text })
    expect(await removePilotTester('u1', 'a1', audit)).toEqual({ ok: false, error: text })
    pilotRpcError = null
  })
})

describe('grammarConfigured', () => {
  it('true only with both the API key and the admin client', () => {
    const original = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-test'
    expect(grammarConfigured()).toBe(true)
    delete process.env.ANTHROPIC_API_KEY
    expect(grammarConfigured()).toBe(false)
    if (original === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = original
  })
})

describe('getBudgetState / setBudgetCap', () => {
  it('derives filingPaused at 70% and reviewPaused at 100%', async () => {
    budgetRow = { month: '2026-09', cap_usd: 100, spend_usd: 71 }
    expect(await getBudgetState()).toEqual({ capUsd: 100, spendUsd: 71, filingPaused: true, reviewPaused: false, unavailable: false })
    budgetRow = { month: '2026-09', cap_usd: 100, spend_usd: 100 }
    expect(await getBudgetState()).toMatchObject({ filingPaused: true, reviewPaused: true })
    budgetRow = { month: '2026-09', cap_usd: 100, spend_usd: 69 }
    expect(await getBudgetState()).toMatchObject({ filingPaused: false, reviewPaused: false })
  })
  it('fails closed with an explicit unavailable flag (RPC error, or no admin client) — paused flags stay true', async () => {
    budgetError = { message: 'boom' }
    expect(await getBudgetState()).toEqual({ capUsd: 0, spendUsd: 0, filingPaused: true, reviewPaused: true, unavailable: true })
    budgetError = null
    hasAdmin = false
    expect(await getBudgetState()).toMatchObject({ filingPaused: true, reviewPaused: true, unavailable: true })
  })
  it('setBudgetCap returns the previous cap (null when the state was unavailable)', async () => {
    budgetRow = { month: '2026-09', cap_usd: 50, spend_usd: 10 }
    expect(await setBudgetCap(75, 'super-1')).toEqual({ ok: true, before: 50 })
    budgetError = { message: 'boom' }
    expect(await setBudgetCap(80, 'super-1')).toEqual({ ok: true, before: null })
  })
  it('setBudgetCap refuses a negative cap', async () => {
    expect(await setBudgetCap(-5, 'super-1')).toMatchObject({ ok: false })
    expect(evaluateBudgetAlerts).not.toHaveBeenCalled() // refused before any write — nothing to evaluate
    expect(await setBudgetCap(75, 'super-1')).toEqual({ ok: true, before: 50 })
    expect(upserted).toMatchObject({ id: true, cap_usd: 75, updated_by: 'super-1' })
  })
  it('P2-14: a successful cap change evaluates budget alerts (spec §17.4.2 hook)', async () => {
    await setBudgetCap(75, 'super-1')
    expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(1)
  })
})

describe('setBudgetCap DB errors', () => {
  it('never returns a raw Postgres message — the fixed fallback instead, and no alert evaluation', async () => {
    upsertError = { code: '23505', message: 'duplicate key value violates unique constraint "ai_grammar_switches_pkey"' }
    const r = await setBudgetCap(75, 'u1')
    expect(r).toEqual({ ok: false, error: 'Could not save the budget cap. Please try again.' })
    expect(evaluateBudgetAlerts).not.toHaveBeenCalled()
  })
  it('logs the raw error with a constant message and the user id', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    upsertError = { code: '23505', message: 'duplicate key value violates unique constraint "ai_grammar_budget_pkey"' }
    await setBudgetCap(75, 'u1')
    expect(spy).toHaveBeenCalledWith('[ai-grammar] budget cap save failed', { userId: 'u1', error: upsertError })
    spy.mockRestore()
  })
})

describe('getGrammarUsageThisMonth', () => {
  it('returns every GrammarKind, including the filing-only ones whose spend counts against the budget', async () => {
    usageRows = [
      { kind: 'ci', checks: 3, cost_usd: '0.30' }, { kind: 'uir', checks: 2, cost_usd: 0.2 },
      { kind: 'ias', checks: 4, cost_usd: '0.4' }, { kind: 'inspection', checks: 5, cost_usd: '0.5' }, { kind: 'dar', checks: 6, cost_usd: '0.6' },
      { kind: 'bogus', checks: 9, cost_usd: 9 },
    ]
    const u = await getGrammarUsageThisMonth()
    expect(u).toEqual({
      ci: { checks: 3, costUsd: 0.3 }, uir: { checks: 2, costUsd: 0.2 }, ias: { checks: 4, costUsd: 0.4 },
      inspection: { checks: 5, costUsd: 0.5 }, dar: { checks: 6, costUsd: 0.6 },
    })
  })
  it('zero-fills every kind when there are no rows', async () => {
    const u = await getGrammarUsageThisMonth()
    expect(Object.keys(u).sort()).toEqual(['ci', 'dar', 'ias', 'inspection', 'uir'])
  })
})

describe('getGrammarMetricsThisMonth', () => {
  it('shapes the RPC rows and carries the PHT month progress', async () => {
    metricsResult = { data: [{ kind: 'uir', stage: 'review', path: 'live', api_key: 'uir', calls: '12', ok_calls: '11', failed_calls: '1', cost_usd: '0.84', latency_n: '11', latency_p50_ms: 4200, latency_p90_ms: 9100 }], error: null }
    const m = await getGrammarMetricsThisMonth()
    expect(m.available).toBe(true)
    if (!m.available) return
    expect(m.rows).toEqual([{ kind: 'uir', stage: 'review', path: 'live', apiKey: 'uir', calls: 12, okCalls: 11, failedCalls: 1, costUsd: 0.84, latencyN: 11, p50Ms: 4200, p90Ms: 9100 }])
    expect(m.month.day).toBeGreaterThanOrEqual(1)
    expect(m.month.daysInMonth).toBeGreaterThanOrEqual(28)
  })
  it('is unavailable (section hidden) when the RPC errors — e.g. code deployed before the migration', async () => {
    metricsResult = { data: null, error: { message: 'Could not find the function public.ai_grammar_month_metrics' } }
    expect(await getGrammarMetricsThisMonth()).toEqual({ available: false })
  })
  it('is unavailable when the RPC throws, or there is no admin client', async () => {
    metricsThrows = true
    expect(await getGrammarMetricsThisMonth()).toEqual({ available: false })
    metricsThrows = false
    hasAdmin = false
    expect(await getGrammarMetricsThisMonth()).toEqual({ available: false })
  })
})

describe('getGrammarSpendHistory', () => {
  const costRow = (cost: string) => [{ kind: 'ci', stage: 'review', path: 'live', calls: '1', ok_calls: '1', failed_calls: '0', cost_usd: cost, latency_n: '1', latency_p50_ms: 1000, latency_p90_ms: 1000 }]
  it('reads the RPC once per PHT month (six, newest first, one window each) and keeps each month\'s rows', async () => {
    const fromFor = (ymd: string) => new Date(`${ymd}T00:00:00.000+08:00`).toISOString()
    metricsByFrom = { [fromFor(new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7) + '-01')]: { data: costRow('2.5'), error: null } }
    const h = await getGrammarSpendHistory()
    expect(metricsCalls).toHaveLength(6)
    // Each window is exactly one PHT month: previous call's to = this call's from.
    const sorted = [...metricsCalls].sort((a, b) => a.args.p_from.localeCompare(b.args.p_from))
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].args.p_from).toBe(sorted[i - 1].args.p_to)
    expect(h.available).toBe(true)
    if (!h.available) return
    expect(h.months).toHaveLength(6)
    expect(h.months[0].rows).toEqual([expect.objectContaining({ kind: 'ci', stage: 'review', costUsd: 2.5 })])
    expect(h.months.slice(1).every((m) => m.rows.length === 0)).toBe(true)
    expect(h.months.map((m) => m.month)).toEqual([...h.months.map((m) => m.month)].sort().reverse())
  })
  it('any failed month, a throw, or no admin client makes the whole history unavailable', async () => {
    metricsResult = { data: null, error: { message: 'Could not find the function' } }
    expect(await getGrammarSpendHistory()).toEqual({ available: false })
    // Only ONE of the six fails.
    metricsResult = { data: [], error: null }
    const first = (await getGrammarSpendHistory())
    expect(first.available).toBe(true)
    const oneBad = metricsCalls[3].args.p_from
    metricsByFrom = { [oneBad]: { data: null, error: { message: 'boom' } } }
    expect(await getGrammarSpendHistory()).toEqual({ available: false })
    metricsThrows = true
    expect(await getGrammarSpendHistory()).toEqual({ available: false })
    metricsThrows = false
    hasAdmin = false
    expect(await getGrammarSpendHistory()).toEqual({ available: false })
  })
})

describe('usageDetail (Settings tab detail line)', () => {
  const z = { checks: 0, costUsd: 0 }
  it('keeps the original CI/UIR rendering when the other kinds are zero', () => {
    expect(usageDetail({ ci: { ...z, checks: 3 }, uir: { ...z, checks: 2 }, ias: z, inspection: z, dar: z }))
      .toEqual({ total: 5, breakdown: 'CI: 3 · UIR: 2' })
  })
  it('always shows CI/UIR (even at 0) and adds each non-zero filing kind; total counts them all', () => {
    expect(usageDetail({ ci: z, uir: z, ias: { ...z, checks: 4 }, inspection: z, dar: { ...z, checks: 6 } }))
      .toEqual({ total: 10, breakdown: 'CI: 0 · UIR: 0 · IAS: 4 · DAR: 6' })
  })
})
