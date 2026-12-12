// components/arrival-soundoff/ArrivalChip.tsx
//
// Compact chip for the masterlist / profile / deployed-table surfaces: a guard's open arrival obligation
// (pending or overdue) beside their primary "On Duty" status. Returns null when `overlay` is null/undefined
// (confirmed guards or no active obligation produce no chip). Renders the shared StatusChip.

import { formatArrivalChip } from '@/lib/deployment-soundoff/pill'
import { computeIsRedeployment, type ArrivalOverlay } from '@/lib/deployment-soundoff/overlay-display'
import { StatusChip } from '@/components/ui/status-chip'

export default function ArrivalChip({
  overlay,
  currentDetachmentId,
}: {
  overlay: ArrivalOverlay | null | undefined
  currentDetachmentId: string | null
}) {
  if (!overlay) return null

  const { label, tone } = formatArrivalChip({
    state: overlay.state,
    detachmentName: overlay.detachmentName,
    isRedeployment: computeIsRedeployment(overlay, currentDetachmentId),
  })

  return <StatusChip tone={tone} className="whitespace-nowrap">{label}</StatusChip>
}
