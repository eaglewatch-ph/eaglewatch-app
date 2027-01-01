'use client'
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { ShieldCheck, ChevronLeft, ChevronRight, ArrowUpRight, UserRoundCheck } from 'lucide-react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { MismatchRow } from '@/lib/fit/data'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE = 25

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
      <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed bg-muted/30 px-6 py-12 text-center">
        <UserRoundCheck className="size-7 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">No mismatched deployments</p>
        <p className="max-w-md text-sm text-muted-foreground">
          Guards can only be judged once their site has screening criteria set — add requirements on a detachment&apos;s
          Requirements tab, and any deployed guard who doesn&apos;t fit will appear here.
        </p>
      </div>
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
        className="w-fit"
      >
        <ToggleGroupItem value="all" aria-label="All flagged" className={TAP_MD}>All&nbsp;<span className="tabular-nums text-muted-foreground">{counts.all}</span></ToggleGroupItem>
        <ToggleGroupItem value="misfit" aria-label="Misfits" className={TAP_MD}>Misfits&nbsp;<span className="tabular-nums text-muted-foreground">{counts.misfit}</span></ToggleGroupItem>
        <ToggleGroupItem value="overqualified" aria-label="Over-qualified" className={TAP_MD}>Over-qualified&nbsp;<span className="tabular-nums text-muted-foreground">{counts.overqualified}</span></ToggleGroupItem>
      </ToggleGroup>

      <div className="overflow-hidden rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50 hover:bg-muted/50">
              <TableHead>Guard</TableHead>
              <TableHead>Current site</TableHead>
              <TableHead>Issue</TableHead>
              <TableHead className="text-right">Record</TableHead>
              {canEdit && <TableHead className="w-0" />}
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageRows.map((r) => (
              <TableRow key={r.guardId}>
                <TableCell>
                  <Link className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')} href={`/dashboard/admin/human-resources/employees/${r.guardId}`}>
                    {r.guardName}
                  </Link>
                  <div className="text-xs text-muted-foreground">
                    {r.guardCode ? `${r.guardCode} · ` : ''}{r.status.replace(/_/g, ' ')}
                  </div>
                </TableCell>
                <TableCell>
                  <span className="font-medium">{r.detachmentName}</span>
                  {r.clientName && <div className="text-xs text-muted-foreground">{r.clientName}</div>}
                </TableCell>
                <TableCell>
                  {r.kind === 'misfit' ? (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-xs text-muted-foreground">Fails</span>
                      {r.failures.map((f) => (
                        <Badge key={f.key} variant="outline" className="border-rose-200 bg-rose-50 capitalize text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
                          {f.key}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <Badge variant="outline" className="border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                      Over-qualified · +{r.eduMargin} edu {r.eduMargin === 1 ? 'level' : 'levels'}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground tabular-nums">
                    <span title="IAS cases" className={cn(r.signals.iasCaseCount > 0 && 'text-foreground')}>IAS {r.signals.iasCaseCount}</span>
                    <span aria-hidden>·</span>
                    <span title="Biometric violations" className={cn(r.signals.violationCount > 0 && 'text-foreground')}>Viol {r.signals.violationCount}</span>
                  </div>
                </TableCell>
                {canEdit && (
                  <TableCell className="text-right">
                    <Button asChild variant="ghost" size="sm" className={cn(TAP_MD, 'h-7 gap-1 text-xs')}>
                      {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
                      <Link href={`/dashboard/admin/human-resources/fit?employeeId=${r.guardId}`}>
                        Suggest better <ArrowUpRight className="size-3.5" aria-hidden />
                      </Link>
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground tabular-nums">
            Page {safePage + 1} of {pages} · {filtered.length} flagged
          </span>
          <div className="flex gap-2">
            <Button className={TAP_MD} variant="outline" size="sm" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>
              <ChevronLeft className="size-4" aria-hidden /> Prev
            </Button>
            <Button className={TAP_MD} variant="outline" size="sm" disabled={safePage + 1 >= pages} onClick={() => setPage(safePage + 1)}>
              Next <ChevronRight className="size-4" aria-hidden />
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
