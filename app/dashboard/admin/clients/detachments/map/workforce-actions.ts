// app/dashboard/admin/clients/detachments/map/workforce-actions.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { rawDetachmentToMapRow, markerShapeForStatus, type MapRow } from './pin-record'
import { BUCKET_META, WORKFORCE_BUCKETS, STALE_RTB_DAYS, bucketForStatus, bucketForMovementType } from '@/lib/map-lenses/buckets'
import { daysInStatus } from '@/lib/map-lenses/days'
import type { LensPin, WorkforceBucket, WorkforceCounts } from '@/lib/map-lenses/types'
import { driftingIdsForRows } from '@/lib/detachments/drift'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

function canViewWorkforce(access: Awaited<ReturnType<typeof getAdminAccess>>): boolean {
  return canViewSection(access, 'deployment') || canViewSection(access, 'discipline')
}

export type WorkforceLensResult = {
  pins: LensPin[]
  totals: WorkforceCounts
  legacyPermOutCount: number // separated guards with no plottable last detachment
  countsVersion: string // remount key for the cluster group
  totalSites: number // detachments matching the filter (incl. those without coords)
  staleRtbTotal: number // sum of RTB guards stale >STALE_RTB_DAYS across all sites (live only)
  driftingIds: string[] // ids of detachments whose duty window != authorized IDOF hours (PR G)
}

const EMPTY_COUNTS: WorkforceCounts = { deployed: 0, tempOut: 0, permOut: 0, rtb: 0 }

// Shared pin-assembly used by the live + historical loaders. `mode` only affects
// the popup-row label prefix ("entered " for historical, since those are EVENTS
// not a head-count). Only detachments with coordinates are plotted.
function assembleWorkforcePins(
  rows: MapRow[],
  byDet: Map<string, WorkforceCounts>,
  mode: 'live' | 'history',
): { pins: LensPin[]; totals: WorkforceCounts } {
  const totals: WorkforceCounts = { ...EMPTY_COUNTS }
  const pins: LensPin[] = []
  const labelPrefix = mode === 'history' ? 'entered ' : ''
  for (const r of rows) {
    if (r.latitude == null || r.longitude == null) continue
    const counts = byDet.get(r.id) ?? { ...EMPTY_COUNTS }
    for (const b of WORKFORCE_BUCKETS) totals[b] += counts[b]
    const composition = WORKFORCE_BUCKETS
      .filter((b) => counts[b] > 0)
      .map((b) => ({ key: b, color: BUCKET_META[b].color, count: counts[b] }))
    const subtitleParts = [r.client_name, r.city, r.area].filter((x): x is string => !!x && x.trim() !== '')
    pins.push({
      id: r.id, name: r.name, lat: r.latitude, lng: r.longitude,
      shape: markerShapeForStatus(r.status), status: r.status,
      approximate: r.geocode_precision === 'approximate', precision: r.geocode_precision, source: r.geocode_source,
      fillColor: composition[0]?.color ?? '#94a3b8',
      composition: composition.length ? composition : [{ key: 'empty', color: '#e2e8f0', count: 0 }],
      badge: null, faded: false,
      driftReconciledAt: r.drift_reconciled_at ?? null,
      popup: {
        title: r.name,
        subtitle: subtitleParts.join(' · '),
        rows: WORKFORCE_BUCKETS.filter((b) => counts[b] > 0).map((b) => [labelPrefix + BUCKET_META[b].short, String(counts[b])] as [string, string]),
        approximate: r.geocode_precision === 'approximate',
      },
    })
  }
  return { pins, totals }
}

