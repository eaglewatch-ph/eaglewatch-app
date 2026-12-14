'use client'

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type AccessibilityReportRow = {
  id: string
  submitted_at: string
  had_changes: boolean
  /** Field names already turned into words by the page. */
  changed: string
}

const COLUMNS: RTColumn<AccessibilityReportRow>[] = [
  {
    id: 'submitted',
    label: 'Submitted',
    card: 'name',
    tdClassName: 'whitespace-nowrap',
    render: (r) => <PhtDateTime value={r.submitted_at} preset="long" />,
  },
  {
    id: 'status',
    label: 'Status',
    card: 'chip',
    render: (r) => (r.had_changes ? <StatusChip tone="info">Confirmed changes</StatusChip> : <StatusChip tone="neutral">No changes</StatusChip>),
  },
  {
    id: 'changed',
    label: 'Changed fields',
    render: (r) => <span className="break-words text-xs text-muted-foreground">{r.changed || '—'}</span>,
  },
  {
    id: 'view',
    label: 'View',
    card: 'mainAction',
    render: (r) => (
      <Link
        href={`/dashboard/admin/deployment/accessibility/${r.id}`}
        className={cn(TAP_MD, 'inline-flex items-center text-xs text-link hover:underline')}
      >
        View →
      </Link>
    ),
  },
]

/** The guard's Accessibility report history: list cards on phones, a table from md. Rows are plain data (this is the client side of the page). */
export default function AccessibilityHistoryTable({ rows }: { rows: AccessibilityReportRow[] }) {
  // ResponsiveTable's thead is uppercase; headers here are sentence case (owner 2026-11-29), so every column opts out through thClassName.
  const sentenceCase = COLUMNS.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))
  return <ResponsiveTable columns={sentenceCase} rows={rows} rowKey={(r) => r.id} cardVariant="list" />
}
