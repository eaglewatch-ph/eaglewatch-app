// Pure helpers for computing activity duration across optional overnight
// spans. The "activity_date / time_in" pair is the start; the
// "end_date / time_out" pair is the end. Inputs are strings as returned
// by Postgres (date as 'YYYY-MM-DD', time as 'HH:MM' or 'HH:MM:SS').
//
// Kept dependency-free so the same helper can run on server (CSV export)
// and client (dashboard table) without dragging Date / timezone code in.

export interface DurationInput {
  activity_date: string
  end_date: string
  time_in: string
  time_out: string
}

function parseHm(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
}

function daysBetween(a: string, b: string): number {
  // a, b are 'YYYY-MM-DD'. Use UTC midnight to avoid DST drift; both dates
  // are treated as plain calendar dates (no timezone semantics needed).
  const ad = Date.UTC(
    Number(a.slice(0, 4)),
    Number(a.slice(5, 7)) - 1,
    Number(a.slice(8, 10)),
  )
  const bd = Date.UTC(
    Number(b.slice(0, 4)),
    Number(b.slice(5, 7)) - 1,
    Number(b.slice(8, 10)),
  )
  return Math.round((bd - ad) / 86_400_000)
}

export function computeDurationMins(r: DurationInput): number {
  const startMin = parseHm(r.time_in)
  const endMin   = parseHm(r.time_out)
  const dayDiff  = daysBetween(r.activity_date, r.end_date)
  return Math.max(0, dayDiff * 1440 + endMin - startMin)
}

export function isOvernight(r: Pick<DurationInput, 'activity_date' | 'end_date'>): boolean {
  return r.end_date > r.activity_date
}
