// One server loader behind the Accessibility chase surfaces: the By detachment
// table, the By guard filter, the chase-pack PDF and the Excel all build from
// loadChaseGuards(), so their counts cannot disagree. Reads roster guards with
// the caller's client (admin-gated callers only) and classifies them against
// the active accounts of the shared request-scoped profiles read.
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { getRequestNow } from '@/lib/datetime/request-now'
import { getActiveNonAdminProfiles } from './loader'
import { loadChaseRoster } from './chase-roster'
import {
  classifyGuards, summariseByDetachment, NO_DETACHMENT_KEY, NO_DETACHMENT_LABEL,
  type ChaseDetachmentRow, type ChaseGuard,
} from './chase'

export type ChaseData = { guards: ChaseGuard[]; rows: ChaseDetachmentRow[]; noAccountTotal: number }

function buildChaseData(guards: ChaseGuard[]): ChaseData {
  return {
    guards,
    rows: summariseByDetachment(guards),
    noAccountTotal: guards.filter((g) => g.bucket === 'no_account').length,
  }
}

/** Every active roster guard that needs chasing, bucketed once (No account / Never confirmed / Expired). Request-scoped. */
export const loadChaseGuards = cache(async (): Promise<ChaseData> => {
  const [roster, { activeAccounts, links }] = await Promise.all([loadChaseRoster(), getActiveNonAdminProfiles()])
  return buildChaseData(classifyGuards(roster, activeAccounts, getRequestNow(), links))
})

/** Restrict chase data to the given detachment keys (ids and/or 'none' for guards with no detachment); null = everything.
 *  The rows are re-summarised from the kept guards so a filtered table can never disagree with its own list. */
export function filterChaseByDetachments(data: ChaseData, keys: readonly string[] | null): ChaseData {
  if (keys === null) return data
  const wanted = new Set(keys)
  return buildChaseData(data.guards.filter((g) => wanted.has(g.detachmentId ?? NO_DETACHMENT_KEY)))
}

/** Resolve a raw `?detachment=` value (a detachment id or 'none') to the filter key and its display name. The name comes from the chase rows,
 *  else from the detachments table (a fully compliant detachment has no chase row); a value that is not a detachment drops the filter (null). */
export async function resolveChaseDetachment(
  raw: string | undefined, chase: ChaseData,
): Promise<{ key: string; name: string } | null> {
  if (raw === NO_DETACHMENT_KEY) return { key: NO_DETACHMENT_KEY, name: NO_DETACHMENT_LABEL }
  if (!isUuid(raw)) return null
  const key = raw.toLowerCase()
  const known = chase.rows.find((r) => r.key === key)
  if (known) return { key, name: known.detachmentName }
  const supabase = await createClient()
  const { data, error } = await supabase.from('detachments').select('id, name').eq('id', key).maybeSingle()
  if (error) throw error
  return data ? { key, name: (data as { name: string | null }).name ?? 'Unnamed detachment' } : null
}
