// app/dashboard/admin/deployment/awol-notices/batch/PastBatchesStrip.tsx
// Read-only "past batches" strip — delivery outcomes + returned-rate stat for
// the last 8 non-cancelled Weekly Batches. Purely presentational: it only ever
// receives plain data from the page loader. A Client Component because the
// column render functions and rowKey it hands ResponsiveTable (a Client
// Component) cannot cross the server/client boundary as props.
'use client'

import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { BatchStatusChip } from './BatchStatusChip'

export type PastBatchRow = {
  id: string
  weekOf: string
  status: string
  postageCount: number
  delivered: number
  returned: number
  awaiting: number
}

type Props = {
  batches: PastBatchRow[]
  overall: { mailed: number; returned: number; ratePct: number }
}

function formatWeekOf(weekOf: string): string {
  return new Date(weekOf + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

const COLUMNS: RTColumn<PastBatchRow>[] = [
  { id: 'week', label: 'Week', card: 'primary', render: (b) => formatWeekOf(b.weekOf) },
  { id: 'status', label: 'Status', card: 'secondary', render: (b) => <BatchStatusChip status={b.status} /> },
  { id: 'letters', label: 'Letters', align: 'right', render: (b) => b.postageCount },
  { id: 'delivered', label: 'Delivered', align: 'right', render: (b) => b.delivered },
  { id: 'returned', label: 'Returned', align: 'right', render: (b) => b.returned },
  { id: 'awaiting', label: 'Awaiting', align: 'right', render: (b) => b.awaiting },
  {
    id: 'pack', label: 'Print pack', align: 'right',
    render: (b) => (b.status === 'approved' || b.status === 'printed' ? (
      <a
        href={`/api/awol/print-pack/${b.id}`}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link underline-offset-2 hover:underline')}
      >
        Print pack
      </a>
    ) : null),
  },
]

export function PastBatchesStrip({ batches, overall }: Props) {
  if (batches.length === 0) return null

  return (
    <Panel title="Past batches" titleAs="h3">
      <ResponsiveTable columns={COLUMNS} rows={batches} rowKey={(b) => b.id} />
      <p className="mt-3 text-sm font-medium">
        Returned rate, last {batches.length} batch{batches.length !== 1 ? 'es' : ''}: {overall.ratePct}% ({overall.returned}/{overall.mailed})
      </p>
      <p className="mt-1 text-xs text-muted-foreground">Counts reflect each letter&apos;s latest known outcome.</p>
    </Panel>
  )
}
