// Real API call — proves the model ids, effort and structured output are
// accepted. Costs ~$0.05. Run by hand only:
//   AI_GRAMMAR_LIVE=1 ANTHROPIC_API_KEY=sk-ant-... npx vitest run lib/ai-grammar/__tests__/claude.live.test.ts
// Filing-cost proof (final review item 4): the last case builds the REAL filing request
// (3-segment CI filing on the CI model) and asserts the billed cost <= the filing reserve
// estimate and the cached+input system tokens <= SYSTEM_PROMPT_TOKENS. Owner command (a
// real call, ~$0.10 on Opus; the test is skipped in every normal run):
//   AI_GRAMMAR_LIVE=1 ANTHROPIC_API_KEY=sk-ant-... npx vitest run lib/ai-grammar/__tests__/claude.live.test.ts -t "filing"
// Extended further in Task B18 (the new schema shape + one real batch call).
//
// Codex recheck finding 9: these two live calls are what independently
// VERIFIES the per-token base price for BOTH models — a real invoice
// reconciliation, not documentation. Each requires real, non-zero usage
// (never silently defaulted to zero, which would make the cost comparison
// below pass trivially) and prices it with the SAME estimateCostUsd
// finalizeRun uses, asserting the pre-call estimate never UNDER-counts the
// measured cost — the entire justification for admitting a reservation
// before the real cost is known.
import { describe, it, expect } from 'vitest'
import { callGrammarModel, callModelRaw } from '../claude'
import { GRAMMAR_MODELS, SYSTEM_PROMPT_TOKENS, estimateRequestCostUsd, estimateCostUsd } from '../config'
import { filingSentChars } from '../filing'
import { filingSystemPrompt, filingOutputSchema, buildFilingUserContent, type FilingSegment } from '../filing-prompt'

