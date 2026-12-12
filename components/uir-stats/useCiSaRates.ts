'use client'
// Per-SA AI correction rates for the CI Statistics card (3d-2): a thin wrapper over the generic useAiRates hook
// (abortable request, range guard, too_long / off handling live there). Rows are keyed by SA id.
import type { SaRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { fetchCiSaRates } from '@/components/reports/ai-grammar/grammar-fetch'
import { useAiRates, type RatesState } from './useAiRates'

const fetchRates = (range: { from: string; toExclusive: string }, signal: AbortSignal) => fetchCiSaRates(range, signal)
const saIdOf = (r: SaRateRow) => r.saId

export function useCiSaRates(from: string, to: string, enabled: boolean): RatesState<SaRateRow> {
  return useAiRates<SaRateRow>({ fetcher: fetchRates, keyOf: saIdOf, from, to, enabled })
}
