'use client'
// app/dashboard/admin/human-resources/experience/subreason-worklist/ExitsTable.tsx
// The exits HR can still record a sub-reason for. Pages in clamped LOCAL state
// like Awol90Table: nothing server-side reads a page param.
import { useState } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { exitReasonLabel } from '@/lib/experience/constants'
import type { SubReasonWorklistRow } from '@/lib/experience/subreason-worklist'

const PER_PAGE = 25
const EXPORT_HREF = '/dashboard/admin/human-resources/experience/subreason-worklist/export'
const MOVEMENT_PATH = '/dashboard/admin/deployment/guard-movement'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

/** Freshness chip: exit interviews decay fast — front-load the recent ones. */
function ageChip(r: SubReasonWorklistRow) {
  const days = r.daysSinceExit
  return (
    <StatusChip className="whitespace-nowrap" tone={days <= 14 ? 'info' : days <= 45 ? 'warning' : 'neutral'}>
      {days === 0 ? 'Today' : `${days.toLocaleString('en-US')} day${days === 1 ? '' : 's'} ago`}
    </StatusChip>
  )
}

/** movementId is non-null for every recordable row by construction (that's what the bucket means). */
function recordButton(r: SubReasonWorklistRow) {
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* Name alone collides (reapplied guards keep their full_name; common
          names too) — fold code + reason + date in so no two links share an
          accessible name (WCAG 2.4.4; AwardsWorklist precedent). */}
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link
        href={`${MOVEMENT_PATH}/${r.movementId}`}
        aria-label={`Record exit sub-reason for ${r.name}${r.code ? ` (${r.code})` : ''} — ${exitReasonLabel(r.reason)} on ${r.exitDate}`}
      >
        Record sub-reason
      </Link>
    </Button>
  )
}

const columns: RTColumn<SubReasonWorklistRow>[] = [
  { id: 'name', label: 'Guard', card: 'name', thClassName: 'min-w-44', render: r => <Link href={profileHref(r.employeeId)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>{r.name}</Link> },
  { id: 'code', label: 'Code', card: 'code', tdClassName: 'whitespace-nowrap', render: r => r.code ?? '—', cardRender: r => r.code },
  {
    id: 'exitDate', label: 'Exit date', card: 'fact',
    render: r => <PhtDate ymd={r.exitDate} className="tabular-nums" />,
    cardRender: r => <>{exitReasonLabel(r.reason)} on <PhtDate ymd={r.exitDate} /></>,
  },
  { id: 'age', label: 'Exited', card: 'chip', render: ageChip },
  // cardLabel '': the card's fact line already says the reason.
  { id: 'reason', label: 'Reason', cardLabel: '', render: r => exitReasonLabel(r.reason) },
  { id: 'detachment', label: 'Last detachment', render: r => <span className="break-words">{r.detachment}</span> },
  { id: 'record', label: 'Record', align: 'right', card: 'mainAction', pinEnd: '12rem', thClassName: 'px-2', tdClassName: 'px-2', render: recordButton },
]

export function ExitsTable({ rows }: { rows: SubReasonWorklistRow[] }) {
  const [rawPage, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const page = Math.min(Math.max(1, rawPage), pages)
  const slice = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Recordable now ({rows.length.toLocaleString('en-US')})</h2>
        <Button asChild variant="outline" className={TAP_MD}>
          {/* tap-ok: <Button asChild> merges TAP_MD onto this <a> via Radix Slot */}
          <a href={EXPORT_HREF} download><Download aria-hidden="true" />Export CSV</a>
        </Button>
      </div>
      <ResponsiveTable
        columns={columns}
        rows={slice}
        page={page}
        rowKey={r => r.episodeId}
        cardVariant="list"
        rowPadClass="py-3"
        tableMinWidth="900px"
        emptyState={<EmptyState kind="nothing-yet" message="Nothing to chase — every exit with a movement on file in the last 12 months already has a sub-reason." />}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
        <span>{rows.length.toLocaleString('en-US')} total</span>
        <span className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)} className={TAP_MD}>Prev</Button>
          <span>Page {page} / {pages}</span>
          <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)} className={TAP_MD}>Next</Button>
        </span>
      </div>
    </section>
  )
}
