'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { todayPHT } from '@/lib/datetime/pht'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import type { DetachmentPanelData } from './panel-data'
import { loadDetachmentPanel } from './panel-data-core'
import { drawerMddbdoFrom, type DrawerMddbdo } from './command-drawer-helpers'
import { getDetachmentManhourDeltaPeriod, type ManhourDeltaResult } from '@/lib/detachment-health/period-delta'
import type { BandCount } from '@/lib/experience/types'
import { trailing12Months } from '@/lib/experience/flow'
import {
  monthEndDate, snapshotBandCounts, type SnapshotFact,
} from '@/lib/experience/snapshot'
import {
  firstKnownMonth, seriesEndpoints, stockSparklines,
  type StockSeriesRow, type StockSparkPoint,
} from '@/lib/experience/stock-series'
import { crewHeadline, type CrewHeadline } from '@/lib/experience/drawer-headline'

export type DetachmentCommandData = {
  base: DetachmentPanelData
  manhourDelta: ManhourDeltaResult | null
  supervisors: Array<{ id: string; name: string; position: string; shift: string | null; status: string; awol_notice_sequence: number | null; start_date: string | null }>
  activeCoverage: Array<{ name: string; until: string | null }>
  // True when the viewer may see case-level discipline detail (deployment or
  // human-resources section view). When false, `openIas` is empty and the
  // drawer shows the count only (base.openIas) — never case-level rows.
  openIasVisible: boolean
  openIas: Array<{ id: string; guardId: string; caseNo: string | null; guardName: string; filedAt: string | null }>
  recentMovements: Array<{ id: string; guardName: string; movementType: string; status: string; createdAt: string }>
  // MDDBDO (Mean Days Between Day-offs) — the pooled number of spec §4, the same as the roster Section VI. A sub has
  // none of its own: `{ pooledWith }` names its main.
  mddbdo: DrawerMddbdo
}

