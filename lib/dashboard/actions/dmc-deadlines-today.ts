// lib/dashboard/actions/dmc-deadlines-today.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CardData } from '@/lib/dashboard/types'

// "DMC deadlines today" — active detachments whose Daily Manpower Coverage
// (the DTR cells for today) has NOT yet been filed at all.
//
// SIMPLIFICATION (per plan §H9):
// ─────────────────────────────────────────────────────────────────────────
// The spec hints at "DMC submission deadline today" as if each detachment
// has a per-detachment cutoff time. In reality the only "deadline-like"
// concept on `payroll_periods.dmc_submission_date` is per-batch (payroll
// period), not per-day, and it marks the END of the payroll period — not
// a daily cutoff.
//
// `dtr_entries` are derived from `guard_soundoffs` via the upsert trigger
// in migration 016 (per CLAUDE.md invariant #2). A detachment with zero
// `dtr_entries` for today therefore means NO soundoffs have been filed
// for any guard at that detachment — which is the operational equivalent
// of "DMC hasn't been started yet today".
//
// We therefore surface: active detachments with no `dtr_entries` rows for
// today's PHT date. This is the same SHAPE as DAR Submission Missing
// (H2) but on the dtr_entries side rather than dar_entries.
//
// Hero = count of detachments. Top 3 rows annotate with the assigned SA
// (via `detachment_supervisors WHERE position='Security Assistant'`) when
// available.
// ─────────────────────────────────────────────────────────────────────────
export async function getDmcDeadlinesTodayData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  const [detsResult, filed, saAssignResult] = await Promise.all([
    // Active detachments — universe to compare against (~300 live, well under
    // the cap; .limit is a defensive bound, not a paging ceiling).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments')
      .select('id, name, status')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES])
      .limit(2000),
    // dtr_entries for today — any detachment present here has at least one
    // soundoff filed, so DMC is "started". We only need the distinct
    // detachment_id, but PostgREST has no DISTINCT — so we page ALL rows and
    // dedupe in JS. PostgREST caps any single request at 1000 rows, so the old
    // .limit(20000) silently truncated a typical ~3-5k-cell day and wrongly
    // flagged already-filed detachments as "missing". (.order('id') gives
    // offset paging a stable total order.)
    fetchAllRows<FiledRow>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('dtr_entries')
        .select('detachment_id')
        .eq('work_date', today)
        .not('detachment_id', 'is', null)
        .order('id', { ascending: true }),
    ).catch((e: unknown) => {
      throw new Error(`DMC deadlines today — dtr_entries fetch failed: ${e instanceof Error ? e.message : String(e)}`)
    }),
    // SA assignments — explicit FK alias on employees per project PostgREST
    // embed convention (feedback_postgrest_embed_disambiguation). ~180 rows
    // live, well under the cap.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_supervisors')
      .select('detachment_id, employees!employee_id(full_name)')
      .eq('position', 'Security Assistant')
      .limit(500),
  ])

  if (detsResult.error)      throw new Error(`DMC deadlines today — detachments fetch failed: ${detsResult.error.message}`)
  if (saAssignResult.error)  throw new Error(`DMC deadlines today — SA assignment fetch failed: ${saAssignResult.error.message}`)

  type Det = { id: string; name: string; status: string }
  type FiledRow = { detachment_id: string }
  type SaAssignRow = {
    detachment_id: string
    employees: { full_name: string | null } | null
  }

  const dets = (detsResult.data ?? []) as Det[]
  const saAssigns = (saAssignResult.data ?? []) as SaAssignRow[]

  const filedDetSet = new Set(filed.map(r => r.detachment_id))

  const saByDet = new Map<string, string>()
  for (const a of saAssigns) {
    const name = a.employees?.full_name
    if (!name) continue
    const cur = saByDet.get(a.detachment_id)
    if (!cur || name < cur) saByDet.set(a.detachment_id, name)
  }

  const missing = dets
    .filter(d => !filedDetSet.has(d.id))
    .map(d => ({ id: d.id, name: d.name, saName: saByDet.get(d.id) ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const total = missing.length
  const severity: CardData['severity'] =
    total >= 5 ? 'danger' :
    total >= 1 ? 'warn'   : 'ok'

  const items = missing.slice(0, 3).map(m => ({
    id: m.id,
    name: m.name,
    subText: m.saName ? `SA: ${m.saName}` : 'No SA assigned',
    href: '/dashboard/reports/securityassistant',
  }))

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/reports/securityassistant',
    emptyMessage: 'All active detachments have filed DMC for today.',
  }
}
