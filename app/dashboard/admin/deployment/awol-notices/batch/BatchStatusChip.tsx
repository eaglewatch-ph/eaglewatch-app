import { StatusChip, type StatusTone } from '@/components/ui/status-chip'

const BATCH_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  draft: { label: 'Draft', tone: 'neutral' },
  approved: { label: 'Approved', tone: 'success' },
  printed: { label: 'Printed', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'danger' },
}

/** A batch's status in normal case ("Draft", "Approved", "Printed"). An unknown status shows as it is, neutral. */
export function BatchStatusChip({ status }: { status: string }) {
  const s = BATCH_STATUS[status]
  return <StatusChip tone={s?.tone ?? 'neutral'}>{s?.label ?? status}</StatusChip>
}
