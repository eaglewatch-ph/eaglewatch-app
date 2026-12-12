// app/dashboard/admin/human-resources/experience/MilestoneCard.tsx
import Link from 'next/link'
import { Download } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_LG } from '@/lib/ui/tap-target'
import { monthTick } from '@/lib/experience/trend-clip'
import type { MilestoneRow } from '@/lib/experience/types'
import { MilestoneTierList } from './MilestoneTierList'
import { MILESTONE_TIERS } from './tiers'

// Dot marker color per tier — kept local to this list layout (the shared
// MILESTONE_TIERS only carries the badge, used by both this card and the
// Awards worklist filter/column).
const DOT_BY_YEARS: Record<number, string> = {
  30: 'bg-indigo-500', 25: 'bg-violet-500', 20: 'bg-rose-500', 15: 'bg-orange-500',
  10: 'bg-amber-500', 5: 'bg-emerald-500', 1: 'bg-sky-500',
}
// Fallback keeps a new tier visible (rather than an unstyled marker) if one is
// added to MILESTONE_TIERS without a dot here; tiers.test.ts catches the drift.
const TIERS = MILESTONE_TIERS.map(t => ({ ...t, dot: DOT_BY_YEARS[t.years] ?? 'bg-gray-400' }))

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
  const byTier = TIERS.map(t => ({
    ...t,
    rows: rows.filter(r => r.milestoneYears === t.years)
      .sort((a, b) => (a.anniversaryDate < b.anniversaryDate ? -1 : 1)),
  })).filter(t => t.rows.length > 0)

  const summary = byTier.map(t => `${t.rows.length} at ${t.years}y`).join(' · ')

  return (
    <div className="rounded-lg border bg-white p-4">
      {/* Stacked below `sm`. The action row is ~354px of `shrink-0` content
          (worklist + two count pills + Export), so beside a heading on a
          phone it squeezed the title into a ~180px column AND still ran off
          the right edge with Export invisible — one of the two blocks that
          forced the whole page to zoom out. */}
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-gray-800">Service milestones — {monthTick(monthLabel)}</h2>
          <p className="text-xs text-gray-500">
            Guards reaching 1 / 5 / 10-year anniversaries this month (continuous service).
            {summary && <span className="ml-1 font-medium text-gray-600">{summary}.</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          <Link href={worklistHref}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50',
              TAP_LG,
            )}>
            Awards worklist
            {pendingCount > 0 && (
              <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 text-xs font-semibold text-amber-800">
                {pendingCount}
              </span>
            )}
            {overdueCount > 0 && (
              <span
                title={`${overdueCount} pending milestone${overdueCount === 1 ? '' : 's'} past their anniversary date`}
                className="ml-1 rounded-full bg-red-100 px-1.5 text-xs font-semibold text-red-700">
                {overdueCount} overdue
              </span>
            )}
          </Link>
          {rows.length > 0 && (
            <a href={exportHref} download
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50',
                TAP_LG,
              )}>
              <Download className="size-3.5" aria-hidden /> Export
            </a>
          )}
        </div>
      </div>

      {byTier.length === 0 ? (
        <p className="py-4 text-sm text-gray-400">No milestones this month.</p>
      ) : (
        <div className="space-y-4">
          {byTier.map(t => (
            <div key={t.years}>
              <div className="mb-1.5 flex items-center gap-2">
                <span className={`inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold ${t.badge}`}>
                  {t.label}
                </span>
                <span className="text-xs text-gray-400">{t.rows.length} guard{t.rows.length === 1 ? '' : 's'}</span>
              </div>
              <MilestoneTierList
                dotClass={t.dot}
                rows={t.rows.map(r => ({
                  id: r.id, name: r.name, code: r.code,
                  detachment: r.detachment, anniversaryDate: r.anniversaryDate,
                }))}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
