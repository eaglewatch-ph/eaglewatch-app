// 12-month history for the math drawer. Reconstructs (client, agency,
// total) at each month boundary by walking the
// detachment_supervisor_allowance_audit log.

import { phtDayBoundsUtc } from '@/lib/datetime/pht'

export interface AuditRow {
  changed_at: string
  op: 'INSERT' | 'UPDATE' | 'DELETE'
  new_row: { client_subsidized: string | null; agency_subsidized: string | null } | null
}

export interface HistoryPoint {
  month: string             // 'YYYY-MM'
  client: number | null     // null = no row existed at that boundary
  agency: number | null
  total: number | null
}

/** PHT month-end ISO dates for the last N months, oldest first. The
 *  final entry is the asOf date itself (the partial current month). */
export function monthBoundaries(asOf: Date, months: number): string[] {
  const out: string[] = []
  const year = asOf.getUTCFullYear()
  const month = asOf.getUTCMonth()  // 0-11
  for (let i = months - 1; i >= 1; i--) {
    // Last day of (year, month - i)
    const d = new Date(Date.UTC(year, month - i + 1, 0))
    out.push(toISO(d))
  }
  out.push(toISO(asOf))
  return out
}

function toISO(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Find the state of the allowance row at the end of the given date.
 *  Returns null if the row didn't exist (no prior INSERT) or was
 *  most recently DELETEd. */
export function reconstructAllowanceAtTimestamp(
  audit: AuditRow[],
  isoDate: string,
): { client_subsidized: string | null; agency_subsidized: string | null } | null {
  // End-of-day boundary (PHT) so any event on isoDate counts.
  const cutoff = phtDayBoundsUtc(isoDate).lteUtc
  let latest: AuditRow | null = null
  for (const a of audit) {
    if (a.changed_at <= cutoff) {
      if (!latest || a.changed_at > latest.changed_at) latest = a
    }
  }
  if (!latest) return null
  if (latest.op === 'DELETE') return null
  if (!latest.new_row) return null
  return {
    client_subsidized: latest.new_row.client_subsidized,
    agency_subsidized: latest.new_row.agency_subsidized,
  }
}

function parseAmount(s: string | null | undefined): number {
  if (!s) return 0
  const cleaned = s.replace(/[^\d.-]/g, '')
  if (!cleaned || cleaned === '-') return 0
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : 0
}

export function buildMonthlyHistory(
  audit: AuditRow[],
  asOf: Date,
  months = 12,
): HistoryPoint[] {
  const boundaries = monthBoundaries(asOf, months)
  return boundaries.map((iso) => {
    const monthKey = iso.slice(0, 7)
    const state = reconstructAllowanceAtTimestamp(audit, iso)
    if (!state) return { month: monthKey, client: null, agency: null, total: null }
    const client = parseAmount(state.client_subsidized)
    const agency = parseAmount(state.agency_subsidized)
    return { month: monthKey, client, agency, total: client + agency }
  })
}