export async function getWorkforceLensPins(
  serialized: SerializedFilter,
  opts?: { permWindowDays?: number; borrowedAtHost?: boolean },
): Promise<WorkforceLensResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { pins: [], totals: { ...EMPTY_COUNTS }, legacyPermOutCount: 0, countsVersion: 'denied', totalSites: 0, staleRtbTotal: 0, driftingIds: [] }
  const supabase = await createClient()

  // 1) Filtered detachment base (same filters as coverage/masterlist).
  const { filtered } = await loadFilteredDetachmentBase(serialized)
  const rows = filtered.map(rawDetachmentToMapRow)

  // 2) Live bucket counts + stale-RTB counts — fetch in parallel (movement table is tiny).
  // Service-role client: these RPCs are SECURITY DEFINER with no identity check
  // of their own, and their `authenticated` EXECUTE grant is revoked, so a
  // signed-in guard can't POST /rest/v1/rpc/* straight past the requireAdmin()
  // + canViewWorkforce() gates above. They return org-wide aggregates either
  // way — no RLS scoping is lost by moving off the session client.
  const [{ data: countRows }, { data: staleRows }] = await Promise.all([
    (createAdminClient() as any).rpc('workforce_lens_live_counts', {
      p_perm_window_days: opts?.permWindowDays ?? 180,
      p_borrowed_at_host: opts?.borrowedAtHost ?? false,
    }),
    (createAdminClient() as any).rpc('workforce_rtb_stale_counts', { p_days: STALE_RTB_DAYS }),
  ])
  const byDet = new Map<string, WorkforceCounts>()
  for (const r of (countRows ?? []) as { detachment_id: string; bucket: WorkforceBucket | null; n: number }[]) {
    if (!r.bucket) continue
    const c = byDet.get(r.detachment_id) ?? { ...EMPTY_COUNTS }
    c[r.bucket] = r.n
    byDet.set(r.detachment_id, c)
  }
  const staleByDet = new Map<string, number>()
  for (const r of (staleRows ?? []) as { detachment_id: string; n: number }[]) {
    staleByDet.set(r.detachment_id, r.n)
  }

  // 3) Legacy perm-out = separated guards minus those plotted by the RPC.
  const plottedPermOut = [...byDet.values()].reduce((a, c) => a + c.permOut, 0)
  const { count: separatedTotal } = await supabase
    .from('employees')
    .select('id', { count: 'exact', head: true })
    .in('status', [...EMPLOYEE_INACTIVE_STATUSES])
  const legacyPermOutCount = Math.max(0, (separatedTotal ?? 0) - plottedPermOut)

  // 4) Build pins via the shared assembler (only detachments with coords).
  const { pins, totals } = assembleWorkforcePins(rows, byDet, 'live')
  // Attach stale-RTB counts to each pin.
  for (const p of pins) {
    const s = staleByDet.get(p.id)
    if (s) p.staleRtb = s
  }
  const staleRtbTotal = [...staleByDet.values()].reduce((a, n) => a + n, 0)
  // countsVersion: cheap signature so the cluster group remounts when data changes.
  const countsVersion = `${pins.length}:${totals.deployed}:${totals.tempOut}:${totals.rtb}:${totals.permOut}`
  const today = todayPHT()
  const driftingIds = await driftingIdsForRows(supabase, filtered as any, today)
  return { pins, totals, legacyPermOutCount, countsVersion, totalSites: rows.length, staleRtbTotal, driftingIds }
}

// ── Historical range ────────────────────────────────────────────────────────
// Counts = guards who ENTERED each bucket within [start, end] (events, not a
// head-count). No perm-out best-effort here (separations in range are counted as
// entered-permOut by the RPC), so legacyPermOutCount is 0.
export type WorkforceHistoryResult = WorkforceLensResult & {
  start: string
  end: string
  deltaByBucket: WorkforceCounts // change vs the immediately-preceding equal-length window
}

