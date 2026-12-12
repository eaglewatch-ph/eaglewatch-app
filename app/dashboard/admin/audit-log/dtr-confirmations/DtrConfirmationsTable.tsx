'use client'

// Client island for the DTR-confirmation audit table. Receives plain,
// pre-formatted rows from the server page; hosts the Cards/Table toggle +
// 1/2/3-column control and renders through ResponsiveTable.

import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'

export type DtrAuditRow = {
  id: string
  work_date: string
  action: 'confirmed' | 'unconfirmed'
  auditedAtLabel: string
  detachment_name: string | null
  actor_label: string
  guard_label: string
}

function ActionBadge({ action }: { action: 'confirmed' | 'unconfirmed' }) {
  return (
    <span className={`text-xs px-1.5 py-0.5 rounded ${action === 'confirmed' ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
      {action}
    </span>
  )
}

const COLUMNS: RTColumn<DtrAuditRow>[] = [
  { id: 'when', label: 'When', card: 'secondary',
    render: (r) => <span className="whitespace-nowrap text-xs text-gray-600 tabular-nums">{r.auditedAtLabel}</span>,
    cardRender: (r) => <span className="text-[11px] tabular-nums">{r.auditedAtLabel}</span> },
  { id: 'action', label: 'Action', card: 'primary', render: (r) => <ActionBadge action={r.action} /> },
  { id: 'work_date', label: 'Work date', card: 'field', cardLabel: 'Work date', render: (r) => <span className="font-mono text-xs">{r.work_date}</span> },
  { id: 'guard', label: 'Guard', card: 'field', cardLabel: 'Guard', render: (r) => <span className="text-xs">{r.guard_label}</span> },
  { id: 'detachment', label: 'Detachment', card: 'field', cardLabel: 'Detachment', render: (r) => <span className="text-xs text-gray-600">{r.detachment_name ?? '—'}</span> },
  { id: 'actor', label: 'Actor', card: 'footer', render: (r) => <span className="text-xs">Actor: {r.actor_label}</span> },
]

export default function DtrConfirmationsTable({ rows }: { rows: DtrAuditRow[] }) {
  const [view, setView] = useTableView('ewDtrConfirmations')
  const [cardCols, setCardCols] = useCardColumns('ewDtrConfirmationsCols')
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>
      <ResponsiveTable
        columns={COLUMNS}
        rows={rows}
        rowKey={(r) => r.id}
        view={view}
        cardColumns={cardCols}
        emptyState="No confirm/unconfirm events in this window."
      />
    </div>
  )
}
