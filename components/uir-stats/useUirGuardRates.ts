'use client'
// Per-guard AI correction rates for the UIR Statistics Guards card (3c): a thin wrapper over the generic
// useAiRates hook (abortable request, range guard, too_long / off handling live there) that keeps the
// `byGuard` shape GuardTable reads.
import { useMemo } from 'react'
import type { GuardRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { fetchUirGuardRates } from '@/components/reports/ai-grammar/grammar-fetch'
import { useAiRates } from './useAiRates'

export type GuardRatesState =
  | { status: 'off' }
  | { status: 'loading' }
  | { status: 'too_long' }
  | { status: 'error' }
  | { status: 'ready'; byGuard: Map<string, GuardRateRow> }

const fetchGuardRates = (range: { from: string; toExclusive: string }, signal: AbortSignal) => fetchUirGuardRates(range, signal)
const guardIdOf = (g: GuardRateRow) => g.guardId

export function useUirGuardRates(from: string, to: string, enabled: boolean): GuardRatesState {
  const s = useAiRates<GuardRateRow>({ fetcher: fetchGuardRates, keyOf: guardIdOf, from, to, enabled })
  return useMemo<GuardRatesState>(() => (s.status === 'ready' ? { status: 'ready', byGuard: s.byId } : s), [s])
}
