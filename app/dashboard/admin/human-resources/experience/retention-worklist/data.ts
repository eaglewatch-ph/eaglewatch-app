// app/dashboard/admin/human-resources/experience/retention-worklist/data.ts
// One loader shared by the page and its CSV export route (same posture as
// awol-90d/data.ts) so the download can never disagree with the screen.
//
// Population: guards CURRENTLY inside their first 90 days (any non-terminal
// status — a new hire already on leave is exactly who a check-in should
// reach), grouped under the high-churn sites the AWOL deep-dive names, with
// an all-sites view for everyone else. "First 90 days" anchors at the true
// current-stint start computed from full episode history — see
// lib/experience/retention-worklist.ts for why neither facts.os nor
// hireEvents() can be trusted for that.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadExperienceData } from '@/lib/experience/load'
import { lostRows, trailing12Months } from '@/lib/experience/flow'
import {
  awol90Kpis, earlyAwolByUnit, highChurnUnits, hireEvents, type AwolUnitRow,
} from '@/lib/experience/awol90'
import {
  CHECK_IN_CRITICAL_DAYS, currentStintStart, daysOnPost, isInFirst90, retentionKpis,
  sortWorklistRows, watchWindowFor,
  type RetentionGuardRow, type RetentionKpis, type StintEpisode,
} from '@/lib/experience/retention-worklist'

export type RetentionSite = {
  unit: AwolUnitRow
  client: string | null
  /** Active supervisors assigned to the site ("who runs the check-ins"). */
  supervisors: string[]
  /** The site's first-90-day guards, highest risk first. */
  rows: RetentionGuardRow[]
}

export type RetentionWorklistData = {
  today: string
  /** First day of the oldest trailing-12 bucket — for "matching window" deep links. */
  trailing12From: string
  kpis: RetentionKpis
  /** High-churn sites in deep-dive order (early-AWOL count desc), each with
   *  its current watch rows — kept even when empty ("nothing to check here
   *  right now" is part of the answer). */
  sites: RetentionSite[]
  /** Every first-90-day guard company-wide, highest risk first. */
  rows: RetentionGuardRow[]
  /** Early AWOLs (12 mo) at the high-churn sites vs all early AWOLs — the
   *  "how much of the problem this list watches" figure. */
  siteEarlyAwol: number
  totalEarlyAwol: number
  /** Live deep-dive figures the guidance callout cites. */
  medianDaysToAwol: number | null
  firstMonthSharePct: number | null
  /** Candidates whose stint start could not be placed (no qualifying episode
   *  start) — excluded from every row/count, surfaced in the footnote. */
  unplaced: number
  /** Active guards whose only open episode has NO dated start — tenure
   *  unknowable, so they can't be listed OR ruled out; surfaced in the
   *  footnote instead of silently ignored. */
  unassessable: number
}