export async function getDetachmentCommandData(
  id: string,
): Promise<DetachmentCommandData | null> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the panel read below fetches supervisor numbers with the service role (loadEmployeePii), so it needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'clients')) return null

  const supabase = await createClient()
  const today = todayPHT()
  // Case-level discipline detail is gated by the canonical IAS read surfaces:
  // /discipline-cases (discipline section) + the employee profile discipline
  // tab (human-resources section). A clients-only viewer sees the count
  // (already shown by the inline panel) but not the list.
  const canSeeDiscipline =
    canViewSection(access, 'discipline') || canViewSection(access, 'human-resources')

  const [panel, manhourDelta, supRes, covRes, iasRes, movRes, profRes] = await Promise.all([
    // The panel read also returns the pool entry (withRelievers), which feeds the MDDBDO box below.
    loadDetachmentPanel(supabase, id, today, canViewSection(access, 'human-resources')),
    getDetachmentManhourDeltaPeriod(id),
    (supabase as any)
      .from('detachment_supervisors')
      .select('employee_id, position, shift, employees!employee_id(id, full_name, status, awol_notice_sequence)')
      .eq('detachment_id', id),
    (supabase as any)
      .from('dar_supervisor_coverage')
      .select('id, covering_until, employees!covering_employee_id(full_name)')
      .eq('detachment_id', id)
      .is('revoked_at', null)
      .gte('covering_until', today),
    canSeeDiscipline
      ? (supabase as any)
          .from('ias_records')
          .select('id, blotter_case_no, filed_at, guard_id, employees!guard_id(full_name)')
          .eq('detachment_id', id)
          .is('voided_at', null)
          .order('filed_at', { ascending: false })
          .limit(5)
      : Promise.resolve({ data: [] as unknown[] }),
    (supabase as any)
      .from('guard_movement_reports')
      .select('id, guard_id, movement_type, review_status, created_at, employees!guard_id(full_name)')
      .eq('detachment_id', id)
      .order('created_at', { ascending: false })
      .limit(5),
    // Per-person Start Date (supervisor_profiles.start_date) for the drawer's
    // supervisor list. Small table → fetch all + index by employee.
    (supabase as any)
      .from('supervisor_profiles')
      .select('employee_id, start_date'),
  ])

  if (!panel) return null
  const base = panel.data

  const startDateByEmp = new Map<string, string | null>(
    ((profRes.data ?? []) as any[]).map((r: any) => [r.employee_id as string, (r.start_date as string | null) ?? null]),
  )
  const supervisors = (supRes.data ?? [])
    .filter((s: any) => s.employees)
    // Permanent-out supervisors are hidden from the drawer, same as the
    // detachment assigned list + DAR primary list (kept in the DB).
    .filter((s: any) => !isPermanentOutStatus((s.employees as any)?.status))
    .map((s: any) => ({
      id: s.employee_id as string,
      name: (s.employees as any)?.full_name ?? '—',
      position: s.position ?? '—',
      shift: s.shift ?? null,
      status: (s.employees as any)?.status ?? 'unknown',
      awol_notice_sequence: (s.employees as any)?.awol_notice_sequence ?? null,
      start_date: startDateByEmp.get(s.employee_id as string) ?? null,
    }))

  const activeCoverage = (covRes.data ?? []).map((c: any) => ({
    name: (c.employees as any)?.full_name ?? '—',
    until: c.covering_until ?? null,
  }))

  const openIas = (iasRes.data ?? []).map((r: any) => ({
    id: r.id as string,
    guardId: r.guard_id as string,
    caseNo: r.blotter_case_no ?? null,
    guardName: (r.employees as any)?.full_name ?? '—',
    filedAt: r.filed_at ?? null,
  }))

  const recentMovements = (movRes.data ?? []).map((m: any) => ({
    id: m.id as string,
    guardName: (m.employees as any)?.full_name ?? '—',
    movementType: MOVEMENT_LABEL[m.movement_type as string] ?? m.movement_type ?? '—',
    status: m.review_status ?? 'pending',
    createdAt: m.created_at as string,
  }))

  return {
    base,
    manhourDelta,
    supervisors,
    activeCoverage,
    openIasVisible: canSeeDiscipline,
    openIas,
    recentMovements,
    mddbdo: drawerMddbdoFrom(panel.entry),
  }
}

// ── Crew experience trend (fetched in PARALLEL with getDetachmentCommandData,
//    not inside it) ────────────────────────────────────────────────────────
// Why a separate action: the series RPC costs ~236 ms because its unit filter
// applies AFTER the whole-roster episode pass, and the snapshot is a second
// whole-roster call. Folding either into getDetachmentCommandData's
// Promise.all would move the whole drawer's critical path; fired in parallel
// from the client, the rest of the drawer keeps its current open speed and
// this section shows its own mini-skeleton.
export type DetachmentExperienceTrend = {
  /** Single-source headline — see lib/experience/drawer-headline.ts. Null
   *  when there is no CURRENT-month answer from either source: the snapshot
   *  failed AND the series is hidden from this viewer, failed, or its newest
   *  known point predates the current month. Note the combined state a null
   *  headline can arrive in: `series` may still be non-null (historical line
   *  present, no current reading) — render the line without a headline. */
  headline: CrewHeadline | null
  /** Band strip from TODAY's snapshot (fixed BANDS order). Null = snapshot
   *  RPC failed → the strip drops, headline+line stay. */
  bands: BandCount[] | null
  /** The strip's denominator (counted + unknown members). */
  crewSize: number
  /** 12-mo total-experience points, oldest first; null points = months with
   *  no answer (line BREAKS, never draws 0). Null series = viewer lacks the
   *  series gate OR the series RPC failed. */
  series: StockSparkPoint[] | null
  /** last − first over known points; null when <2 known points OR the newest
   *  known point is stale (a stale line must not claim a live movement). */
  deltaChange: number | null
  /** 'YYYY-MM' the delta measures from (first known point). */
  deltaSince: string | null
  /** First known month when the line doesn't span the window — feeds the
   *  "12 mo · from Apr '26" caption; null = full-width line. */
  seriesFrom: string | null
  /** deployment ‖ human-resources. Gates the sparkline, delta, caption AND
   *  the "View experience →" link — the 12-month history is deliberately
   *  hidden from clients-only admins ([id]/page.tsx:272-277 ruling). The
   *  series is not RETURNED when false (server-enforced, not CSS-hidden). */
  seriesVisible: boolean
}

