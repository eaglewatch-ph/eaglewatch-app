// lib/employee-profile/work-experience.ts
//
// Pure helpers for the Work Experience tab. Month math anchored to calendar
// year/month (no day-precision needed for a tenure summary).

export type WorkExperienceTenureRow = {
  start_date: string | null
  end_date: string | null
  is_security_related: boolean
}

function ym(iso: string): { y: number; m: number } {
  const [y, m] = iso.slice(0, 7).split('-').map(Number)
  return { y, m }
}

/** Whole-month gap between two ISO dates (end exclusive of partial month). */
function monthsBetween(startISO: string, endISO: string): number {
  const a = ym(startISO)
  const b = ym(endISO)
  const months = (b.y - a.y) * 12 + (b.m - a.m)
  return months > 0 ? months : 0
}

export function totalSecurityMonths(rows: WorkExperienceTenureRow[], nowISO: string): number {
  let total = 0
  for (const r of rows) {
    if (!r.is_security_related || !r.start_date) continue
    const end = r.end_date ?? nowISO
    total += monthsBetween(r.start_date, end)
  }
  return total
}

export function formatTenure(months: number): string {
  const y = Math.floor(months / 12)
  const m = months % 12
  if (y === 0) return `${m} mo`
  if (m === 0) return `${y} yr`
  return `${y} yr ${m} mo`
}
