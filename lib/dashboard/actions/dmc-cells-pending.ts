// lib/dashboard/actions/dmc-cells-pending.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CardData } from '@/lib/dashboard/types'

// "DMC cells pending SA confirmation" — DTR entries (which are the DMC cells
// per CLAUDE.md invariant #2: "dtr_entries is derived from guard_soundoffs")
// whose `confirmed_at` is NULL, scoped to a recent window so the query stays
// cheap.
//
// SIMPLIFICATION (per plan §H8): we use the canonical `confirmed_at IS NULL`
// signal from `dtr_entries` — that's what `lib/dtr-actions.ts:confirmCells`
// flips when an SA confirms a cell, so it IS the source of truth. The window
// is the last 30 calendar days (PHT). Rows older than that are out of any
// open payroll period and either close along with their batch or surface in
// the audit log elsewhere.
//
// Hero = total pending-cell count. Top 3 rows = detachments with the most
// pending cells, each annotated with the assigned SA's name when available
// (joined via `detachment_supervisors` where `position='Security Assistant'`).
export async function getDmcCellsPendingData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const windowStart = addDaysPHT(today, -30)

  type PendingRow = {
    detachment_id: string
    detachment: { id: string; name: string } | null
  }
  type SaAssignRow = {
    detachment_id: string
    position: string
    employees: { full_name: string | null } | null
  }

  const [pending, saAssignResult] = await Promise.all([
    // Page through ALL unconfirmed cells — PostgREST caps any single request
    // at 1000 rows, so the old .limit(20000) silently truncated the 30-day
    // window and undercounted both the hero total (pending.length) and the
    // per-detachment counts. (.order('id') gives offset paging a stable total
    // order.) Embed the detachment name on the same query to avoid a third
    // round-trip AND the 100+ UUIDs-in-.in() pitfall (CLAUDE.md hard rule).
    fetchAllRows<PendingRow>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('dtr_entries')
        .select('detachment_id, detachment:detachments!detachment_id(id, name)')
        .is('confirmed_at', null)
        .gte('work_date', windowStart)
        .lte('work_date', today)
        .not('detachment_id', 'is', null)
        .order('id', { ascending: true }),
    ).catch((e: unknown) => {
      throw new Error(`DMC cells pending — dtr_entries fetch failed: ${e instanceof Error ? e.message : String(e)}`)
    }),
    // PostgREST embed: explicit FK alias for employees to disambiguate from
    // any other relation (per project memory feedback_postgrest_embed_disambiguation).
    // .limit(500) bounds the SA-name lookup payload (~180 rows live, well under
    // the 1000-row cap — this is a defensive bound, not a paging ceiling).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_supervisors')
      .select('detachment_id, position, employees!employee_id(full_name)')
      .eq('position', 'Security Assistant')
      .limit(500),
  ])

  if (saAssignResult.error)   throw new Error(`DMC cells pending — SA assignment fetch failed: ${saAssignResult.error.message}`)

  const saAssigns = (saAssignResult.data ?? []) as SaAssignRow[]

  // SA-name lookup. If multiple SAs are assigned (rare), pick the first
  // alphabetical for stability.
  const saByDet = new Map<string, string>()
  for (const a of saAssigns) {
    const name = a.employees?.full_name
    if (!name) continue
    const cur = saByDet.get(a.detachment_id)
    if (!cur || name < cur) saByDet.set(a.detachment_id, name)
  }

  // Count pending cells per detachment + capture the embedded name on first
  // sighting of each detachment id.
  const countByDet = new Map<string, number>()
  const detNameById = new Map<string, string>()
  for (const r of pending) {
    countByDet.set(r.detachment_id, (countByDet.get(r.detachment_id) ?? 0) + 1)
    if (r.detachment?.name && !detNameById.has(r.detachment_id)) {
      detNameById.set(r.detachment_id, r.detachment.name)
    }
  }

  const ranked = Array.from(countByDet.entries())
    .map(([id, count]) => ({
      id,
      name: detNameById.get(id) ?? '—',
      saName: saByDet.get(id) ?? null,
      count,
    }))
    .sort((a, b) => b.count - a.count)

  const total = pending.length
  const severity: CardData['severity'] =
    total >= 10 ? 'danger' :
    total >= 5  ? 'warn'   : 'ok'

  const items = ranked.slice(0, 3).map(r => ({
    id: r.id,
    name: r.name,
    subText: r.saName
      ? `SA: ${r.saName} · ${r.count} cell${r.count === 1 ? '' : 's'}`
      : `${r.count} pending cell${r.count === 1 ? '' : 's'}`,
    rightLabel: String(r.count),
    rightSeverity: (r.count >= 10 ? 'danger' : r.count >= 5 ? 'warn' : 'ok') as CardData['severity'],
    href: '/dashboard/reports/securityassistant',
  }))

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/reports/securityassistant',
    emptyMessage: 'All recent DMC cells confirmed.',
  }
}
