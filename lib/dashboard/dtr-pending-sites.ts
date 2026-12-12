// lib/dashboard/dtr-pending-sites.ts
//
// Shared loader for "which sites have pending DTR confirmations" — feeds the
// dashboard card action AND the drill page. Two round-trips (the RPC's ~179
// pre-counted rows + the ~434 accountable-position assignment rows) replacing
// the seven the card used to make paging raw dtr_entries.
//
// NOT auth-gated: every caller is responsible for its own requireAdmin().
import { createClient } from '@/lib/supabase/server'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { ACCOUNTABLE_POSITIONS, type AssignmentRow } from '@/lib/detachment/accountable'
import {
  buildPendingSites,
  type PendingSite,
  type PendingSiteCount,
} from '@/lib/dashboard/dtr-confirmations-pending-pure'

export type { PendingSite }

export async function loadDtrPendingSites(): Promise<{
  sites: PendingSite[]
  windowStart: string
  windowEnd: string
}> {
  const supabase = await createClient()
  const windowEnd = getRequestTodayPHT()
  const windowStart = addDaysPHT(windowEnd, -30)

  const [countsRes, supersRes] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('dtr_pending_sites', {
      p_window_start: windowStart,
      p_window_end: windowEnd,
    }),
    // Accountable-party assignments — chain of command PLUS the Security
    // Assistant fallback (~450 rows, well under the 1000 cap; the .limit is a
    // defensive bound, not a paging ceiling).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, position, employees!employee_id(id, full_name)')
      .in('position', [...ACCOUNTABLE_POSITIONS])
      .limit(2000),
  ])

  if (countsRes.error) throw new Error(`DTR pending sites — RPC failed: ${countsRes.error.message}`)
  if (supersRes.error) throw new Error(`DTR pending sites — supervisors fetch failed: ${supersRes.error.message}`)

  const counts = (countsRes.data ?? []) as PendingSiteCount[]
  const supers = (supersRes.data ?? []) as AssignmentRow[]
  return { sites: buildPendingSites(counts, supers), windowStart, windowEnd }
}
