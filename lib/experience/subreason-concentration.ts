// lib/experience/subreason-concentration.ts
// "Where does this sub-reason concentrate?" — the per-detachment / per-client
// lens on an active `?subreason=` drill (Experience D5 follow-on). Pay
// clustering at one client is a rate problem; distance clustering at one
// site is a posting problem — the split is the insight, so both rollups are
// returned. Head-counts, not years: the question is how many people, and the
// drill population is small by construction.
export type ConcentrationRow = {
  /** Detachment/client id, or a synthetic '__unassigned__' / '__no_client__'
   *  bucket (not a filterable unit — callers render those without a link). */
  id: string
  label: string
  count: number
}

export const UNASSIGNED_BUCKET = '__unassigned__'
export const NO_CLIENT_BUCKET = '__no_client__'

const TOP_N = 6

function topN(by: Map<string, { label: string; count: number }>): ConcentrationRow[] {
  return [...by.entries()]
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, TOP_N)
}

export function subReasonConcentration(
  rows: { detachmentId: string | null; detachment: string }[],
  detToClient: Map<string, { id: string; name: string }>,
): { byDetachment: ConcentrationRow[]; byClient: ConcentrationRow[] } {
  const byDet = new Map<string, { label: string; count: number }>()
  const byClient = new Map<string, { label: string; count: number }>()
  for (const r of rows) {
    const detId = r.detachmentId ?? UNASSIGNED_BUCKET
    const detCur = byDet.get(detId) ?? { label: r.detachmentId ? r.detachment : 'Unassigned', count: 0 }
    detCur.count += 1
    byDet.set(detId, detCur)

    const client = r.detachmentId ? detToClient.get(r.detachmentId) : undefined
    const clientId = client?.id ?? NO_CLIENT_BUCKET
    const clientCur = byClient.get(clientId) ?? { label: client?.name ?? 'No client', count: 0 }
    clientCur.count += 1
    byClient.set(clientId, clientCur)
  }
  return { byDetachment: topN(byDet), byClient: topN(byClient) }
}
