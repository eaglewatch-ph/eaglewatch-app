// Agency-wide compliance anomaly: participating, IDOF-covered active detachments
// whose actual ON-DUTY headcount differs from the IDOF-authorized headcount for
// N consecutive COMPLETED days (window ends yesterday to avoid partial-day noise),
// with NO IDOF filed inside that window — i.e. an undocumented manhour change
// (a suspendable offense per agency policy). Authorized math stays canonical
// (authorizedGdsForDate); actual headcount comes from the read-only RPC
// get_idof_headcount_actuals, called with the SERVICE KEY behind this rule's own
// admin gate (see the comment at that call). Not time-gated — it looks at
// completed days only.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { THRESHOLDS } from '../thresholds'
import { authorizedGdsForDateWithTemp } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { createAdminClient } from '@/lib/supabase/admin'
import type { IdofEntry } from '@/types/master-lists'
import { readDetachmentsIdNameStatus } from '../shared-reads'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

const KEY = 'manhour-change-without-idof'
const LABEL = 'Manhour change without IDOF'
const DRILL_HREF = '/dashboard/admin/anomalies/manhour-change-without-idof'

export type DayPoint = { date: string; authorized: number; actual: number }
export type FlaggedDet = { id: string; name: string; latest: DayPoint }

/** Pure: true when every day in the window has an authoritative count (>0) that
 *  the actual on-duty count fails to match, AND no IDOF was filed in the window. */
export function isManhourChangeWithoutIdof(days: DayPoint[], hasRecentIdof: boolean): boolean {
  if (hasRecentIdof) return false
  if (days.length === 0) return false
  return days.every((d) => d.authorized > 0 && d.actual !== d.authorized)
}

