// The signed status of one site's DMC for the period (supervisors portal). No document for the period = no chip.
import { StatusChip } from '@/components/ui/status-chip'
import type { DmcSiteStatus } from '@/lib/dmc/cell-types'

export default function DmcSiteChip({ status }: { status: DmcSiteStatus | undefined }) {
  if (!status) return null
  if (status.state === 'unavailable') return <StatusChip tone="neutral">DMC status unavailable</StatusChip>
  if (status.state === 'unsigned') return <StatusChip tone="warning">DMC not signed</StatusChip>
  return <StatusChip tone="success">DMC signed{status.method ? ` (${status.method})` : ''}</StatusChip>
}
