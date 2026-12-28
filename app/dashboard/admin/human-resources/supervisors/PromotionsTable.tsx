'use client'

// The promotions, demotions and role changes: a table from `md`, one ListCard per change below it.

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import type { ReclassificationRow } from '@/lib/employees/reclassification-history'
import { RECLASSIFY_TYPE_LABEL, reclassifyDirectionShortLabel, type ReclassifiableType } from '@/lib/employees/reclassify-pure'
import { flushPendingUrlDrafts } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const TONE: Record<ReclassificationRow['direction'], StatusTone> = { promote: 'success', demote: 'warning', lateral: 'info' }

const typeLabel = (type: string) => RECLASSIFY_TYPE_LABEL[type as ReclassifiableType] ?? type
const fromTo = (r: ReclassificationRow) => `${typeLabel(r.from_type)} → ${typeLabel(r.to_type)}`
const when = (r: ReclassificationRow) => <PhtDateTime value={r.changed_at} preset="medium" />

const changeChip = (r: ReclassificationRow) => (
  <StatusChip tone={TONE[r.direction]} icon="attention" className="whitespace-nowrap">
    {reclassifyDirectionShortLabel(r.direction)}
  </StatusChip>
)

function personLink(r: ReclassificationRow) {
  return (
    <Link href={`/dashboard/admin/human-resources/employees/${r.employee_id}`} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}>
      {r.full_name ?? '—'}
    </Link>
  )
}

const columns: RTColumn<ReclassificationRow>[] = [
  // cardLabel '': the card's fact line already says the date.
  { id: 'date', label: 'Date', cardLabel: '', tdClassName: 'whitespace-nowrap', render: when },
  {
    id: 'person', label: 'Person', card: 'name', thClassName: 'min-w-44',
    render: (r) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {personLink(r)}
        {r.guard_code && <span className="font-mono text-xs text-muted-foreground tabular-nums" translate="no">{r.guard_code}</span>}
      </span>
    ),
    cardRender: personLink,
  },
  { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: (r) => r.guard_code && <span translate="no">{r.guard_code}</span> },
  {
    id: 'change', label: 'Change', card: 'chip',
    render: (r) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {changeChip(r)}
        <span className="text-muted-foreground">{fromTo(r)}</span>
      </span>
    ),
    cardRender: changeChip,
  },
  { id: 'fact', label: 'From and to', card: 'fact', tableHidden: true, render: (r) => <>{fromTo(r)} · {when(r)}</> },
  { id: 'detachment', label: 'Detachment', render: (r) => r.detachment_name ?? '—' },
  { id: 'reason', label: 'Reason', render: (r) => <span className="break-words">{r.reason ?? '—'}</span> },
  { id: 'changedBy', label: 'Changed by', render: (r) => <span className="break-all text-xs text-muted-foreground md:break-normal">{r.changed_by_email ?? '—'}</span> },
]

export default function PromotionsTable({ rows, hasFilters, page }: { rows: ReclassificationRow[]; hasFilters: boolean; page: number }) {
  const { writeParams } = useUrlParams()
  return (
    <ResponsiveTable
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id}
      cardVariant="list"
      page={page}
      emptyState={hasFilters ? (
        <EmptyState
          kind="no-match"
          message="No promotions, demotions or role changes match these filters."
          onClearFilters={() => {
            flushPendingUrlDrafts() // a search still inside the debounce would otherwise be written after the clear, undoing it
            writeParams((sp) => {
              for (const key of ['q', 'dir', 'from', 'to', 'page']) sp.delete(key)
            })
          }}
        />
      ) : (
        <EmptyState kind="nothing-yet" message="No promotions, demotions or role changes yet." />
      )}
    />
  )
}