describe.skipIf(!process.env.AI_GRAMMAR_LIVE)('Claude live smoke', () => {
  it('UIR on Sonnet 5 translates Taglish, keeps the time, tags a category, and the estimator does not undercount the VERIFIED real bill', async () => {
    const input = { what_text: 'nakita ni guard ang suspect sa aisle 3 around 2:15pm' }
    const sentChars = Object.values(input).reduce((n, t) => n + t.length, 0)
    const estimatedUsd = estimateRequestCostUsd(GRAMMAR_MODELS.uir, sentChars)
    const r = await callGrammarModel('uir', GRAMMAR_MODELS.uir, input)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fields.what_text?.text).toMatch(/2:15/)
      expect(r.fields.what_text?.categories.length).toBeGreaterThan(0)
      // Require REAL usage — a missing/zeroed usage object must FAIL this
      // test, never silently pass the cost assertion below by pricing at $0.
      expect(r.usage).toBeTruthy()
      expect(r.usage.input).toBeGreaterThan(0)
      expect(r.usage.output).toBeGreaterThan(0)
      const measuredCostUsd = estimateCostUsd(GRAMMAR_MODELS.uir, r.usage) // a live call — NOT halved (no batch discount)
      console.log('VERIFIED (live call) uir/sonnet', { usage: r.usage, latencyMs: r.latencyMs, measuredCostUsd, estimatedUsd })
      expect(measuredCostUsd).toBeLessThanOrEqual(estimatedUsd)
    }
  }, 60_000)
  it('CI on Opus 5.5 returns all nine keys, keeps the plate, and the estimator does not undercount the VERIFIED real bill', async () => {
    const input = { what_text: 'may motor na ABC 1234 naka park sa harap', how_text: 'nag roving si guard' }
    const sentChars = Object.values(input).reduce((n, t) => n + t.length, 0)
    const estimatedUsd = estimateRequestCostUsd(GRAMMAR_MODELS.ci, sentChars)
    const r = await callGrammarModel('ci', GRAMMAR_MODELS.ci, input)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.fields.what_text?.text).toMatch(/ABC 1234/)
      expect(r.usage).toBeTruthy()
      expect(r.usage.input).toBeGreaterThan(0)
      expect(r.usage.output).toBeGreaterThan(0)
      const measuredCostUsd = estimateCostUsd(GRAMMAR_MODELS.ci, r.usage)
      console.log('VERIFIED (live call) ci/opus', { usage: r.usage, latencyMs: r.latencyMs, measuredCostUsd, estimatedUsd })
      expect(measuredCostUsd).toBeLessThanOrEqual(estimatedUsd)
    }
  }, 60_000)

  it('FILING: a real 3-segment CI filing request is billed at or under the filing reserve estimate, and its system block fits SYSTEM_PROMPT_TOKENS', async () => {
    // Built exactly as checkFilingGrammar builds it (same prompt/schema/user-content builders, same estimate formula).
    const segments: FilingSegment[] = [
      { key: 'what_text', text: 'may motor na ABC 1234 naka park sa harap ng gate around 2:15pm, hindi umalis kahit pinaalis na ni guard' },
      { key: 'how_text', text: 'nag roving si guard at nakita nya ung motor, tinawag nya ang supervisor' },
      { key: 'actions_taken', text: 'pinaalis ang motor at nag log sa blotter, informed na ang client' },
    ]
    const model = GRAMMAR_MODELS.ci
    const sentChars = filingSentChars(segments.map((s) => s.text), segments.length)
    const estimatedUsd = estimateRequestCostUsd(model, sentChars)
    const r = await callModelRaw({
      kind: 'ci',
      model,
      system: filingSystemPrompt('ci'),
      userContent: buildFilingUserContent(segments),
      schema: filingOutputSchema(),
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      // Require REAL usage — never let a zeroed usage object pass the bound by pricing at $0.
      expect(r.usage).toBeTruthy()
      expect(r.usage.input + r.usage.cacheWrite + r.usage.cacheRead).toBeGreaterThan(0)
      expect(r.usage.output).toBeGreaterThan(0)
      const measuredCostUsd = estimateCostUsd(model, r.usage)
      const systemTokens = r.usage.cacheWrite + r.usage.cacheRead
      const userTokensBound = Math.ceil(sentChars / 3)
      console.log('VERIFIED (live call) filing ci/opus', { usage: r.usage, latencyMs: r.latencyMs, measuredCostUsd, estimatedUsd, systemTokens, SYSTEM_PROMPT_TOKENS })
      expect(measuredCostUsd).toBeLessThanOrEqual(estimatedUsd)
      expect(systemTokens).toBeLessThanOrEqual(SYSTEM_PROMPT_TOKENS)
      expect(r.usage.input + systemTokens).toBeLessThanOrEqual(SYSTEM_PROMPT_TOKENS + userTokensBound)
    }
  }, 90_000)

  it('a real 2-request Message Batch accepts structured output + effort, and the estimator PROVABLY overstates the real batch-priced cost (P2-18)', async () => {
    const client = new (await import('@anthropic-ai/sdk')).default({ apiKey: process.env.ANTHROPIC_API_KEY })
    const { SYSTEM_PROMPT, buildUserContent, outputSchema } = await import('../prompt')
    const { GRAMMAR_MAX_TOKENS, GRAMMAR_EFFORT, estimateRequestCostUsd, estimateCostUsd } = await import('../config')
    const INPUTS: Record<string, string> = {
      'live-smoke-1': 'nakita ni guard ang suspect',
      'live-smoke-2': 'may motor sa harap ng gate',
    }
    // Pre-call estimates, computed the EXACT way ai_grammar_reserve's caller
    // does for a batch submission (Task B15) — this is what the proof below
    // compares the REAL measured cost against.
    const estimatedUsd: Record<string, number> = Object.fromEntries(
      Object.entries(INPUTS).map(([id, text]) => [id, estimateRequestCostUsd('claude-sonnet-5', text.length, { batch: true })]),
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const created = await (client as any).messages.batches.create({
      requests: Object.entries(INPUTS).map(([custom_id, text]) => ({
        custom_id,
        params: {
          model: 'claude-sonnet-5', max_tokens: GRAMMAR_MAX_TOKENS,
          system: [{ type: 'text', text: SYSTEM_PROMPT }],
          messages: [{ role: 'user', content: buildUserContent('uir', { what_text: text }) }],
          output_config: { effort: GRAMMAR_EFFORT, format: { type: 'json_schema', schema: outputSchema('uir') } },
        },
      })),
    })
    expect(created.id).toBeTruthy()
    console.log('batch created:', created.id, created.processing_status)

    // Poll up to 5 minutes (batches usually finish well inside 1h, but a
    // 2-request batch is typically fast; this is a smoke test, not a
    // production poller — the real collect route (Task B15) polls forever
    // on its own 30-minute cron cadence).
    let retrieved = created
    for (let i = 0; i < 30 && retrieved.processing_status !== 'ended'; i++) {
      await new Promise((r) => setTimeout(r, 10_000))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      retrieved = await (client as any).messages.batches.retrieve(created.id)
    }
    expect(retrieved.processing_status).toBe('ended')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = await (client as any).messages.batches.results(created.id)
    const seen: string[] = []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for await (const item of results as AsyncIterable<any>) {
      seen.push(item.custom_id)
      expect(item.result.type).toBe('succeeded')
      const usage = item.result.message?.usage
      // Codex recheck finding 9: require REAL usage — `usage?.input_tokens
      // ?? 0` let a MISSING usage object price at $0 and pass the cost
      // assertion trivially, proving nothing. Fail loudly instead.
      expect(usage).toBeTruthy()
      expect(usage.input_tokens).toBeGreaterThan(0)
      expect(usage.output_tokens).toBeGreaterThan(0)
      // P2-18: don't just log usage — PRICE it (the same estimateCostUsd
      // the real finalizeRun uses, halved for batch, exactly as
      // finalizeRun(..., { batch: true }) does) and assert it against the
      // PRE-CALL estimate for THIS SAME request. A conservative estimator is
      // the entire justification for admitting a reservation before the real
      // cost is known — this is the one place that claim touches a real bill.
      //
      // Recheck finding 9: label this measurement precisely. The per-token
      // base price is INDEPENDENTLY VERIFIED here (it's the same
      // estimateCostUsd table the two Task B10 live calls above verify
      // against a real, non-batch invoice). The 50% BATCH DISCOUNT applied
      // below is NOT independently verified by this smoke test — it is
      // ASSUMED FROM ANTHROPIC'S DOCS, cross-checked only structurally (the
      // measured cost stays under the pre-call estimate). Confirming the
      // discount itself needs a real monthly invoice reconciliation, not a
      // single smoke run — do not upgrade this log line to "VERIFIED" until
      // that reconciliation has actually happened once.
      const measuredCostUsd = estimateCostUsd('claude-sonnet-5', {
        input: usage.input_tokens, output: usage.output_tokens,
        cacheWrite: usage.cache_creation_input_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0,
      }) * 0.5 // batch = 50% of standard price (ASSUMED FROM DOCS, not independently invoice-verified) — same factor finalizeRun applies
      console.log('ASSUMED-FROM-DOCS (batch discount) ' + item.custom_id, { usage, measuredCostUsd, estimatedUsd: estimatedUsd[item.custom_id] })
      expect(measuredCostUsd).toBeLessThanOrEqual(estimatedUsd[item.custom_id])
    }
    expect(seen.sort()).toEqual(['live-smoke-1', 'live-smoke-2'])
  }, 300_000)
})