/** Shift a YYYY-MM-DD date string by `days` days (anchored noon UTC for DST safety). */
function shiftDate(d: string, days: number): string {
  return new Date(Date.parse(d + 'T12:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
}

export async function getWorkforceHistoricalPins(serialized: SerializedFilter, start: string, end: string): Promise<WorkforceHistoryResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { pins: [], totals: { ...EMPTY_COUNTS }, legacyPermOutCount: 0, countsVersion: 'denied', totalSites: 0, staleRtbTotal: 0, driftingIds: [], start, end, deltaByBucket: { ...EMPTY_COUNTS } }
  const supabase = await createClient()
  const { filtered } = await loadFilteredDetachmentBase(serialized)
  const rows = filtered.map(rawDetachmentToMapRow)

  // Compute the preceding window of equal length for the delta.
  const deltaDays = Math.round((Date.parse(end + 'T12:00:00Z') - Date.parse(start + 'T12:00:00Z')) / 86_400_000)
  const prevEnd = shiftDate(start, -1)
  const prevStart = shiftDate(start, -(deltaDays + 1))

  // Fetch current window + previous window in parallel.
  const [{ data: countRows }, { data: prevRows }] = await Promise.all([
    (createAdminClient() as any).rpc('workforce_lens_history', { p_start: start, p_end: end }),
    (createAdminClient() as any).rpc('workforce_lens_history', { p_start: prevStart, p_end: prevEnd }),
  ])

  const byDet = new Map<string, WorkforceCounts>()
  for (const r of (countRows ?? []) as { detachment_id: string; bucket: WorkforceBucket | null; n: number }[]) {
    if (!r.bucket) continue
    const c = byDet.get(r.detachment_id) ?? { ...EMPTY_COUNTS }
    c[r.bucket] = r.n
    byDet.set(r.detachment_id, c)
  }

  // Sum current + previous totals per bucket for the delta.
  const { pins, totals } = assembleWorkforcePins(rows, byDet, 'history')

  const prevTotals: WorkforceCounts = { ...EMPTY_COUNTS }
  for (const r of (prevRows ?? []) as { detachment_id: string; bucket: WorkforceBucket | null; n: number }[]) {
    if (!r.bucket) continue
    prevTotals[r.bucket] += r.n
  }

  const deltaByBucket: WorkforceCounts = {
    deployed: totals.deployed - prevTotals.deployed,
    tempOut: totals.tempOut - prevTotals.tempOut,
    rtb: totals.rtb - prevTotals.rtb,
    permOut: totals.permOut - prevTotals.permOut,
  }

  // Drift is a current-state signal — use today, not the historical range bounds.
  const today = todayPHT()
  const driftingIds = await driftingIdsForRows(supabase, filtered as any, today)
  return { pins, totals, legacyPermOutCount: 0, countsVersion: `hist:${start}:${end}:${pins.length}`, totalSites: rows.length, staleRtbTotal: 0, driftingIds, start, end, deltaByBucket }
}

// ── Per-site roster panel ───────────────────────────────────────────────────
const PERM_WINDOW_DAYS = 180
const PANEL_ACTIVE_STATUSES = [
  'issued_assignment_order', 'on_duty', 'borrowed',
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
  'on_paternity_leave', 'on_201_completion_leave', 'on_training_leave', 'on_educational_leave',
  'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation',
  'under_investigation', 'suspended', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
]
const SEPARATED_STATUSES: string[] = [...EMPLOYEE_INACTIVE_STATUSES]

export type PanelGuard = { id: string; name: string; guardCode: string | null; bucket: WorkforceBucket; daysInStatus: number | null }
export type WorkforceSitePanelResult = { detachmentId: string; name: string; guards: PanelGuard[] }


// The live per-site roster: active guards at this detachment (deployed/temp-out/
// rtb), PLUS perm-out guards whose latest non-cancelled movement landed here within
// the recency window — so the panel's buckets match the donut + badge exactly
// (correction #1). Days-in-status prefers the latest movement whose bucket matches
// the guard's current bucket (correction #4).
export async function getWorkforceSitePanel(detachmentId: string): Promise<WorkforceSitePanelResult | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { error: 'No access' }
  const supabase = await createClient()
  const today = todayPHT()
  const windowStart = addDaysPHT(todayPHT(), -PERM_WINDOW_DAYS)

  const { data: det } = await supabase.from('detachments').select('name').eq('id', detachmentId).maybeSingle()
  if (!det) return { error: 'Detachment not found' }

  // 1) Active guards currently at this detachment.
  const { data: emps } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status')
    .eq('detachment_id', detachmentId)
    .in('status', PANEL_ACTIVE_STATUSES)
  const empRows = (emps ?? []) as { id: string; full_name: string; guard_code: string | null; status: string }[]

  // Days-in-status: fetch each active guard's non-cancelled movements (date-desc;
  // movement history is sparse). Prefer the latest whose movement-type bucket
  // matches the guard's current status bucket; else latest overall; else —.
  const activeIds = empRows.map((e) => e.id)
  const movesByGuard = new Map<string, { type: string; date: string }[]>()
  for (let i = 0; i < activeIds.length; i += 50) {
    const chunk = activeIds.slice(i, i + 50)
    const { data } = await (supabase as any)
      .from('guard_movement_reports')
      .select('guard_id, movement_type, effective_date, created_at')
      .in('guard_id', chunk)
      .not('review_status', 'in', '("cancelled","withdrawn")')
      .order('effective_date', { ascending: false })
      .order('created_at', { ascending: false })
    for (const r of (data ?? []) as { guard_id: string; movement_type: string; effective_date: string }[]) {
      const arr = movesByGuard.get(r.guard_id) ?? []
      arr.push({ type: r.movement_type, date: r.effective_date })
      movesByGuard.set(r.guard_id, arr)
    }
  }

  const guards: PanelGuard[] = []
  for (const e of empRows) {
    const bucket = bucketForStatus(e.status)
    if (!bucket) continue
    const moves = movesByGuard.get(e.id) ?? [] // already date-desc
    const matching = moves.find((m) => bucketForMovementType(m.type) === bucket)
    const chosen = matching ?? moves[0]
    guards.push({ id: e.id, name: e.full_name, guardCode: e.guard_code, bucket, daysInStatus: daysInStatus(chosen?.date ?? null, today) })
  }

  // 2) Perm-out guards plotted at THIS site (correction #1): separated guards whose
  //    LATEST non-cancelled movement detachment == this site within the window —
  //    mirrors the perm-out arm of workforce_lens_live_counts.
  // Pre-filter candidates to the recency window: a candidate whose only movement
  // here is older than windowStart is dropped by the post-hoc latest-check anyway,
  // so this is lossless AND keeps the otherwise-unbounded scan under PostgREST's
  // 1000-row cap. Order by date desc so that IF a site ever exceeds the cap, the
  // rows kept are the most-recent (the ones the latest-check actually cares about).
  const { data: atDet } = await (supabase as any)
    .from('guard_movement_reports')
    .select('guard_id, employees!guard_id(status)')
    .eq('detachment_id', detachmentId)
    .gte('effective_date', windowStart)
    .not('review_status', 'in', '("cancelled","withdrawn")')
    .order('effective_date', { ascending: false })
  const candIds = [...new Set(
    ((atDet ?? []) as { guard_id: string; employees: { status: string } | null }[])
      .filter((r) => r.employees && SEPARATED_STATUSES.includes(r.employees.status))
      .map((r) => r.guard_id),
  )]
  for (let i = 0; i < candIds.length; i += 50) {
    const chunk = candIds.slice(i, i + 50)
    const { data } = await (supabase as any)
      .from('guard_movement_reports')
      .select('guard_id, detachment_id, effective_date, created_at, employees!guard_id(full_name, guard_code)')
      .in('guard_id', chunk)
      .not('review_status', 'in', '("cancelled","withdrawn")')
      .order('effective_date', { ascending: false })
      .order('created_at', { ascending: false })
    const seen = new Set<string>()
    for (const r of (data ?? []) as { guard_id: string; detachment_id: string | null; effective_date: string; employees: { full_name: string | null; guard_code: string | null } | null }[]) {
      if (seen.has(r.guard_id)) continue // first row per guard = latest movement
      seen.add(r.guard_id)
      if (r.detachment_id === detachmentId && r.effective_date >= windowStart) {
        guards.push({
          id: r.guard_id,
          name: r.employees?.full_name ?? '—',
          guardCode: r.employees?.guard_code ?? null,
          bucket: 'permOut',
          daysInStatus: daysInStatus(r.effective_date, today),
        })
      }
    }
  }

  return { detachmentId, name: (det as { name: string }).name, guards }
}

