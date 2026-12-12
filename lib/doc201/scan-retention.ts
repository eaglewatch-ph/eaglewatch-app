// lib/doc201/scan-retention.ts
// Retention policy for old 201 scans (owner extra f). NOTHING is deleted automatically: a history row superseded more than
// DOC201_SCAN_RETENTION_YEARS ago (PHT calendar day), not purged and never a live path becomes "past retention"; the daily sweep only COUNTS them
// and an admin with 201 edit rights removes a selection by hand (removePastRetentionScans, reason 'retention'). The SQL half is
// doc201_scan_retention_candidates (20261109150000, section 7).

/** The single source of the retention period. The owner may change it: one number, no migration. */
export const DOC201_SCAN_RETENTION_YEARS = 5

/** Most scans one "Remove selected" click removes (a bounded batch; the action refuses more). */
export const RETENTION_BATCH_MAX = 25

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

/** How many scans are past retention today (a count only; constant log text, h14). Throws on a read error. */
export async function countPastRetentionScans(sb: AdminClient, today: string): Promise<number> {
  const { data, error } = await sb.rpc('doc201_scan_retention_candidates', { p_today: today, p_years: DOC201_SCAN_RETENTION_YEARS, p_limit: 1, p_offset: 0 })
  if (error) throw new Error('doc201_scan_retention_candidates failed')
  const rows = Array.isArray(data) ? data : []
  return rows.length === 0 ? 0 : Number(rows[0].total_count) || 0
}