export async function loadRetentionWorklist(admin: SupabaseClient): Promise<RetentionWorklistData> {
  const data = await loadExperienceData(admin)
  const today = data.today

  // Same resolvers/window as the AWOL deep-dive — the high-churn set here
  // must be the exact set that page names as the worklist seed.
  const name = (id: string) => data.guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => data.guardMeta.get(id)?.code ?? null
  const detLabel = (id: string | null) => {
    if (!id) return 'Unassigned'
    const nm = data.detNames.get(id) ?? 'Unknown'
    return data.detStatus.get(id) === 'terminated' ? `${nm} (terminated)` : nm
  }
  const lost12 = lostRows(
    data.lostEpisodes, data.factsById, { start: '0001-01-01', end: today }, 'ew', name, code, detLabel,
  )
  const hires = hireEvents(data.gainedEpisodes, data.lostEpisodes, today)
  const byDetachment = earlyAwolByUnit(lost12, hires, detachmentId =>
    detachmentId ? { id: detachmentId, label: detLabel(detachmentId) } : null,
  )
  const highChurn = highChurnUnits(byDetachment.rows)
  const highChurnIds = new Set(highChurn.map(u => u.id))
  const kpis90 = awol90Kpis(lost12)

  // Candidate set: any active-workforce guard whose latest open episode
  // started inside the last 90 days. os >= stint start, so every genuine
  // first-90-day guard is in here; transfers that only LOOK new are weeded
  // out by the exact stint-start computation below. office_staff is a
  // training-only identity, not workforce.
  const candidates = data.facts.filter(f =>
    f.os != null
    && isInFirst90(daysOnPost(f.os, today))
    && !isPermanentOutStatus(f.st)
    && f.st !== 'office_staff',
  )

  // Sites the supervisor lookup must cover: the CANDIDATES' sites (a
  // superset of the kept rows' — kept.det is copied from the candidate fact)
  // ∪ the high-churn seed, so the two chunked reads below have no data
  // dependency and can run in parallel. Fetching a weeded transferee's site
  // costs a few extra rows, never a wrong result.
  const siteIds = [...new Set([
    ...candidates.map(f => f.det).filter((d): d is string => d != null),
    ...highChurn.map(u => u.id),
  ])]
  type SupRow = { detachment_id: string; employees: { full_name: string; status: string | null } | null }
  const [history, supRows, nullStartOpen] = await Promise.all([
    selectAllInChunks<StintEpisode>(
      candidates.map(f => f.id),
      chunk => (admin as any)
        .from('employee_employment_episodes')
        .select('employee_id, start_date, end_date, exit_reason, source')
        .in('employee_id', chunk),
    ),
    // Separated supervisors are dropped below — a resigned supervisor can't
    // run a check-in.
    selectAllInChunks<SupRow>(
      siteIds,
      chunk => (admin as any)
        .from('detachment_supervisors')
        .select('detachment_id, employees!employee_id(full_name, status)')
        .in('detachment_id', chunk),
    ),
    // Guards the list CANNOT assess: an open episode with no dated start (a
    // live data-quality gap — see 20260728010000_episode_start_backfill_trigger)
    // surfaces as facts.os = null, so they never reach the candidate set. The
    // day math is impossible without a date, so they can't be LISTED — but
    // they are COUNTED honestly in the footnote instead of silently ignored.
    fetchAllRows<{ employee_id: string }>(() =>
      (admin as any)
        .from('employee_employment_episodes')
        .select('id, employee_id')
        .is('exit_reason', null)
        .is('start_date', null),
    ),
  ])
  const historyByGuard = new Map<string, StintEpisode[]>()
  for (const e of history) {
    const cur = historyByGuard.get(e.employee_id)
    if (cur) cur.push(e)
    else historyByGuard.set(e.employee_id, [e])
  }

  let unplaced = 0
  const kept: { id: string; status: string; hireDate: string; days: number; det: string | null }[] = []
  for (const f of candidates) {
    const start = currentStintStart(historyByGuard.get(f.id) ?? [], today)
    if (start == null) {
      unplaced += 1
      continue
    }
    const days = daysOnPost(start, today)
    if (!isInFirst90(days)) continue // long-tenured transferee — not a new hire
    kept.push({ id: f.id, status: f.st, hireDate: start, days, det: f.det })
  }

  // Active-workforce guards among the null-start open episodes (facts holds
  // guards only, so non-guards drop out via the lookup). os != null means a
  // SIBLING dated open episode already made them a candidate — not unassessable.
  const unassessable = new Set(
    nullStartOpen.map(r => r.employee_id).filter(id => {
      const f = data.factsById.get(id)
      return f != null && f.os == null && !isPermanentOutStatus(f.st) && f.st !== 'office_staff'
    }),
  ).size

  const supsByDet = new Map<string, string[]>()
  for (const s of supRows) {
    if (!s.employees || isPermanentOutStatus(s.employees.status)) continue
    const cur = supsByDet.get(s.detachment_id)
    if (cur) cur.push(s.employees.full_name)
    else supsByDet.set(s.detachment_id, [s.employees.full_name])
  }
  for (const sups of supsByDet.values()) sups.sort((a, b) => a.localeCompare(b))

  const rows = sortWorklistRows(kept.map(k => ({
    id: k.id,
    name: name(k.id),
    code: code(k.id),
    status: k.status,
    hireDate: k.hireDate,
    daysOnPost: k.days,
    window: watchWindowFor(k.days)?.label ?? '',
    critical: k.days < CHECK_IN_CRITICAL_DAYS,
    detachmentId: k.det,
    detachment: detLabel(k.det),
    client: k.det ? data.detToClient.get(k.det)?.name ?? null : null,
    highChurn: k.det != null && highChurnIds.has(k.det),
    supervisors: k.det ? supsByDet.get(k.det) ?? [] : [],
  })))

  const sites: RetentionSite[] = highChurn.map(unit => ({
    unit,
    client: data.detToClient.get(unit.id)?.name ?? null,
    supervisors: supsByDet.get(unit.id) ?? [],
    rows: rows.filter(r => r.detachmentId === unit.id),
  }))

  return {
    today,
    trailing12From: `${trailing12Months(today)[0]}-01`,
    kpis: retentionKpis(rows),
    sites,
    rows,
    siteEarlyAwol: highChurn.reduce((sum, u) => sum + u.earlyAwol, 0),
    totalEarlyAwol: kpis90.early,
    medianDaysToAwol: kpis90.medianDaysToAwol,
    firstMonthSharePct: kpis90.firstMonthSharePct,
    unplaced,
    unassessable,
  }
}
