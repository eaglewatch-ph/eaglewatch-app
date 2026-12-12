// The five report kinds the AI grammar check covers, and the switch keys
// that gate them (spec §17.1 O9/O10, interface contract). Pure, client-safe.
//
// `ci` / `uir` also exist as lib/reports/narrative-fields.ts's `ReportKind` —
// that module stays CI/UIR-only (it drives narrative_rev + report_text_history,
// which O8 says IAS/inspection/DAR never get). This module is the wider set
// used by the switches, budget, batches and rates — deliberately independent.
export type GrammarKind = 'ci' | 'uir' | 'ias' | 'inspection' | 'dar'
export type ReviewKind = 'ci' | 'uir'

export const GRAMMAR_KINDS: readonly GrammarKind[] = ['ci', 'uir', 'ias', 'inspection', 'dar']
export const REVIEW_KINDS: readonly ReviewKind[] = ['ci', 'uir']

export type SwitchKey =
  | 'ci_review' | 'uir_review'
  | 'ci_filing' | 'uir_filing' | 'ias_filing' | 'inspection_filing' | 'dar_filing'

/** All seven, even though this PR's migration only seeds/CHECKs the first
 *  two — 2c widens the CHECK and seeds the rest (spec §17.4.1). */
export const SWITCH_KEYS: readonly SwitchKey[] = [
  'ci_review', 'uir_review', 'ci_filing', 'uir_filing', 'ias_filing', 'inspection_filing', 'dar_filing',
]

export function isGrammarKind(v: unknown): v is GrammarKind {
  return v === 'ci' || v === 'uir' || v === 'ias' || v === 'inspection' || v === 'dar'
}
export function isReviewKind(v: unknown): v is ReviewKind {
  return v === 'ci' || v === 'uir'
}
export function isSwitchKey(v: unknown): v is SwitchKey {
  return (SWITCH_KEYS as readonly string[]).includes(v as string)
}