export async function getDetachmentExperienceTrend(
  id: string,
): Promise<DetachmentExperienceTrend | null> {
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'clients')) return null
  const seriesVisible =
    canViewSection(access, 'deployment') || canViewSection(access, 'human-resources')

  const supabase = await createClient()
  const today = todayPHT()
  const months = trailing12Months(today)
  const currentMonth = today.slice(0, 7)

  const [seriesRes, snapRes] = await Promise.all([
    seriesVisible
      ? (supabase as any).rpc('get_experience_stock_series', {
          p_months: months.map((m) => monthEndDate(m, today)),
          p_detachment_id: id,
          p_client_id: null,
        })
      : Promise.resolve({ data: null, error: null }),
    // No unit param on this RPC — filter server-side below; the company-wide
    // rows (~1.8k) never cross the server→client boundary.
    (supabase as any).rpc('get_experience_snapshot', { p_as_of: today }),
  ])

  // ── Snapshot → this site's members only ──
  let snapshotRows: SnapshotFact[] | null = null
  if (!snapRes.error && Array.isArray(snapRes.data)) {
    snapshotRows = (snapRes.data as SnapshotFact[]).filter((r) => r.det === id)
  } else if (snapRes.error) {
    console.error('[command-drawer] get_experience_snapshot failed', snapRes.error)
  }
  const snapshotSummary = snapshotRows
    ? {
        totalDays: snapshotRows.reduce((s, r) => s + (r.unk ? 0 : r.days), 0),
        counted: snapshotRows.filter((r) => !r.unk).length,
        unknown: snapshotRows.filter((r) => r.unk).length,
      }
    : null

  // ── Series → sparkline points + endpoints ──
  let series: StockSparkPoint[] | null = null
  let seriesLast: { month: string; value: number } | null = null
  let latestRow: StockSeriesRow | undefined
  let deltaChange: number | null = null
  let deltaSince: string | null = null
  let seriesFrom: string | null = null
  if (seriesVisible) {
    if (!seriesRes.error && Array.isArray(seriesRes.data)) {
      const rows = seriesRes.data as StockSeriesRow[]
      const spark = stockSparklines(rows, months)
      series = spark.totalYears
      const ends = seriesEndpoints(spark.totalYears)
      seriesLast = ends.last
      if (ends.last) {
        const byMonth = new Map(rows.map((r) => [r.as_of.slice(0, 7), r]))
        latestRow = byMonth.get(ends.last.month)
      }
      // A stale newest point (site emptied this month) must not claim a live
      // movement — crewHeadline applies the same rule to the headline.
      if (ends.last && ends.last.month === currentMonth) {
        deltaChange = ends.change
        deltaSince = ends.first?.month ?? null
      }
      seriesFrom = firstKnownMonth(spark.totalYears)
    } else if (seriesRes.error) {
      console.error('[command-drawer] get_experience_stock_series failed', seriesRes.error)
    }
  }

  return {
    headline: crewHeadline({ seriesLast, latestRow, currentMonth, snapshot: snapshotSummary }),
    bands: snapshotRows ? snapshotBandCounts(snapshotRows) : null,
    crewSize: snapshotRows?.length ?? 0,
    series,
    deltaChange,
    deltaSince,
    seriesFrom,
    seriesVisible,
  }
}
