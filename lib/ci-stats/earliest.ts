// lib/ci-stats/earliest.ts
// The PHT date the "All" chip on Critical Incident Statistics starts from: the earliest
// live incident the viewer can see, on either date a basis can anchor on (incident_date for
// Incident, created_at for Filed; resolved and emailed never precede the filing). With a client
// selected only that client's incidents count -- the predicate ci_stats_base applies
// (detachments.client_id of the incident's detachment). Read with the caller's own client, so RLS scopes it exactly as it scopes ci_stats -- never service-role.
import 'server-only'
import { earliestPhtDate } from '@/lib/stats/all-range'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

const COLUMNS = ['incident_date', 'created_at'] as const

async function minOf(supabase: Db, col: (typeof COLUMNS)[number], clientId: string | null): Promise<string | null> {
  // The inner embed (disambiguated per the multi-FK rule) drops incidents of other clients, as
  // ci_stats_base's `b.client_id = v_client` does. No client = every incident the viewer can see.
  let q = supabase.from('sa_critical_incidents')
    .select(clientId ? `${col}, detachments!detachment_id!inner(client_id)` : col)
    .is('deleted_at', null).not(col, 'is', null)
  if (clientId) q = q.eq('detachments.client_id', clientId)
  const { data, error } = await Promise.resolve(q.order(col, { ascending: true }).limit(1))
  if (error) throw new Error(error.message)
  return ((data ?? []) as Record<string, string | null>[])[0]?.[col] ?? null
}

/**
 * Null when nothing is visible or a read fails: the page then simply shows no All chip.
 * `clientId` is the RESOLVED client uuid (the one toRpcInput sends as `client`); null/omitted = every client.
 */
export async function loadCiEarliestDate(supabase: Db, today: string, clientId?: string | null): Promise<string | null> {
  try {
    return earliestPhtDate(await Promise.all(COLUMNS.map((c) => minOf(supabase, c, clientId ?? null))), today)
  } catch (e) {
    console.error('[ci-stats] earliest incident date read failed', { error: e })
    return null
  }
}
