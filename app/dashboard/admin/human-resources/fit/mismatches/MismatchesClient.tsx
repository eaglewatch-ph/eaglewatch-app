'use client'
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import type { MismatchRow } from '@/lib/fit/data'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE = 25
const FAILURE_WORDS: Record<string, string> = { age: 'Age', height: 'Height', education: 'Education' }
// Navy when chosen. Three choices do not fit a phone on one line each: the words wrap, and the group stretches all three to one height.
const KIND_ITEM = 'h-auto min-w-0 flex-1 whitespace-normal py-1 data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary/90 data-[state=on]:hover:text-primary-foreground md:h-8 md:flex-none'

function chip(r: MismatchRow) {
  return r.kind === 'misfit'
    ? <StatusChip tone="danger">Doesn&apos;t meet requirements</StatusChip>
    : <StatusChip tone="warning" icon="attention">Over-qualified</StatusChip>
}

function detail(r: MismatchRow): string {
  if (r.kind === 'misfit') return r.failures.map((f) => FAILURE_WORDS[f.key] ?? f.key).join(', ')
  return `Education ${r.eduMargin} ${r.eduMargin === 1 ? 'level' : 'levels'} above what the site asks`
}

function record(r: MismatchRow): string {
  const { iasCaseCount: ias, violationCount: viol } = r.signals
  const parts = [
    ias > 0 ? `${ias} IAS ${ias === 1 ? 'case' : 'cases'}` : null,
    viol > 0 ? `${viol} biometric ${viol === 1 ? 'violation' : 'violations'}` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'No IAS cases or violations'
}

function columnsFor(canEdit: boolean): RTColumn<MismatchRow>[] {
  return [
    {
      id: 'guard', label: 'Guard', card: 'name',
      render: (r) => (
        <>
          <Link className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')} href={`/dashboard/admin/human-resources/employees/${r.guardId}`}>
            {r.guardName}
          </Link>
          <div className="text-xs capitalize text-muted-foreground">{r.guardCode ? `${r.guardCode} · ` : ''}{r.status.replace(/_/g, ' ')}</div>
        </>
      ),
      cardRender: (r) => (
        <Link className={cn(TAP_MD, 'inline-flex items-center break-words hover:underline')} href={`/dashboard/admin/human-resources/employees/${r.guardId}`}>
          {r.guardName}
        </Link>
      ),
    },
    { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: (r) => <span className="capitalize">{r.guardCode ? `${r.guardCode} · ` : ''}{r.status.replace(/_/g, ' ')}</span> },
    {
      id: 'site', label: 'Current site',
      render: (r) => (
        <>
          <span className="break-words font-medium">{r.detachmentName}</span>
          {r.clientName && <div className="text-xs text-muted-foreground">{r.clientName}</div>}
        </>
      ),
    },
    {
      id: 'issue', label: 'What doesn’t fit', card: 'chip', cardRender: chip,
      render: (r) => (
        <div className="space-y-1">
          {chip(r)}
          <div className="text-xs text-muted-foreground">{detail(r)}</div>
        </div>
      ),
    },
    { id: 'why', label: 'Why', card: 'fact', tableHidden: true, render: (r) => <>{detail(r)}. At {r.detachmentName}.</> },
    { id: 'record', label: 'Record', render: (r) => <span className="text-xs text-muted-foreground">{record(r)}</span> },
    ...(canEdit ? [{
      id: 'better', label: '', cardLabel: '', card: 'mainAction' as const, pinEnd: '12rem', align: 'right' as const,
      render: (r: MismatchRow) => (
        <Button asChild variant="outline" size="sm" className={cn(TAP_MD, 'gap-1')}>
          {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
          <Link href={`/dashboard/admin/human-resources/fit?employeeId=${r.guardId}`}>
            Find a better site <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </Button>
      ),
    }] : []),
  ]
}

export function MismatchesClient({ rows, canEdit }: { rows: MismatchRow[]; canEdit: boolean }) {
  const [kind, setKind] = useState<'all' | 'misfit' | 'overqualified'>('all')
  const [page, setPage] = useState(0)

  const counts = useMemo(
    () => ({
      all: rows.length,
      misfit: rows.filter((r) => r.kind === 'misfit').length,
      overqualified: rows.filter((r) => r.kind === 'overqualified').length,
    }),
    [rows],
  )
  const filtered = useMemo(() => (kind === 'all' ? rows : rows.filter((r) => r.kind === kind)), [rows, kind])
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
  const safePage = Math.min(page, pages - 1)
  const pageRows = filtered.slice(safePage * PAGE, safePage * PAGE + PAGE)

  if (rows.length === 0) {
    return (
      <EmptyState
        kind="nothing-yet"
        message="No guards to show. A guard can only be checked once their site has requirements: add them on a detachment's Client requirements tab, and anyone who doesn't fit will appear here."
      />
    )
  }

  return (
    <div className="space-y-3">
      <ToggleGroup
        type="single"
        value={kind}
        onValueChange={(v) => { if (v) { setKind(v as typeof kind); setPage(0) } }}
        variant="outline"
        size="sm"
        className="w-full items-stretch md:w-fit"
      >
        <ToggleGroupItem value="all" className={cn(TAP_MD, KIND_ITEM)}>All&nbsp;<span className="tabular-nums">{counts.all}</span></ToggleGroupItem>
        <ToggleGroupItem value="misfit" className={cn(TAP_MD, KIND_ITEM)}>Doesn&apos;t meet requirements <span className="tabular-nums">{counts.misfit}</span></ToggleGroupItem>
        <ToggleGroupItem value="overqualified" className={cn(TAP_MD, KIND_ITEM)}>Over-qualified <span className="tabular-nums">{counts.overqualified}</span></ToggleGroupItem>
      </ToggleGroup>

      <ResponsiveTable
        columns={columnsFor(canEdit)}
        rows={pageRows}
        rowKey={(r) => r.guardId}
        cardVariant="list"
        page={safePage}
        emptyState={<EmptyState kind="no-match" message="No guards in this group." onClearFilters={() => { setKind('all'); setPage(0) }} />}
      />

      {filtered.length > PAGE && (
        <div className="overflow-hidden rounded-md border">
          {/* Prev / Next targets are "p<N>" tokens handed back to onNavigate: the page lives in this list, not in the URL. */}
          <PaginationFooter
            page={safePage + 1} perPage={PAGE} total={filtered.length}
            prevHref={safePage > 0 ? `p${safePage}` : null} nextHref={safePage + 1 < pages ? `p${safePage + 2}` : null}
            perPageOptions={[PAGE]} onPerPageChange={() => {}}
            onNavigate={(href) => setPage(Number(href.slice(1)) - 1)}
          />
        </div>
      )}
    </div>
  )
}
