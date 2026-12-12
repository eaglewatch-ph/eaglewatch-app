// Pure, client-safe formatting for the Settings tab's "This month" usage line.
// CI and UIR are always shown (the original rendering); the filing-only kinds
// (IAS / inspection / DAR) appear only once they have checks, because their
// spend counts against the same budget cap.
import { GRAMMAR_KINDS, type GrammarKind } from './kinds'

export type GrammarUsage = Record<GrammarKind, { checks: number; costUsd: number }>

const LABELS: Record<GrammarKind, string> = { ci: 'CI', uir: 'UIR', ias: 'IAS', inspection: 'Inspection', dar: 'DAR' }
const ALWAYS_SHOWN: readonly GrammarKind[] = ['ci', 'uir']

export function emptyGrammarUsage(): GrammarUsage {
  return Object.fromEntries(GRAMMAR_KINDS.map((k) => [k, { checks: 0, costUsd: 0 }])) as GrammarUsage
}

export function usageDetail(usage: GrammarUsage): { total: number; breakdown: string } {
  const total = GRAMMAR_KINDS.reduce((n, k) => n + usage[k].checks, 0)
  const breakdown = GRAMMAR_KINDS
    .filter((k) => ALWAYS_SHOWN.includes(k) || usage[k].checks > 0)
    .map((k) => `${LABELS[k]}: ${usage[k].checks}`)
    .join(' · ')
  return { total, breakdown }
}
