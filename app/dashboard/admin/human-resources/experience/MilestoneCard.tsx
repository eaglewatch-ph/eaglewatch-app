// app/dashboard/admin/human-resources/experience/MilestoneCard.tsx
import Link from 'next/link'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_LG } from '@/lib/ui/tap-target'
import { monthTick } from '@/lib/experience/trend-clip'
import type { MilestoneRow } from '@/lib/experience/types'
import { MilestoneTierList } from './MilestoneTierList'
import { MILESTONE_TIERS } from './tiers'

export function MilestoneCard({
  rows, monthLabel, exportHref, worklistHref, pendingCount, overdueCount = 0,
}: {
  rows: MilestoneRow[]; monthLabel: string; exportHref: string
  worklistHref: string; pendingCount: number
  /** Of `pendingCount`, how many already have an anniversary in the past —
   *  a cheap proxy scoped to this-calendar-month milestones only (the full
   *  worklist, incl. exited-guard reconstructions and earlier trailing
   *  months, can be more; see the Awards worklist's own "Overdue only"
   *  filter for the complete count). Omit or 0 to hide the chip. */
  overdueCount?: number
}) {
  const byTier = MILESTONE_TIERS.map(t => ({
    ...t,
    rows: rows.filter(r => r.milestoneYears === t.years)
      .sort((a, b) => (a.anniversaryDate < b.anniversaryDate ? -1 : 1)),
  })).filter(t => t.rows.length > 0)

  const summary = byTier.map(t => `${t.rows.length} at ${t.years}y`).join(' · ')

  return (
    <Panel
      title={`Service milestones — ${monthTick(monthLabel)}`}
      actions={<>
        {/* Wraps: with both counts it is wider than a phone's panel. */}
        <Button asChild variant="outline" className={cn(TAP_LG, 'h-auto max-w-full shrink flex-wrap whitespace-normal py-2')}>
          {/* tap-ok: <Button asChild> merges TAP_LG onto this link via Radix Slot */}
          <Link href={worklistHref}>
            Awards worklist
            {pendingCount > 0 && <StatusChip tone="warning">Pending {pendingCount}</StatusChip>}
            {overdueCount > 0 && (
              <span className="inline-flex" title={`${overdueCount} pending milestone${overdueCount === 1 ? '' : 's'} past their anniversary date`}>
                <StatusChip tone="danger">Overdue {overdueCount}</StatusChip>
              </span>
            )}
          </Link>
        </Button>
        {rows.length > 0 && (
          <Button asChild variant="outline" className={TAP_LG}>
            {/* tap-ok: <Button asChild> merges TAP_LG onto this <a> via Radix Slot */}
            <a href={exportHref} download><Download aria-hidden="true" />Export</a>
          </Button>
        )}
      </>}
    >
      <p className="mb-3 text-xs text-muted-foreground">
        Guards reaching 1 / 5 / 10-year anniversaries this month (continuous service).
        {summary && <span className="ml-1 font-medium">{summary}.</span>}
      </p>

      {byTier.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">No milestones this month.</p>
      ) : (
        <div className="space-y-4">
          {byTier.map(t => (
            <div key={t.years}>
              <div className="mb-1.5 flex items-center gap-2">
                <StatusChip tone="neutral">{t.label}</StatusChip>
                <span className="text-xs text-muted-foreground">{t.rows.length} guard{t.rows.length === 1 ? '' : 's'}</span>
              </div>
              <MilestoneTierList
                rows={t.rows.map(r => ({
                  id: r.id, name: r.name, code: r.code,
                  detachment: r.detachment, anniversaryDate: r.anniversaryDate,
                }))}
              />
            </div>
          ))}
        </div>
      )}
    </Panel>
  )
}
