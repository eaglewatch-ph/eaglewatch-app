// lib/allowance/tiers.ts
import type { TierRow } from './types'
import { createClient } from '@/lib/supabase/server'

/**
 * Pure: given all tier rows, return the subset whose version is active on asOfDate.
 * Active = effective_from <= asOfDate < (effective_to OR ∞).
 */
export function resolveTierVersionPure(all: TierRow[], asOfDate: string): TierRow[] {
  const active = all.filter(
    (t) =>
      t.effective_from <= asOfDate &&
      (t.effective_to === null || asOfDate < t.effective_to)
  )
  return active
}

/** DB-aware: load all tier rows, return active version's rows for asOfDate. */
export async function loadActiveTiers(asOfDate: string): Promise<TierRow[]> {
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('allowance_tiers')
    .select('version, effective_from, effective_to, threshold, amount, per_guard_addl')
  if (error) throw error
  return resolveTierVersionPure((data ?? []) as TierRow[], asOfDate)
}
