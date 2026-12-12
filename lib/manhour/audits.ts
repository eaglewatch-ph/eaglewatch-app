// lib/manhour/audits.ts — pure helpers for the supervisor Audits tab + due-process. No DB.
export type AuditState = 'awaiting_supervisor' | 'responded' | 'dispositioned'
const DISPOSITIONED = new Set(['acknowledged', 'exempt', 'escalated', 'resolved', 'auto_resolved'])

export function deriveAuditState(v: { status: string; supervisor_response: string | null }): AuditState {
  if (DISPOSITIONED.has(v.status)) return 'dispositioned'
  return v.supervisor_response ? 'responded' : 'awaiting_supervisor'
}

export function slaDeadline(reconciledAtIso: string, slaHours: number): string {
  return new Date(new Date(reconciledAtIso).getTime() + slaHours * 3_600_000).toISOString()
}

export function isOverdueSLA(reconciledAtIso: string | null, slaHours: number, state: AuditState, now: Date): boolean {
  if (!reconciledAtIso || state !== 'awaiting_supervisor') return false
  return now.getTime() > new Date(slaDeadline(reconciledAtIso, slaHours)).getTime()
}

export type AuditViolation = { id: string; detachment_id: string; import_batch_id: string; status: string; supervisor_response: string | null }
export type AuditBatch = { id: string; detachment_id: string; period_start: string; period_end: string; dar_reconciled_at: string | null }
export type Audit = {
  batchId: string; detachmentId: string; periodStart: string; periodEnd: string; reconciledAt: string | null
  violations: AuditViolation[]; awaitingCount: number; respondedCount: number; isPresent: boolean
}

/** I3: one audit per (detachment, period) — keyed by the batch (a batch IS a det+period). */
export function groupIntoAudits(violations: AuditViolation[], batches: AuditBatch[]): Audit[] {
  const byBatch = new Map<string, AuditBatch>(batches.map((b) => [b.id, b]))
  const groups = new Map<string, AuditViolation[]>()
  for (const v of violations) {
    if (!groups.has(v.import_batch_id)) groups.set(v.import_batch_id, [])
    groups.get(v.import_batch_id)!.push(v)
  }
  const out: Audit[] = []
  for (const [batchId, vs] of groups) {
    const b = byBatch.get(batchId); if (!b) continue
    const states = vs.map((v) => deriveAuditState(v))
    const awaitingCount = states.filter((s) => s === 'awaiting_supervisor').length
    const respondedCount = states.filter((s) => s === 'responded').length
    out.push({
      batchId, detachmentId: b.detachment_id, periodStart: b.period_start, periodEnd: b.period_end,
      reconciledAt: b.dar_reconciled_at, violations: vs, awaitingCount, respondedCount,
      isPresent: awaitingCount + respondedCount > 0, // active (still needs/awaits input) vs past (all dispositioned)
    })
  }
  return out
}
