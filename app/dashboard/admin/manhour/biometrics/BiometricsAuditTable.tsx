'use client'

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type BiometricBatchRow = {
  id: string
  detachmentName: string | null
  periodStart: string
  periodEnd: string
  rowCount: number
  eventCount: number
  violationCount: number
  unmappedCount: number
  status: string
  uploadedAt: string
}

const columns: RTColumn<BiometricBatchRow>[] = [
  {
    id: 'detachment',
    label: 'Detachment',
    card: 'primary',
    render: (b) => (
      <Link href={`/dashboard/admin/manhour/biometrics/${b.id}`} className={cn('text-blue-700 hover:underline inline-flex items-center', TAP_MD)}>
        {b.detachmentName ?? '—'}
      </Link>
    ),
  },
  { id: 'period', label: 'Period', render: (b) => `${b.periodStart} → ${b.periodEnd}` },
  { id: 'rows', label: 'Rows', align: 'right', render: (b) => b.rowCount },
  { id: 'events', label: 'Events', align: 'right', render: (b) => b.eventCount },
  { id: 'violations', label: 'Violations', align: 'right', render: (b) => b.violationCount },
  { id: 'unmapped', label: 'Unmapped', align: 'right', render: (b) => b.unmappedCount },
  {
    id: 'status',
    label: 'Status',
    card: 'secondary',
    render: (b) => <span className="px-2 py-0.5 rounded text-xs bg-stone-100">{b.status}</span>,
  },
  {
    id: 'uploaded',
    label: 'Uploaded',
    render: (b) => formatPhtDateTime(new Date(b.uploadedAt), 'numeric'),
  },
]

export default function BiometricsAuditTable({
  rows,
  emptyState = 'No batches yet. Click "Upload CSV" to start.',
}: {
  rows: BiometricBatchRow[]
  emptyState?: string
}) {
  const [view, setView] = useTableView('ewBiometricsAudit')
  const [cardCols, setCardCols] = useCardColumns('ewBiometricsAuditCols')
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end gap-2">
        {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        rowKey={(b) => b.id}
        view={view}
        cardColumns={cardCols}
        emptyState={emptyState}
      />
    </div>
  )
}
