// lib/ai-grammar/__tests__/month-attribution.local.test.ts
//
// Codex recheck 2 finding 7b. NOT mocked — hits the real local Supabase
// stack via createAdminClient() (Ground rules: `.env.local` already points
// there once Task B0 Step 0 is done). Run explicitly, NEVER as part of the
// default `npm run test` sweep (same convention as
// scripts/test_ai_grammar_races.sh — a local-stack-only proof, not CI):
//   npx vitest run lib/ai-grammar/__tests__/month-attribution.local.test.ts
import { describe, it, expect } from 'vitest'
import { reserveRuns } from '../budget'
import { finalizeRun } from '../store'
import { createAdminClient } from '@/lib/supabase/admin'

// Gate (deviation from the plan): vitest's node project globs **/*.test.ts, so this file
// WOULD run in the default sweep/CI. Run it only against the local stack — never
// against whatever .env.local points at (PROD).
const LOCAL_STACK = /^https?:\/\/(127\.0\.0\.1|localhost):55321/.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '')

describe.skipIf(!LOCAL_STACK)('month attribution through the REAL reserveRuns/finalizeRun (local stack only)', () => {
  it('a run reserved just before PHT midnight and finalized just after it still counts against the OLD month', async () => {
    const admin = createAdminClient() as unknown as {
      from: (t: string) => any // eslint-disable-line @typescript-eslint/no-explicit-any
      rpc: (fn: string, args?: Record<string, unknown>) => any // eslint-disable-line @typescript-eslint/no-explicit-any
    }

    // 1. RESERVE through the real helper — exactly what a live review call
    //    or the overnight batch submit route does.
    const reserved = await reserveRuns('review', null, [
      { kind: 'ci', reportId: null, filingToken: null, model: 'claude-sonnet-5', fieldCount: 1, estimatedCostUsd: 9.99, sentTexts: {} },
    ])
    expect(reserved.status).toBe('reserved')
    if (reserved.status !== 'reserved') return // narrows for TS below
    const runId = reserved.runIds[0]
    expect(runId).toBeTruthy()
    // try/finally: a failed assertion must not leave a pending reservation
    // counting against the SHARED local DB's budget.
    try {

      // 2. Backdate created_at to 23:58 PHT on a fixed month boundary — the
      //    ONE hand-touched field in this test, same technique Part 7c's SQL
      //    proof uses for the same reason (we cannot wait for a real month
      //    rollover in CI). Everything else goes through real code.
      const { error: backdateErr } = await admin.from('ai_grammar_runs')
        .update({ created_at: '2026-09-30T15:58:00.000Z' }) // 2026-09-30 23:58 PHT
        .eq('id', runId)
      expect(backdateErr).toBeNull()

      // 3. FINALIZE through the real helper — exactly what the review flow
      //    calls after a live model response, and what the batch collector
      //    calls after a batch result — well after the backdated month has
      //    "rolled over" in wall-clock terms.
      await finalizeRun(runId, 'claude-sonnet-5', {
        outcome: 'ok', errorCode: null, latencyMs: 100,
        usage: { input: 100, output: 50, cacheWrite: 0, cacheRead: 0 },
      })

      // 4. Assert against the bounds helper directly for BOTH months (never
      //    ai_grammar_budget_state(), which only ever reads "now" — this test
      //    must not depend on which month it happens to run in).
      const { data: oldBounds } = await admin.rpc('ai_grammar_pht_month_bounds', { p_at: '2026-09-30T15:58:00.000Z' }).maybeSingle()
      const { data: newBounds } = await admin.rpc('ai_grammar_pht_month_bounds', { p_at: '2026-10-01T00:05:00.000Z' }).maybeSingle()

      const { data: inOldMonth } = await admin.from('ai_grammar_runs')
        .select('cost_usd').eq('id', runId).gte('created_at', oldBounds.month_from).lt('created_at', oldBounds.month_to)
      const { data: inNewMonth } = await admin.from('ai_grammar_runs')
        .select('cost_usd').eq('id', runId).gte('created_at', newBounds.month_from).lt('created_at', newBounds.month_to)

      expect(inOldMonth).toHaveLength(1) // the FINALIZED cost counts against the OLD month
      expect((inOldMonth as { cost_usd: number }[])[0].cost_usd).toBeGreaterThan(0) // the real measured cost, not the estimate
      expect(inNewMonth).toHaveLength(0) // never leaks into the NEW month just because finalize ran after rollover
    } finally {
      await admin.from('ai_grammar_runs').delete().eq('id', runId) // this test's own fixture only
    }
  })
})
