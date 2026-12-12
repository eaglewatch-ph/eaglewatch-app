import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { loadDuplicateStores, type PairView } from '@/lib/dashboard/duplicate-stores'

const DUPLICATE_STORES_KEY = 'duplicate-stores'
const LABEL = 'Possible duplicate stores'
const DUPLICATE_STORES_DRILL = '/dashboard/admin/anomalies/duplicate-stores'
const CLASSIFICATION = 'operations' as const

// Same-client stores with look-alike names, both active. A twin record splits a
// store's guards, sound-offs and DTR across two ids (2026-10-08: Planet Sports
// Tuguegarao). The drill shows each pair's activity; an admin merges by hand or
// marks the pair "Not a duplicate".
export function pairsToCardItems(open: PairView[]): AnomalyItem[] {
  return open.map((p) => ({
    id: p.key,
    name: `${p.a.name} ↔ ${p.b.name}`,
    href: `/dashboard/admin/clients/detachments/${p.a.id}`,
    subText: p.pair.reason,
    severity: 'warn',
  }))
}

export const duplicateStoresRule: AnomalyRule = {
  key: DUPLICATE_STORES_KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let open: PairView[]
    try {
      ;({ open } = await loadDuplicateStores(supabase, { today, withActivity: false }))
    } catch {
      // The loader rejects with raw PostgREST error objects (not always Error
      // instances) — any rejection means "could not check", never "clear".
      return {
        key: DUPLICATE_STORES_KEY, label: LABEL, classification: CLASSIFICATION,
        count: 0, severity: 'ok', items: [], drillHref: DUPLICATE_STORES_DRILL, unavailable: true,
      }
    }
    const items = pairsToCardItems(open)
    const count = items.length
    return {
      key: DUPLICATE_STORES_KEY, label: LABEL, classification: CLASSIFICATION,
      count, severity: count > 0 ? 'warn' : 'ok', items, drillHref: DUPLICATE_STORES_DRILL,
      subtitle: count > 0 ? 'Check activity, then merge or mark Not a duplicate' : undefined,
    }
  },
}
