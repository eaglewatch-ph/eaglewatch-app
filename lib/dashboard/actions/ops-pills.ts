// lib/dashboard/actions/ops-pills.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getDcCoveredDetachmentIds } from '@/lib/detachments/supervised-ids'

// Tier 7 ops pills — lightweight system-health signals rendered as chips
// below the Tier 2 grid. Each pill returns a value + a state
// (green / amber / red) so the component can group "X systems healthy"
// vs. "needs attention" without re-deriving severity.
//
// All queries are count-only or small-row reads, parallelized. Hard errors
// throw — per CLAUDE.md, server actions never silently `?? 0`.
//
// The Arrival-overdue pill is conditional: it's only added when the Arrival
// Sound-off feature is globally enabled (dark by default → no DB work, no pill).

export type OpsPillState = 'green' | 'amber' | 'red'
export type OpsPill = {
  key: string
  label: string
  value: number | string
  state: OpsPillState
}

type CronRunRow = {
  jobid: number | null
  jobname: string | null
  status: string | null
  return_message: string | null
  start_time: string | null
  end_time: string | null
  duration_ms: number | null
}

// pg_cron uses 'succeeded' for happy-path; 'starting' / 'running' are
// in-flight, not failure. Anything else (failed, timeout, aborted…) is
// a failure. Mirrors lib in /dashboard/admin/cron-health/page.tsx.
function isCronFailure(status: string | null): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'starting' || s === 'running') return false
  return true
}

