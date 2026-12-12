// lib/dashboard/anomalies/rules/long-backout.ts
//
// A back-out means the guard never reported for duty (owner ruling 2026-08-13;
// see lib/experience/constants.ts NEVER_STARTED_EXIT_REASON) — so a backout
// episode spanning MONTHS contradicts its own exit reason. Measured live
// 2026-08-13: 57 backout episodes span more than 90 days (the longest 922
// days). Those guards almost certainly served and should have been filed as
// resigned or dismissed; while they stay misfiled, their service is zeroed out
// of every experience figure (migration 20260813150000) and their exit is
// mis-bucketed in every by-reason breakdown.
//
// The fix is a data correction, not a button here: open the profile's
// employment timeline / movement record and reclassify the exit. The card
// clears as rows are corrected.
//
// Rows whose end_date is the 2026-05-27 bulk-close placeholder are skipped —
// their span is placeholder-vs-start arithmetic, not a real duration, so it
// can neither confirm nor clear the suspicion.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { NEVER_STARTED_EXIT_REASON, isUndatedExit } from '@/lib/experience/constants'
import { daysBetween } from '@/lib/experience/intervals'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'long-backout'
const LABEL = 'Back-outs with months on record'
const DRILL = '/dashboard/admin/anomalies/long-backout'
const CLASSIFICATION = 'hr' as const

/** A back-out spanning more than this many days is suspect: 90 days matches
 *  the early-attrition boundary — nobody "backs out" after a full quarter of
 *  recorded duty. */
export const LONG_BACKOUT_MIN_DAYS = 90

export type LongBackoutEpisode = {
  exit_reason: string | null
  start_date: string | null
  end_date: string | null
  source?: string | null
}

/**
 * Pure predicate: the episode's recorded span in days when it is a suspiciously
 * long back-out, or null when the row is fine (not a back-out, undated either
 * side, placeholder exit date, or short enough to be ordinary paperwork lag).
 */
export function longBackoutDays(ep: LongBackoutEpisode): number | null {
  if (ep.exit_reason !== NEVER_STARTED_EXIT_REASON) return null
  if (ep.start_date == null || ep.end_date == null) return null
  if (isUndatedExit(ep)) return null
  const days = daysBetween(ep.start_date, ep.end_date)
  return days > LONG_BACKOUT_MIN_DAYS ? days : null
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}

type Raw = {
  id: string
  employee_id: string | null
  start_date: string | null
  end_date: string | null
  exit_reason: string | null
  source: string | null
}

type Emp = { id: string; full_name: string | null; guard_code: string | null; status: string | null }

export const longBackoutRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows: Raw[]
    try {
      // Span arithmetic isn't expressible as a PostgREST filter, so fetch every
      // dated backout episode (~1.4k lean rows) and predicate in TS —
      // longBackoutDays() is the authority either way.
      rows = await fetchAllRows<Raw>(() => (supabase as any)
        .from('employee_employment_episodes')
        .select('id, employee_id, start_date, end_date, exit_reason, source')
        .eq('exit_reason', NEVER_STARTED_EXIT_REASON)
        .not('start_date', 'is', null)
        .not('end_date', 'is', null))
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }

    const flagged: { row: Raw; days: number }[] = []
    for (const r of rows) {
      const days = longBackoutDays(r)
      if (days != null) flagged.push({ row: r, days })
    }
    // Longest spans first — the most obviously-misfiled rows lead.
    flagged.sort((a, b) => b.days - a.days)

    // Labels only for the flagged episodes' guards (not every back-out's), read after the predicate. An episode whose
    // guard can't be read keeps no label, exactly as the old left-joined embed returned null.
    const empById = new Map<string, Emp>()
    try {
      const ids = [...new Set(flagged.map((x) => x.row.employee_id).filter((id): id is string => !!id))]
      const emps = await selectAllInChunks<Emp>(ids, (chunk) =>
        (supabase as any).from('employees').select('id, full_name, guard_code, status').in('id', chunk))
      for (const e of emps) empById.set(e.id, e)
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }

    const items: AnomalyItem[] = flagged.map(({ row: r, days }) => {
      const emp = r.employee_id ? empById.get(r.employee_id) ?? null : null
      const code = emp?.guard_code ? `${emp.guard_code} · ` : ''
      const statusLabel = emp?.status
        ? (STATUS_LABELS[emp.status as EmployeeStatus] ?? emp.status)
        : '—'
      return {
        id: r.id,
        name: emp?.full_name || '(no name)',
        // The employment timeline on the profile is where the exit gets
        // reclassified (or the dates corrected).
        href: r.employee_id
          ? `/dashboard/admin/human-resources/employees/${r.employee_id}`
          : '/dashboard/admin/human-resources/employees',
        subText: `${code}${statusLabel} · Back-out after ${days.toLocaleString('en-US')} days on record (${r.start_date} → ${r.end_date}) — likely a misfiled resignation/dismissal`,
        severity: 'warn',
      }
    })

    if (items.length === 0) return EMPTY_OK

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count: items.length,
      severity: 'warn',
      items,
      drillHref: DRILL,
      subtitle: 'A back-out never started — reclassify the exit (or fix the dates) on the profile timeline',
    }
  },
}
