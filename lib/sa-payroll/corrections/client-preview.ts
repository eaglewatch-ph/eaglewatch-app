// lib/sa-payroll/corrections/client-preview.ts  (server-safe pure mapper: no I/O, imports types only)
//
// The ONE mapping from the server's CorrectionPreview (which carries the target snapshot, the windows and the timestamps) to the
// ClientPreview a card or dialog shows. previewSoundoffCorrection, previewWaitingCorrection and the Corrections page's
// loadRequestPreviews all call it, so what a reviewer sees on a card is built exactly like what the Retry dialog shows.
// ClientPreview deliberately has no snapshot: compare snapshots on the server-side CorrectionPreview BEFORE mapping.
import type { CellEffect, CorrectionPreview } from './preview'
import type { CorrectionKind } from './types'

export type ClientPreview = {
  /** Echoed back to applySoundoffCorrection / applyWaitingCorrection / approveCorrectionRequest, which refuse if the fresh preview differs. */
  fingerprint: string
  saId: string
  saName: string
  kind: CorrectionKind
  target: { id: string; submittedAt: string; type: 'start' | 'end' | 'day_off'; shift: 'DS' | 'NS' | null }
  /** The proposed instant (ISO), null for kinds that take no time. */
  proposedAt: string | null
  cells: CellEffect[]
}

export function toClientPreview(
  p: Extract<CorrectionPreview, { ok: true }>,
  a: { saId: string; saName: string; kind: CorrectionKind; proposedAt: string | null },
): ClientPreview {
  return {
    fingerprint: p.fingerprint, saId: a.saId, saName: a.saName, kind: a.kind, proposedAt: a.proposedAt, cells: p.cells,
    target: { id: p.target.id, submittedAt: p.target.submitted_at, type: p.target.type, shift: p.target.shift },
  }
}
