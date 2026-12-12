// lib/allowance/roster-clusters.ts
// Cluster identity for the HR supervisors roster: detachments with the same Detachment Commander + area + city share one cluster
// (so one person is ONE row per cluster). Pure so it can be tested against the loader output (E2 recheck P2#2).
import { normalizeCity } from '@/lib/demand/city-rules'
import type { Position } from './types'

/** First Detachment Commander of each detachment, from the loader's (complete, id-ordered) supervisor rows. */
export function dcByDetachment(
  supervisorRows: ReadonlyMap<string, readonly { employee_id: string; position: Position }[]>,
): Map<string, string> {
  const out = new Map<string, string>()
  for (const [detachmentId, rows] of supervisorRows) {
    const dc = rows.find((r) => r.position === 'Detachment Commander')
    if (dc) out.set(detachmentId, dc.employee_id)
  }
  return out
}

/** Same key the page always used: `dc:<emp>|<area>|<normalized city>`, or `det:<id>` for a detachment without a DC. */
export function rosterClusterKey(det: { id: string; area: string | null; city: string | null }, dcEmployeeId: string | undefined): string {
  return dcEmployeeId ? `dc:${dcEmployeeId}|${det.area}|${normalizeCity(det.city)}` : `det:${det.id}`
}
