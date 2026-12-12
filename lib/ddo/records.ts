// Pure builder for the supervisor read-only DDO record list. Mirrors the
// per-detachment history page's "current = newest non-voided per period" rule
// (app/dashboard/admin/clients/detachments/[id]/ddo/page.tsx), generalized across
// detachments, and adds an explicit "superseded" state (non-voided, not the
// current record for its (detachment, period)).

export type DdoRecordStatus = 'current' | 'superseded' | 'voided'

export type DdoRecordInput = {
  id: string
  detachment_id: string
  ddo_no: string
  period_start: string
  period_end: string
  period_label: string
  issued_date: string
  voided_at: string | null
  void_reason: string | null
  generated_by: string | null
  generated_at: string
}

export type DdoRecordRow = {
  id: string
  detachmentId: string
  detachmentName: string
  ddoNo: string
  periodLabel: string
  issuedDate: string          // YYYY-MM-DD — render with a noon anchor
  status: DdoRecordStatus
  voidReason: string | null
  generatedBy: string | null  // resolved display name, or null
  generatedAt: string         // raw ISO timestamp — format client-side in PHT
}

export function buildDdoRecordRows(
  records: DdoRecordInput[],
  nameByDet: Record<string, string>,
  nameByActor: Record<string, string>,
): DdoRecordRow[] {
  // Newest first so the first non-voided record per (detachment, period) is current.
  const sorted = [...records].sort((a, b) =>
    a.generated_at < b.generated_at ? 1 : a.generated_at > b.generated_at ? -1 : 0,
  )
  const currentIds = new Set<string>()
  const seen = new Set<string>()
  for (const r of sorted) {
    if (r.voided_at) continue
    const key = `${r.detachment_id}__${r.period_start}__${r.period_end}`
    if (seen.has(key)) continue
    seen.add(key)
    currentIds.add(r.id)
  }
  return sorted.map((r) => ({
    id: r.id,
    detachmentId: r.detachment_id,
    detachmentName: nameByDet[r.detachment_id] ?? '—',
    ddoNo: r.ddo_no,
    periodLabel: r.period_label,
    issuedDate: r.issued_date,
    status: r.voided_at ? 'voided' : currentIds.has(r.id) ? 'current' : 'superseded',
    voidReason: r.void_reason,
    generatedBy: r.generated_by ? (nameByActor[r.generated_by] ?? null) : null,
    generatedAt: r.generated_at,
  }))
}
