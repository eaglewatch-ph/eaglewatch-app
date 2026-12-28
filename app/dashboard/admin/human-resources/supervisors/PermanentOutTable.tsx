'use client'

// The Permanent Out record: a table from `md`, one ListCard per person below it. The tab resolves everything a row shows.

import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { EmptyState } from '@/components/ui/empty-state'
import { flushPendingUrlDrafts } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type PermanentOutTableRow = {
  id: string
  name: string | null
  code: string | null
  status: string
  position: string | null
  lastDetachmentId: string | null
  lastDetachmentName: string | null
  otherPosts: { key: string; name: string | null; rate: string }[]
  /** Formatted on the server; null = none saved. */
  clientRate: string | null
  agencyRate: string | null
  /** YYYY-MM-DD */
  dateOut: string | null
  dateOutFromHistory: boolean
}

const dash = <span className="text-muted-foreground">—</span>

function personLink(r: PermanentOutTableRow) {
  return (
    <Link href={`/dashboard/admin/human-resources/employees/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}>
      {r.name ?? '—'}
    </Link>
  )
}

function lastDetachment(r: PermanentOutTableRow) {
  return (
    <>
      {!r.lastDetachmentName ? dash : r.lastDetachmentId ? (
        <Link href={`/dashboard/admin/clients/detachments/${r.lastDetachmentId}`} className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline')}>
          {r.lastDetachmentName}
        </Link>
      ) : r.lastDetachmentName}
      {r.otherPosts.length > 0 && (
        <details className="text-xs text-muted-foreground">
          <summary className={cn(TAP_MD, 'cursor-pointer content-center')}>+{r.otherPosts.length} more</summary>
          <ul className="space-y-1 pb-1 break-words">
            {r.otherPosts.map((p) => (
              <li key={p.key}>
                <span className="text-foreground">{p.name ?? '—'}</span>: {p.rate}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  )
}

function allowanceRate(r: PermanentOutTableRow) {
  if (!r.clientRate && !r.agencyRate) return dash
  return (
    <span className="inline-flex flex-col leading-tight tabular-nums">
      {r.clientRate && <span>{r.clientRate} <span className="text-xs text-muted-foreground">client</span></span>}
      {r.agencyRate && <span>{r.agencyRate} <span className="text-xs text-muted-foreground">agency</span></span>}
    </span>
  )
}

function dateOut(r: PermanentOutTableRow) {
  return (
    <span className="tabular-nums">
      {r.dateOut ? <PhtDate ymd={r.dateOut} /> : '—'}
      {r.dateOutFromHistory && <span className="block text-xs text-muted-foreground">from employment history</span>}
    </span>
  )
}

const columns: RTColumn<PermanentOutTableRow>[] = [
  {
    id: 'person', label: 'Person', card: 'name', thClassName: 'min-w-44',
    render: (r) => (
      <span className="inline-flex flex-wrap items-center gap-2">
        {personLink(r)}
        {r.code && <span className="font-mono text-xs text-muted-foreground tabular-nums" translate="no">{r.code}</span>}
      </span>
    ),
    cardRender: personLink,
  },
  { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: (r) => r.code && <span translate="no">{r.code}</span> },
  { id: 'status', label: 'Status', card: 'chip', tdClassName: 'whitespace-nowrap', render: (r) => <EmployeeStatusPill status={r.status} /> },
  {
    id: 'left', label: 'Left', card: 'fact', tableHidden: true,
    render: (r) => (
      <>
        {r.lastDetachmentName ?? '—'}
        {r.dateOut && <> · out <PhtDate ymd={r.dateOut} /></>}
      </>
    ),
  },
  { id: 'detachment', label: 'Last detachment', render: lastDetachment },
  { id: 'position', label: 'Position', render: (r) => r.position ?? dash },
  { id: 'rate', label: 'Last allowance rate', render: allowanceRate },
  { id: 'dateOut', label: 'Date out', render: dateOut },
]

export default function PermanentOutTable({ rows, hasFilters, page }: { rows: PermanentOutTableRow[]; hasFilters: boolean; page: number }) {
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
          message="No permanent-out supervisors match these filters."
          onClearFilters={() => {
            flushPendingUrlDrafts() // a search still inside the debounce would otherwise be written after the clear, undoing it
            writeParams((sp) => {
              for (const key of ['q', 'status', 'sort', 'page']) sp.delete(key)
            })
          }}
        />
      ) : (
        <EmptyState kind="nothing-yet" message="No permanent-out supervisors on record." />
      )}
    />
  )
}