/** Pure: flagged detachments → anomaly rows (one per detachment). */
export function buildManhourChangeItems(flagged: FlaggedDet[], windowDays: number): AnomalyItem[] {
  return flagged.map((f) => ({
    id: f.id,
    name: f.name,
    subText: `${f.latest.actual} on duty vs ${f.latest.authorized} authorized · ${windowDays}d, no IDOF filed`,
    href: `/dashboard/admin/clients/detachments/${f.id}?tab=manhours`,
    severity: 'warn' as const,
  }))
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: 'manhour',
  count: 0, severity: 'ok', items: [], drillHref: DRILL_HREF,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/** Shared with the drill page: load flagged detachments, or null on a DB error. */
export async function loadManhourChangeFlagged(ctx: AnomalyCtx): Promise<FlaggedDet[] | null> {
  const { supabase, today } = ctx
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  const N = THRESHOLDS.manhourChangeDriftDays
  const windowStart = addDaysPHT(today, -N)     // N completed days...
  const windowEnd = addDaysPHT(today, -1)        // ...ending yesterday
  const windowDates: string[] = []
  for (let i = 0; i < N; i++) windowDates.push(addDaysPHT(windowStart, i))

  // 1. active detachments
  const { data: allDets, error: detErr } = await readDetachmentsIdNameStatus(supabase)
  if (detErr) return null
  const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
  const dets = (allDets ?? []).filter((d) => !!d.status && activeStatuses.has(d.status)) as { id: string; name: string }[]
  if (dets.length === 0) return []
  const activeIdSet = new Set(dets.map((d) => d.id))

  // 2. participating detachments (trailing-7d sound-off) — reuse the shared scan
  let participantSet: Set<string>
  if (ctx.soundoffParticipantIds !== undefined) {
    participantSet = new Set(ctx.soundoffParticipantIds.filter((id) => activeIdSet.has(id)))
  } else {
    const histStart = addDaysPHT(today, -THRESHOLDS.soundoffHistoryDays)
    const { gteUtc } = phtDayBoundsUtc(histStart)
    const { data: hist, error: hErr } = await sb
      .from('guard_soundoffs').select('detachment_id').gte('submitted_at', gteUtc).is('deleted_at', null)
    if (hErr) return null
    participantSet = new Set<string>(
      (hist ?? [])
        .map((r: { detachment_id: string | null }) => r.detachment_id)
        .filter((id: string | null): id is string => id !== null && activeIdSet.has(id)),
    )
  }
  if (participantSet.size === 0) return []
  const candidateIds = dets.map((d) => d.id).filter((id) => participantSet.has(id))

  // 3. IDOF rows covering the window + actuals RPC, in parallel
  const [idofByDet, actualByDet] = await Promise.all([
    (async () => {
      const map = new Map<string, IdofEntry[]>()
      // Chunks run in parallel; results are folded in chunk order, so the per-detachment row order is unchanged.
      const chunkResults = await Promise.all(chunk(candidateIds, 50).map(async (ids) => {
        // Both post_types: a TEMPORARY line (augmentation / temporary
        // reduction) is still a filed IDOF — it must both (a) count toward
        // "was this change documented" (hasRecentIdof below) and (b) widen
        // the authorized baseline it's judged against (owner decision
        // 2026-09-24). Filtering to permanent-only here previously flagged
        // an APPROVED, DOCUMENTED augmentation as an undocumented manhour
        // change — the exact false-positive this rule exists to avoid.
        const { data, error } = await sb
          .from('idof_entries').select('*')
          .in('detachment_id', ids)
          .in('post_type', ['permanent', 'temporary'])
          .lte('start_date', windowEnd)
          .or(`end_date.is.null,end_date.gte.${windowStart}`)
        if (error) throw error
        return (data ?? []) as IdofEntry[]
      }))
      for (const rows of chunkResults) {
        for (const row of rows) {
          const arr = map.get(row.detachment_id)
          if (arr) arr.push(row); else map.set(row.detachment_id, [row])
        }
      }
      return map
    })(),
    (async () => {
      // 🚨 SERVICE KEY (same pattern as rules/fatigue.ts). get_idof_headcount_actuals
      // is SECURITY DEFINER over dtr_entries, which this caller reads none of
      // directly; its only gate was is_active_user(), which every active guard
      // passes, and both parameters are a date FILTER rather than a scope. On
      // production a plain guard's own call returned 16,170 rows — 202
      // detachments × 134 days of the agency's daily on-duty headcount —
      // identical to what an admin sees. service_role-only since 20260907200000;
      // the gate is requireAdmin() on the drill page and the admin dashboard
      // that renders the card. Only the RPC moves — every other read in this
      // rule stays on the session client so RLS still applies to it.
      const { data, error } = await (createAdminClient() as any).rpc('get_idof_headcount_actuals', {
        p_start: windowStart, p_end: windowEnd,
      })
      if (error) throw error
      const map = new Map<string, Map<string, number>>()
      for (const r of (data ?? []) as { detachment_id: string; work_date: string; present_count: number }[]) {
        let inner = map.get(r.detachment_id)
        if (!inner) { inner = new Map(); map.set(r.detachment_id, inner) }
        inner.set(r.work_date, Number(r.present_count))
      }
      return map
    })(),
  ]).catch(() => [null, null] as const)

  if (idofByDet === null || actualByDet === null) return null

  // 4. evaluate each participating, IDOF-covered detachment
  const flagged: FlaggedDet[] = []
  for (const det of dets) {
    if (!participantSet.has(det.id)) continue
    const idofs = idofByDet.get(det.id)
    if (!idofs || idofs.length === 0) continue
    // An IDOF filed inside the window (permanent OR temporary — a temporary
    // line is still documentation) means the change WAS documented → skip.
    const hasRecentIdof = idofs.some((i) => i.start_date >= windowStart)
    const points: DayPoint[] = windowDates.map((date) => {
      // Judged against permanent + temporary authorization (owner decision
      // 2026-09-24) — an approved, documented augmentation/reduction widens
      // (or narrows) the baseline `actual` is compared to, instead of only
      // ever comparing against the permanent-only figure.
      const authorized =
        authorizedGdsForDateWithTemp(idofs, date, 'day').effective +
        authorizedGdsForDateWithTemp(idofs, date, 'night').effective
      const actual = actualByDet.get(det.id)?.get(date) ?? 0
      return { date, authorized, actual }
    })
    if (!isManhourChangeWithoutIdof(points, hasRecentIdof)) continue
    flagged.push({ id: det.id, name: det.name, latest: points[points.length - 1] })
  }
  return flagged
}

export const manhourChangeWithoutIdofRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',
  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const flagged = await loadManhourChangeFlagged(ctx)
    if (flagged === null) return UNAVAILABLE
    const items = buildManhourChangeItems(flagged, THRESHOLDS.manhourChangeDriftDays)
    return {
      key: KEY, label: LABEL, classification: 'manhour',
      count: items.length,
      severity: items.length > 0 ? 'warn' : 'ok',
      items, drillHref: DRILL_HREF,
    }
  },
}