// ── Per-detachment counts (for the Command Drawer workforce strip) ───────────
// Reuses getWorkforceSitePanel so the counts match the donut exactly.
export async function getWorkforceCountsForDetachment(
  detachmentId: string,
): Promise<WorkforceCounts | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { error: 'No access' }
  const result = await getWorkforceSitePanel(detachmentId)
  if ('error' in result) return { error: result.error }
  const counts: WorkforceCounts = { ...EMPTY_COUNTS }
  for (const g of result.guards) {
    counts[g.bucket] += 1
  }
  return counts
}

// ── Historical per-site panel: the triggering movements in range ─────────────
// In the historical view the panel lists the movements that drove the entered-
// bucket counts ("Juan D. → RTB · Jun 3"), ordered newest first. Counts are
// EVENTS, not a head-count (correction #9).
export type SiteMovement = { id: string; guardId: string; guardName: string; bucket: WorkforceBucket | null; movementType: string; date: string }

export async function getWorkforceSiteMovements(detachmentId: string, start: string, end: string): Promise<SiteMovement[] | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { error: 'No access' }
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, guard_id, movement_type, effective_date, employees!guard_id(full_name)')
    .eq('detachment_id', detachmentId)
    .gte('effective_date', start).lte('effective_date', end)
    .not('review_status', 'in', '("cancelled","withdrawn")')
    .order('effective_date', { ascending: false })
  return ((data ?? []) as { id: string; guard_id: string; movement_type: string; effective_date: string; employees: { full_name: string | null } | null }[]).map((r) => ({
    id: r.id, guardId: r.guard_id, guardName: r.employees?.full_name ?? '—',
    bucket: bucketForMovementType(r.movement_type), movementType: r.movement_type, date: r.effective_date,
  }))
}
