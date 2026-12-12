// Model choice, limits, pricing and the cost estimator (spec §2 D4, §6, §17.1
// O9, §17.4.2). Pure and client-safe (no secrets).
import type { GrammarKind } from './kinds'

/** The five IAS narrative fields the filing-time check covers (spec §17.1 O5) —
 *  shared by filing.ts (segment validation) and the IAS save/edit actions (what
 *  they record). Excludes the datetime columns and disciplinary-outcome fields. */
export const IAS_NARRATIVE_FIELDS = ['deviation', 'incident_who', 'incident_what', 'incident_where', 'incident_why'] as const

/** The two inspection narrative fields the filing-time check covers (plain
 *  fields, not row-keyed) — shared by filing.ts and both inspection actions. */
export const INSPECTION_NARRATIVE_FIELDS = ['rm_mic_concerns', 'sa_recommendation'] as const

/** The three DAR narrative fields the filing-time check covers. entry_notes and
 *  unmanned_reason are row-keyed `<post_id>:DS|NS`; handover_notes is keyed DS|NS.
 *  Shared by filing.ts (segment validation) and the DAR admin/supervisor save
 *  paths (what they record). */
export const DAR_NARRATIVE_FIELDS = ['entry_notes', 'unmanned_reason', 'handover_notes'] as const

export const GRAMMAR_MODELS: Record<GrammarKind, string> = {
  ci: 'claude-opus-5-5',
  uir: 'claude-sonnet-5',
  ias: 'claude-opus-5-5',
  inspection: 'claude-sonnet-5',
  dar: 'claude-sonnet-5',
}
/** One retry on this model when the primary refuses (safety classifier). */
export const GRAMMAR_FALLBACK_MODEL = 'claude-sonnet-5'
export const GRAMMAR_EFFORT = 'low' as const
export const GRAMMAR_MAX_TOKENS = 16000
export const GRAMMAR_TIMEOUT_MS = 25_000
/** A live review run younger than this, for the same report + texts, blocks a
 *  second identical reservation (ai_grammar_reserve_review). Must exceed the
 *  60 s function maxDuration (app/dashboard/layout.tsx) so a run whose call
 *  died is past the window, and cover primary (25 s) + fallback (25 s). */
export const REVIEW_INFLIGHT_SECONDS = 90
export const MIN_CHECK_LENGTH = 3
export const LENGTH_SHIFT_MIN = 0.5
export const LENGTH_SHIFT_MAX = 1.8
export const MAX_FINAL_TEXT_LENGTH = 20_000
export const MAX_FILING_SEGMENTS = 60
export const PENDING_COUNT_MAX_IDS = 50
/** Measured in the live smoke (Task B18, 2026-10-01): the cached system block
 *  (prompt + few-shot examples + the structured-output schema) billed as
 *  3,315 cache-write tokens for a CI call on Opus 5.5. The original 900 guess
 *  undercounted it ~3.7x and made the estimator price BELOW the real bill.
 *  ~20% headroom over the measurement so the estimator keeps overstating;
 *  re-run the live smoke after any prompt or schema change. */
export const SYSTEM_PROMPT_TOKENS = 4000
/** Filing checks pause at 70% of the cap; review continues to 100% (O14). */
export const FILING_BUDGET_FRACTION = 0.7

export type GrammarUsage = { input: number; output: number; cacheWrite: number; cacheRead: number }

/** USD per million tokens. Cache write = 1.25x input; cache read per the
 *  Claude pricing table. Same table for every kind that shares a model. */
const PRICING: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
}

/** False for a model id missing from the price table — its real usage cannot
 *  be priced, so finalisation keeps the reserved estimate instead of $0. */
export function isPricedModel(model: string): boolean {
  return model in PRICING
}

export function estimateCostUsd(model: string, u: GrammarUsage): number {
  const p = PRICING[model]
  if (!p) return 0
  return (u.input * p.input + u.output * p.output + u.cacheWrite * p.cacheWrite + u.cacheRead * p.cacheRead) / 1_000_000
}

/** Pre-call estimate used by ai_grammar_reserve's admission check (spec
 *  §17.4.2). Deliberately pessimistic: the system prompt is priced as a full
 *  cache WRITE (the worst case — a cache hit only makes the real cost lower),
 *  output assumes 30% expansion plus a 600-token thinking allowance, and a
 *  batch request is 50% of every token bucket. A unit test (Task B1) asserts
 *  this never prices below the live smoke's measured actual cost. */
export function estimateRequestCostUsd(model: string, sentChars: number, opts: { batch?: boolean } = {}): number {
  const inputTokens = Math.ceil(sentChars / 3)
  const outputTokens = Math.ceil((sentChars / 3) * 1.3) + 600
  const factor = opts.batch ? 0.5 : 1
  return estimateCostUsd(model, {
    input: inputTokens * factor,
    output: outputTokens * factor,
    cacheWrite: SYSTEM_PROMPT_TOKENS * factor,
    cacheRead: 0,
  })
}
