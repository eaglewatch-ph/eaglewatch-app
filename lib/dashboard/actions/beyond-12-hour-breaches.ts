// lib/dashboard/actions/beyond-12-hour-breaches.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { CardData } from '@/lib/dashboard/types'
import { durationLabel } from '@/lib/beyond-12/clock'

// "Beyond-12-hour breaches" — shifts logged today that ran over 12 hours.
//
// REUSE STRATEGY (per plan §H15):
// ─────────────────────────────────────────────────────────────────────────
// The existing `/dashboard/reports/beyond-12-hours` surface reads from
// the `beyond_12_hours` table — a USER-FILED report where guards
// explicitly submit "I worked >12 hours" or "post was unmanned"
// (`report_type IN ('beyond_12_hours','unmanned_post')`). Every row
// with `report_type='beyond_12_hours'` IS a breach by construction;
// there is no derived "compute shift_hours > 12 from dtr_entries" logic
// to reuse — the report is the source of truth.
//
// We therefore count rows where:
//   `report_type = 'beyond_12_hours'`
//   AND `incident_date = today` (PHT)
//
// Per-row duration depends on who filed the report:
//   - `filed_via = 'supervisor'` (Beyond 12 supervisor form): the extension
//     is `durationLabel(regular_end_at, time_out_at)` (e.g. "34 min"); the
//     detachment is the report's own `detachment_id`.
//   - `filed_via = 'guard'` (old guard form, read-only): computed from
//     `start_time` / `end_time` (PG `time`, HH:MM:SS); overnight shifts
//     (end < start) add 24h. The detachment falls back to the guard's
//     current one, since old rows carry no detachment of their own.
// The count is unchanged: every row for today is one breach.
// ─────────────────────────────────────────────────────────────────────────

const parseTimeToMinutes = (t: string | null): number | null => {
  if (!t) return null
  const [hh, mm] = t.split(':').map(Number)
  if (Number.isNaN(hh) || Number.isNaN(mm)) return null
  return hh * 60 + mm
}

const fmtHoursMinutes = (start: string | null, end: string | null): string => {
  const s = parseTimeToMinutes(start)
  const e = parseTimeToMinutes(end)
  if (s == null || e == null) return '—'
  let mins = e - s
  if (mins < 0) mins += 24 * 60  // overnight shift wraparound
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return `${h}h ${m.toString().padStart(2, '0')}m`
}

export async function getBeyond12HourBreachesData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Embed guard via FK alias on employees so we get full_name +
  // detachment_id in one query. Project convention: explicit
  // `!guard_id` alias per `feedback_postgrest_embed_disambiguation`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (supabase as any).from('beyond_12_hours')
    .select(`
      id, incident_date, start_time, end_time, review_status, created_at,
      filed_via, regular_end_at, time_out_at,
      detachment:detachments!detachment_id(name),
      guard:employees!guard_id(id, full_name, detachment:detachments!detachment_id(id, name))
    `)
    .eq('report_type', 'beyond_12_hours')
    .eq('incident_date', today)
    .order('created_at', { ascending: false })
    .limit(2000)

  if (result.error) throw new Error(`Beyond-12-hour breaches — fetch failed: ${result.error.message}`)

  type Row = {
    id: string
    incident_date: string
    start_time: string | null
    end_time: string | null
    review_status: string
    created_at: string
    filed_via: 'guard' | 'supervisor' | null
    regular_end_at: string | null
    time_out_at: string | null
    detachment: { name: string } | null
    guard: {
      id: string
      full_name: string | null
      detachment: { id: string; name: string } | null
    } | null
  }
  const rows = (result.data ?? []) as Row[]

  if (rows.length === 2000) {
    console.warn('[dashboard/beyond-12-hour-breaches] hit 2000-row cap; top-3 ordering may miss the most-recent row')
  }

  const total = rows.length
  const severity: CardData['severity'] =
    total >= 5 ? 'danger' :
    total >= 2 ? 'warn'   : 'ok'

  const items = rows.slice(0, 3).map(r => {
    const guardName = r.guard?.full_name ?? '—'
    const detName = r.detachment?.name ?? r.guard?.detachment?.name ?? '—'
    const hours = r.filed_via === 'supervisor'
      ? durationLabel(r.regular_end_at, r.time_out_at) ?? '—'
      : fmtHoursMinutes(r.start_time, r.end_time)
    return {
      id: r.id,
      name: guardName,
      subText: detName,
      rightLabel: hours,
      rightSeverity: 'danger' as CardData['severity'],
      href: `/dashboard/reports/beyond-12-hours/${r.id}`,
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/reports/beyond-12-hours',
    emptyMessage: 'No beyond-12-hour breaches logged today.',
  }
}
