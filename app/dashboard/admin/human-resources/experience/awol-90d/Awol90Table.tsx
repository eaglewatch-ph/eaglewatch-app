'use client'
// app/dashboard/admin/human-resources/experience/awol-90d/Awol90Table.tsx
// The guard-level drill table: every early AWOL behind the charts above, one
// row each. Mirrors ExperienceTables' columns/export conventions but pages in
// LOCAL state, not the URL: nothing server-side reads a page param (unlike the
// parent page's gained_page/lost_page), so a router.replace here would re-run
// the whole loadAwol90 round-trip per click just to re-send identical props —
// and a stale bookmarked ?page= beyond the shrunken row count would render a
// false "no AWOLs" empty state.
import { useState } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { AwolGuardRow } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'

const PER_PAGE = 25
const EXPORT_HREF = '/dashboard/admin/human-resources/experience/awol-90d/export?type=guards'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

const columns: RTColumn<AwolGuardRow>[] = [
  { id: 'name', label: 'Name', card: 'name', thClassName: 'min-w-44', render: r => <Link href={profileHref(r.id)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>{r.name}</Link> },
  { id: 'code', label: 'Code', card: 'code', tdClassName: 'whitespace-nowrap', render: r => r.code ?? '—', cardRender: r => r.code },
  { id: 'hireDate', label: 'Hired', render: r => <PhtDate ymd={r.hireDate} className="tabular-nums" /> },
  {
    id: 'exitDate', label: 'AWOL', card: 'fact',
    render: r => <PhtDate ymd={r.exitDate} className="tabular-nums" />,
    cardRender: r => <>AWOL on <PhtDate ymd={r.exitDate} /> · {r.daysToAwol} day{r.daysToAwol === 1 ? '' : 's'} on post</>,
  },
  // cardLabel '': the card's fact line already says it.
  { id: 'daysToAwol', label: 'Days on post', cardLabel: '', align: 'right', render: r => <span className="font-semibold tabular-nums">{r.daysToAwol}</span> },
  { id: 'detachment', label: 'Detachment', render: r => <span className="break-words">{r.detachment}</span> },
  { id: 'client', label: 'Client', render: r => r.client ?? '—' },
]

export function Awol90Table({ rows }: { rows: AwolGuardRow[] }) {
  const [rawPage, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const page = Math.min(Math.max(1, rawPage), pages)
  const slice = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Early AWOLs — every guard ({rows.length})</h2>
        <Button asChild variant="outline" className={TAP_MD}>
          {/* tap-ok: <Button asChild> merges TAP_MD onto this <a> via Radix Slot */}
          <a href={EXPORT_HREF} download><Download aria-hidden="true" />Export CSV</a>
        </Button>
      </div>
      <ResponsiveTable
        columns={columns}
        rows={slice}
        page={page}
        rowKey={r => r.id}
        cardVariant="list"
        emptyState={<EmptyState kind="nothing-yet" message={`No permanent AWOLs inside the first ${EARLY_EXIT_DAYS} days in the last 12 months.`} />}
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
        <span>{rows.length} total</span>
        <span className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)} className={TAP_MD}>Prev</Button>
          <span>Page {page} / {pages}</span>
          <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)} className={TAP_MD}>Next</Button>
        </span>
      </div>
    </section>
  )
}
