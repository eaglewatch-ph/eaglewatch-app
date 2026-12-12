// lib/showcase/timelapse.ts
//
// Pure helpers for the showcase growth time-lapse (spec §7 D2). Timeline is
// driven by detachments.start_date / end_date (owner-decided 2026-06-12);
// fallback for unbackfilled rows: earliest IDOF start_date → created_at
// (start only). Terminated sites with no recorded end_date are EXCLUDED —
// we cannot honestly place their closure, and showing them as still-active
// would lie. No IO, no React — unit-tested.

export type TimelineSourceRow = {
  id: string
  status: string
  start_date: string | null // YYYY-MM-DD
  end_date: string | null   // YYYY-MM-DD
  created_at: string        // ISO timestamp
}

export type TimelineSite = {
  id: string
  start: string      // YYYY-MM-DD
  end: string | null // YYYY-MM-DD
  /** true when start came from the IDOF/created_at fallback, not a real record */
  inferred: boolean
}

/** Earliest idof_entries.start_date per detachment (rows arrive unordered). */
export function earliestIdofStarts(
  rows: Array<{ detachment_id: string | null; start_date: string | null }>,
): Map<string, string> {
  const m = new Map<string, string>()
  for (const r of rows) {
    if (!r.detachment_id || !r.start_date) continue
    const prev = m.get(r.detachment_id)
    if (!prev || r.start_date < prev) m.set(r.detachment_id, r.start_date)
  }
  return m
}

export function buildTimelineSites(
  rows: TimelineSourceRow[],
  idofStarts: Map<string, string>,
): TimelineSite[] {
  const out: TimelineSite[] = []
  for (const r of rows) {
    if (r.status === 'terminated' && !r.end_date) continue
    const real = r.start_date
    const start = real ?? idofStarts.get(r.id) ?? r.created_at.slice(0, 10)
    out.push({ id: r.id, start, end: r.end_date, inferred: !real })
  }
  return out
}

/** Month steps ('YYYY-MM') from the earliest site start to `todayISO`, inclusive. */
export function monthSteps(sites: TimelineSite[], todayISO: string): string[] {
  if (sites.length === 0) return []
  let min = sites[0].start
  for (const s of sites) if (s.start < min) min = s.start
  let y = Number(min.slice(0, 4))
  let m = Number(min.slice(5, 7))
  const endKey = todayISO.slice(0, 7)
  const steps: string[] = []
  let key = `${y}-${String(m).padStart(2, '0')}`
  // 1200 months = 100 years: a sanity cap against garbage dates, not a limit.
  while (key <= endKey && steps.length < 1200) {
    steps.push(key)
    m += 1
    if (m > 12) { m = 1; y += 1 }
    key = `${y}-${String(m).padStart(2, '0')}`
  }
  return steps
}

/** Sites visible at a month step: started on/before it, not yet ended.
 *  A site disappears IN its end month (string compare on the month key). */
export function visibleSiteIds(sites: TimelineSite[], monthKey: string): Set<string> {
  const ids = new Set<string>()
  for (const s of sites) {
    if (s.start.slice(0, 7) <= monthKey && (!s.end || s.end.slice(0, 7) > monthKey)) ids.add(s.id)
  }
  return ids
}

/** 'Mar 2024' label for a month key — date-only render anchored to noon UTC
 *  (same calendar day in any zone; no timeZone needed per CLAUDE.md). */
export function fmtMonth(monthKey: string): string {
  return new Date(monthKey + '-15T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', year: 'numeric',
  })
}
