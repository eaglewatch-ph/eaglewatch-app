// lib/ai-grammar/budget-cap.ts
// Pure validation for the monthly budget cap typed into Settings. The server
// action runs this — the client's own check is a convenience, never trusted.
// ai_grammar_budget.cap_usd is numeric(10,2), so two decimals is the storage
// precision; MAX_BUDGET_CAP_USD is a sanity ceiling against a typo (an extra
// zero) silently removing the guard-rail.
export const MAX_BUDGET_CAP_USD = 10000

export function normalizeBudgetCap(v: unknown): { ok: true; capUsd: number } | { ok: false; error: string } {
  if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: 'Enter a valid budget cap.' }
  if (v < 0) return { ok: false, error: 'The budget cap cannot be negative.' }
  if (v > MAX_BUDGET_CAP_USD) return { ok: false, error: `The budget cap cannot be more than $${MAX_BUDGET_CAP_USD.toLocaleString('en-US')}.` }
  return { ok: true, capUsd: Math.round(v * 100) / 100 }
}

/** The two pause states derived from cap + spend (O2, O14): filing checks stop
 *  at 70% of the cap, review checks at 100%. Shared by the server reader and
 *  the Settings tab (which re-derives them after a release frees budget). */
export function derivePauseFlags(capUsd: number, spendUsd: number): { filingPaused: boolean; reviewPaused: boolean } {
  return { filingPaused: spendUsd >= capUsd * 0.7, reviewPaused: spendUsd >= capUsd }
}