export async function getOpsPills(): Promise<OpsPill[]> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Pull a generous slice of cron history (200 rows) so the 24h window
  // covers high-frequency jobs (e.g. refresh-consecutive-streaks fires
  // every 5 min → ~288 runs/day). 200 is enough to catch a failure that
  // happened in the last few hours alongside the chatty successful jobs.
  // Even if older failures fall outside the slice, a job that's broken
  // outright will fail repeatedly and surface within the cap.
  const [cronResult, detsResult, idofRows, dcCoveredIds, orphanSaResult, arrivalCounts] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('get_cron_job_runs', { p_limit: 200 }),
    // Active detachments — used for both the "no IDOF today" and
    // "no DC assigned" comparisons.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments')
      .select('id')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES]),
    // All IDOF entries whose date range covers today (PHT). Detachments
    // not in this set are "uncovered" — but we further restrict to active
    // detachments in JS. fetchAllRows pages past the 1000-row cap so the
    // covered set is complete.
    fetchAllRows<{ detachment_id: string | null }>(() => (supabase as any).from('idof_entries')
      .select('detachment_id')
      .lte('start_date', today)
      .or(`end_date.is.null,end_date.gte.${today}`)
      .order('id'),
    ).catch((e: any) => { throw new Error(`Ops pills — idof coverage failed: ${e?.message}`) }),
    // Distinct detachment_ids that have at least one active Detachment
    // Commander assigned (permanent-out DCs excluded — PR #634). Shared
    // with the pill drill + full dc-missing list so all three agree.
    getDcCoveredDetachmentIds(supabase),
    // Orphan SA assignments — sa_store_assignments has no detachment_id
    // column (CLAUDE.md invariant #11); orphans are rows whose store has
    // detachment_id IS NULL. Use a PostgREST embedded filter via
    // !inner join on the store.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_store_assignments')
      .select('id, stores!inner(id, detachment_id)', { count: 'exact', head: false })
      .is('stores.detachment_id', null)
      .limit(5000),
    // Arrival sound-offs today (across all enabled detachments) — all statuses
    // in ONE call, tallied by state in JS (avoids 3 round-trips). null when the
    // feature is dark → no pills and zero DB work. The reader uses the
    // service-role admin client, which THROWS on a DB error (unlike the
    // session-client reads above, which surface `result.error`). A bare throw
    // inside Promise.all would reject the whole panel, so isolate it: on failure
    // resolve to null (hide just the arrival pills, keep cron/idof/dc/orphan).
    isArrivalSoundoffGloballyEnabled()
      ? getArrivalObligations({ detachmentIds: null, dateFrom: today, dateTo: today })
          .then(({ rows }) => {
            let pending = 0, overdue = 0, confirmed = 0
            for (const r of rows) {
              if (r.status.state === 'pending') pending++
              else if (r.status.state === 'overdue') overdue++
              else confirmed++
            }
            return { pending, overdue, confirmed } as { pending: number; overdue: number; confirmed: number } | null
          })
          .catch(() => null as { pending: number; overdue: number; confirmed: number } | null)
      : Promise.resolve<{ pending: number; overdue: number; confirmed: number } | null>(null),
  ])

  if (cronResult.error)       throw new Error(`Ops pills — cron health failed: ${cronResult.error.message}`)
  if (detsResult.error)       throw new Error(`Ops pills — active detachments failed: ${detsResult.error.message}`)
  if (orphanSaResult.error)   throw new Error(`Ops pills — orphan SA failed: ${orphanSaResult.error.message}`)

  // ── Pill 1: Cron health ───────────────────────────────────────────────
  // Count failed runs in the last 24h. Sample threshold mirrors the
  // CronHealthPage logic but extends the window from "most recent 5"
  // (banner) to "any failure today" (admins want to know overnight too).
  const cronRows = (cronResult.data ?? []) as CronRunRow[]
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000
  const failuresLast24h = cronRows.filter(r => {
    if (!isCronFailure(r.status)) return false
    if (!r.start_time) return false
    return new Date(r.start_time).getTime() >= cutoffMs
  }).length

  // ── Pill 2: Detachments without IDOF coverage today ───────────────────
  // active_dets ∖ dets with any IDOF row covering today. Set difference in JS;
  // the IDOF side pages all rows (fetchAllRows), active dets are well under the cap.
  type IdRow = { id: string }
  const activeIds = new Set(((detsResult.data ?? []) as IdRow[]).map(d => d.id))
  const coveredIds = new Set<string>()
  for (const r of idofRows) {
    if (r.detachment_id) coveredIds.add(r.detachment_id)
  }
  let detsWithoutIdof = 0
  for (const id of activeIds) {
    if (!coveredIds.has(id)) detsWithoutIdof++
  }

  // ── Pill 3: Active detachments without a DC assignment ────────────────
  // Reframed from "supervisors without DC assignment" (not well-defined —
  // detachment_supervisors.detachment_id is NOT NULL) to the operationally
  // meaningful version: how many active detachments are missing a DC. This
  // is the number admins actually need to chase.
  let detsWithoutDc = 0
  for (const id of activeIds) {
    if (!dcCoveredIds.has(id)) detsWithoutDc++
  }

  // ── Pill 4: Orphan SA assignments ─────────────────────────────────────
  // Per CLAUDE.md invariant #11: sa_store_assignments is auto-mirrored
  // from detachment_supervisors, but a few stores with detachment_id IS
  // NULL can't be mirrored — those rows are orphans.
  // count via .select(count:'exact', head:false) — PostgREST returns
  // `count` on the result object.
  const orphanSaCount =
    (orphanSaResult.count as number | null | undefined) ??
    (Array.isArray(orphanSaResult.data) ? orphanSaResult.data.length : 0)

  const pills: OpsPill[] = [
    {
      key: 'cron',
      label: 'Cron',
      value: failuresLast24h === 0 ? 'OK' : `${failuresLast24h} failed`,
      state: failuresLast24h === 0 ? 'green'
        : failuresLast24h >= 3 ? 'red'
        : 'amber',
    },
    {
      key: 'idof-coverage',
      label: 'Detachments without IDOF today',
      value: detsWithoutIdof,
      state: detsWithoutIdof === 0 ? 'green' : 'amber',
    },
    {
      key: 'dc-assignment',
      label: 'Detachments without DC',
      value: detsWithoutDc,
      state: detsWithoutDc === 0 ? 'green' : 'amber',
    },
    {
      key: 'orphan-sa',
      label: 'Orphan SA rows',
      value: orphanSaCount,
      state: orphanSaCount === 0 ? 'green' : 'amber',
    },
  ]

  // Conditional: only when Arrival Sound-off is enabled. All three arrival-state
  // pills are emitted together — awaiting (amber when >0), overdue (red when >0),
  // confirmed (always green) — so the dashboard shows the full picture in one
  // glance rather than just the bad-news count.
  if (arrivalCounts !== null) {
    const { pending, overdue, confirmed } = arrivalCounts
    pills.push(
      {
        key: 'arrival-awaiting',
        label: 'Arrival awaiting',
        value: pending,
        state: pending > 0 ? 'amber' : 'green',
      },
      {
        key: 'arrival-overdue',
        label: 'Arrival overdue',
        value: overdue,
        state: overdue > 0 ? 'red' : 'green',
      },
      {
        key: 'arrival-confirmed',
        label: 'Arrived',
        value: confirmed,
        state: 'green',
      },
    )
  }

  return pills
}
