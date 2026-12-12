'use client'

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { UnsignedDmcRow, UnsignedDmcStatus } from '@/lib/dmc/unsigned-dmc-fold'

const STATUS_LABEL: Record<UnsignedDmcStatus, string> = {
  period_open: 'Period not closed yet',
  not_saved: 'No DMC saved',
  awaiting_signature: 'Waiting for signed copy',
}

const rowKey = (r: UnsignedDmcRow) => `${r.detachmentId}:${r.periodCode}`

const COLUMNS: RTColumn<UnsignedDmcRow>[] = [
  { id: 'store', label: 'Store', card: 'name', render: (r) => <span className="break-words">{r.detachmentName}</span> },
  { id: 'client', label: 'Client', render: (r) => r.clientName },
  {
    id: 'period', label: 'Period', card: 'fact',
    render: (r) => <>{r.periodCode} · <PhtDate ymd={r.periodStart} /> to <PhtDate ymd={r.periodEnd} /></>,
  },
  {
    id: 'status', label: 'Status', card: 'chip',
    render: (r) => <StatusChip tone={r.status === 'awaiting_signature' ? 'info' : 'neutral'}>{STATUS_LABEL[r.status]}</StatusChip>,
  },
  {
    id: 'due', label: 'Due', card: 'chip',
    render: (r) => (r.dueDate
      ? <span className="inline-flex flex-wrap items-center gap-2"><PhtDate ymd={r.dueDate} />{r.overdue ? <StatusChip tone="danger">Overdue</StatusChip> : null}</span>
      : '—'),
  },
  { id: 'sa', label: 'Security Assistant', render: (r) => r.saName ?? 'No SA assigned' },
  {
    id: 'open', label: '', card: 'mainAction', cardLabel: '',
    render: (r) => (
      <Link className={cn(TAP_MD, 'inline-flex items-center text-link underline')} href={`/dashboard/admin/manhour/dmc/${r.detachmentId}/${encodeURIComponent(r.periodCode)}`}>
        Open
      </Link>
    ),
  },
]

export function UnsignedDmcTable({ rows }: { rows: UnsignedDmcRow[] }) {
  return <ResponsiveTable columns={COLUMNS} rows={rows} rowKey={rowKey} cardVariant="list" />
}
