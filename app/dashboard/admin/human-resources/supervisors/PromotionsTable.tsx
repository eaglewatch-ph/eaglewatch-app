'use client'

// Promotions and changes: a table from `md`, one ListCard per change below it.

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import type { SupervisorChange, SupervisorChangeKind } from '@/lib/employees/supervisor-changes'
import { flushPendingUrlDrafts } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import ReasonCell from './ReasonCell'
import { CHANGE_WORD, changeDetail, changeSite, changedBy } from './changes-list'

const TONE: Record<SupervisorChangeKind, StatusTone> = {
  promotion: 'success', position: 'success', demotion: 'warning', role: 'info', moved: 'info', added: 'neutral', removed: 'neutral',
}

const when = (c: SupervisorChange) => <PhtDate ymd={c.date} />

const changeChip = (c: SupervisorChange) => (
  <StatusChip tone={TONE[c.kind]} icon="attention" className="whitespace-nowrap">
    {CHANGE_WORD[c.kind]}
  </StatusChip>
)

function personLink(c: SupervisorChange) {
  return (
    <Link href={`/dashboard/admin/human-resources/employees/${c.employeeId}`} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}>
      {c.employeeName ?? '—'}
    </Link>
  )
}

const columnsFor = (canAddReason: boolean): RTColumn<SupervisorChange>[] => [
  // cardLabel '' (here and on Detachment): the card's fact line already says it.
  { id: 'date', label: 'Date', cardLabel: '', tdClassName: 'whitespace-nowrap', render: when },
  {
    id: 'person', label: 'Person', card: 'name', thClassName: 'min-w-44',
    render: (c) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {personLink(c)}
        {c.guardCode && <span className="font-mono text-xs text-muted-foreground tabular-nums" translate="no">{c.guardCode}</span>}
      </span>
    ),
    cardRender: personLink,
  },
  { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: (c) => c.guardCode && <span translate="no">{c.guardCode}</span> },
  {
    id: 'change', label: 'Change', card: 'chip',
    render: (c) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {changeChip(c)}
        <span className="text-muted-foreground">{changeDetail(c)}</span>
      </span>
    ),
    cardRender: changeChip,
  },
  { id: 'fact', label: 'What and when', card: 'fact', tableHidden: true, render: (c) => <>{changeDetail(c)} · {changeSite(c)} · {when(c)}</> },
  { id: 'detachment', label: 'Detachment', cardLabel: '', render: changeSite },
  { id: 'reason', label: 'Reason', render: (c) => <ReasonCell change={c} canAddReason={canAddReason} /> },
  { id: 'changedBy', label: 'Changed by', render: (c) => <span className="break-all text-xs text-muted-foreground md:break-normal">{changedBy(c)}</span> },
]

export default function PromotionsTable({ rows, hasFilters, page, canAddReason = false }: { rows: SupervisorChange[]; hasFilters: boolean; page: number; canAddReason?: boolean }) {
  const { writeParams } = useUrlParams()
  return (
    <ResponsiveTable
      columns={columnsFor(canAddReason)}
      rows={rows}
      rowKey={(c) => c.key}
      cardVariant="list"
      page={page}
      emptyState={hasFilters ? (
        <EmptyState
          kind="no-match"
          message="No changes match these filters."
          onClearFilters={() => {
            flushPendingUrlDrafts() // a search still inside the debounce would otherwise be written after the clear, undoing it
            writeParams((sp) => {
              for (const key of ['q', 'dir', 'from', 'to', 'page']) sp.delete(key)
            })
          }}
        />
      ) : (
        <EmptyState kind="nothing-yet" message="No promotions or changes yet." />
      )}
    />
  )
}
