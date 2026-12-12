// lib/ai-grammar/__tests__/store.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
const update = vi.hoisted(() => vi.fn())
const evaluateBudgetAlerts = vi.hoisted(() => vi.fn())
// Codex recheck finding 2: lets a test force the run UPDATE to come back as
// a real `{ error }` result (not a thrown rejection) — supabase-js returns
// errors, it does not throw — to prove finalizeRun's contract change
// (throw, don't swallow) is exercised the same way production ever hits it.
let nextUpdateError: string | null = null
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc,
    from: () => ({
      update: (patch: Record<string, unknown>) => ({
        eq: () => ({
          eq: async () => {
            update(patch)
            if (nextUpdateError) { const msg = nextUpdateError; nextUpdateError = null; return { error: { message: msg } } }
            return { error: null }
          },
        }),
      }),
    }),
  }),
}))
// finalizeRun now calls evaluateBudgetAlerts() (P2-14) — mocked here so this
// unit test exercises store.ts alone; budget.ts's own evaluation logic is
// proven in lib/ai-grammar/__tests__/budget.test.ts.
vi.mock('../budget', () => ({ evaluateBudgetAlerts }))

import { fetchFieldFacts, finalizeRun, insertChecks } from '../store'

beforeEach(() => { vi.clearAllMocks(); nextUpdateError = null })

describe('fetchFieldFacts', () => {
  it('maps categories and writerKept through from ai_grammar_field_state (contract-v2 #3)', async () => {
    rpc.mockResolvedValue({
      data: [{
        report_id: 'r1', field: 'what_text', check_id: 'c1', source_hash: 'h', original_text: 'a', suggested_text: 'b',
        drift_flags: [], categories: ['grammar', 'clarity'], rejected: false, latest_hash: null, latest_source: null, writer_kept: true,
      }],
      error: null,
    })
    const out = await fetchFieldFacts('uir', [{ report_id: 'r1', field: 'what_text', hash: 'h' }])
    const facts = out.get('r1')?.what_text
    expect(facts?.check?.id).toBe('c1')
    expect(facts?.check?.categories).toEqual(['grammar', 'clarity'])
    expect(facts?.writerKept).toBe(true)
  })
  it('empty request list makes no RPC call', async () => {
    await fetchFieldFacts('uir', [])
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('finalizeRun', () => {
  it('a confirmed outcome prices real usage and clears cost_uncertain', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: { input: 1000, output: 500, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900 })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'ok', cost_uncertain: false, cost_usd: expect.any(Number) }))
  })
  it('records the key the call used (api_key) when given, and leaves the column alone when not', async () => {
    const u = { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: u, latencyMs: 1, apiKey: 'uir' })
    expect(update.mock.calls[0][0].api_key).toBe('uir')
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: u, latencyMs: 1 })
    expect('api_key' in update.mock.calls[1][0]).toBe(false)
  })
  it('cost_uncertain=true LEAVES the reserved estimate untouched (no cost_usd key sent)', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'error', errorCode: 'timeout', usage: null, latencyMs: 25_000, costUncertain: true })
    const patch = update.mock.calls[0][0]
    expect(patch.cost_uncertain).toBe(true)
    expect('cost_usd' in patch).toBe(false)
  })
  it('a confirmed non-billed failure (no cost_uncertain, no usage) prices at zero', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'error', errorCode: 'auth', usage: null, latencyMs: 50 })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ cost_usd: 0 }))
  })
  it('a model with no price entry KEEPS the reserved estimate (flags cost_uncertain) instead of pricing real usage at $0', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await finalizeRun('run1', 'claude-unpriced-9', { outcome: 'ok', errorCode: null, usage: { input: 1000, output: 500, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900 })
    const patch = update.mock.calls[0][0]
    expect('cost_usd' in patch).toBe(false)
    expect(patch.cost_uncertain).toBe(true)
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
  it('a batch finalisation halves the priced cost', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900, batch: true })
    expect(update.mock.calls[0][0].cost_usd).toBeCloseTo(1) // $2/M input, halved
  })
  it('P2-14: every finalisation evaluates budget alerts (spec §17.4.2 hook)', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: { input: 1000, output: 500, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900 })
    expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(1)
  })
  it('{ skipAlerts: true } finalises WITHOUT evaluating alerts (the batch collector evaluates once per pass, not once per run)', async () => {
    await finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: { input: 1000, output: 500, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900, batch: true }, { skipAlerts: true })
    expect(update).toHaveBeenCalledTimes(1)
    expect(evaluateBudgetAlerts).not.toHaveBeenCalled()
  })
  it('{ skipAlerts: false } and the default both still evaluate alerts', async () => {
    const r = { outcome: 'ok' as const, errorCode: null, usage: null, latencyMs: 1 }
    await finalizeRun('run1', 'claude-sonnet-5', r, { skipAlerts: false })
    await finalizeRun('run1', 'claude-sonnet-5', r, {})
    await finalizeRun('run1', 'claude-sonnet-5', r)
    expect(evaluateBudgetAlerts).toHaveBeenCalledTimes(3)
  })
  it('recheck finding 2: a `.error` write result THROWS (never console-logs and returns normally) — a caller relies on this to detect failure', async () => {
    nextUpdateError = 'connection reset'
    await expect(finalizeRun('run1', 'claude-sonnet-5', { outcome: 'ok', errorCode: null, usage: { input: 1000, output: 500, cacheWrite: 0, cacheRead: 0 }, latencyMs: 900 }))
      .rejects.toThrow(/run1.*connection reset/)
    // The throw happens BEFORE the evaluation hook — a failed write must not
    // be treated as a real finalisation that could have crossed a threshold.
    expect(evaluateBudgetAlerts).not.toHaveBeenCalled()
  })
})

describe('insertChecks', () => {
  it('calls the RPC with the given rows; no-ops on an empty array', async () => {
    rpc.mockResolvedValue({ data: [], error: null })
    await insertChecks([{ kind: 'ci', stage: 'review', report_id: 'r1', report_ref: null, filing_token: null, row_key: null,
      field: 'what_text', source_hash: 'h', original_text: 'a', suggested_text: 'b', drift_flags: [], categories: ['grammar'], run_id: 'run1' }])
    expect(rpc).toHaveBeenCalledWith('ai_grammar_insert_checks', expect.objectContaining({ p_rows: expect.any(Array) }))
    rpc.mockClear()
    await insertChecks([])
    expect(rpc).not.toHaveBeenCalled()
  })
})
