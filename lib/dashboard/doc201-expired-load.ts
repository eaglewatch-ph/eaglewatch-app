// Shared reader for the doc201-expired-load anomaly rule: thin wrapper over
// the ranked `doc201_expired_by_detachment` RPC (see migration
// 20260724120000_doc201_expired_by_detachment_rpc.sql). The RPC already does
// the heavy lifting (terminal-status guards excluded in SQL, ordered
// expired_docs desc) — this just reshapes rows to camelCase and applies the
// "heavy load" threshold so the rule only surfaces detachments worth chasing.
//
// Threshold recalibrated 25 -> 75 on 2026-08-06, after the APE + Chest PA
// import (PR1) roughly doubled the expired population and made the rule
// chatty. Measured that day across 242 detachments: >=25 flagged 54, >=75
// flags 20, p90 ~= 64. SEVERE_SHARE_DANGER (the year-plus escalation) is
// unchanged, and the league table still ranks every detachment.
export const DOC201_EXPIRED_LOAD_THRESHOLD = 75

export type Doc201ExpiredLoadRow = {
  detachmentId: string | null
  detachmentName: string
  expiredDocs: number
  guardsAffected: number
  worstDaysOverdue: number
  /** Of `expiredDocs`, how many lapsed a YEAR or more ago. Drives the rule's
   *  danger escalation — a pile that is mostly year-plus is an abandoned
   *  backlog, not a busy one. */
  severeDocs: number
}

export async function getDetachmentsWithHeavyExpiredDocs(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  today: string,
  threshold = DOC201_EXPIRED_LOAD_THRESHOLD,
): Promise<Doc201ExpiredLoadRow[]> {
  const { data, error } = await supabase.rpc('doc201_expired_by_detachment', { p_today: today })
  if (error) throw new Error(`doc201_expired_by_detachment failed: ${error.message}`)

  return (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((data ?? []) as any[])
      .map((r) => ({
        detachmentId: (r.detachment_id ?? null) as string | null,
        detachmentName: r.detachment_name as string,
        expiredDocs: Number(r.expired_docs),
        guardsAffected: Number(r.guards_affected),
        worstDaysOverdue: Number(r.worst_days_overdue),
        severeDocs: Number(r.severe_docs ?? 0),
      }))
      .filter((r: Doc201ExpiredLoadRow) => r.expiredDocs >= threshold)
  )
}
