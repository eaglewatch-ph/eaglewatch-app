'use client'

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DeploymentStats, DeploymentStatItem } from '@/lib/movements/deployment-category'
import type { DrilldownSelection } from '@/lib/movements/deployment-drilldown'

function itemList(label: string, list: DeploymentStatItem[]) {
  if (!list.length) return null
  return <>{label}: {list.map((i) => `${i.label} ${i.total}`).join(' · ')}</>
}

// Compact one-line deployment summary shown on the DEPLOYED section header.
// Pure data in (DeploymentStats) — safe across the server→client boundary.
// With onSelect, each chip opens the drill-down panel for its bucket.
export default function DeploymentStatsPanel({
  stats, reportHref, onSelect,
}: { stats: DeploymentStats; reportHref: string; onSelect?: (sel: DrilldownSelection) => void }) {
  const { total, backToDuty, fresh, transferred, other } = stats

  const chip = (label: string, cls: string, sel: DrilldownSelection, extra?: React.ReactNode) =>
    onSelect ? (
      <button type="button" onClick={() => onSelect(sel)} aria-label={`Show guards: ${label}`}
        className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 hover:ring-1 hover:ring-emerald-300 focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400 ${cls} ${TAP_MD}`}>
        {label}{extra}
      </button>
    ) : (
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 ${cls}`}>{label}{extra}</span>
    )

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-600">
      {total > 0 && onSelect ? (
        <button type="button" onClick={() => onSelect({ kind: 'all' })}
          className={cn('cursor-pointer font-semibold text-gray-900 hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400', TAP_MD)}>
          Deployed: {total}
        </button>
      ) : (
        <span className="font-semibold text-gray-900">Deployed: {total}</span>
      )}
      {backToDuty.total > 0 && chip(
        `Back to Duty ${backToDuty.total}`, 'bg-emerald-50',
        { kind: 'category', category: 'back_to_duty' },
        (backToDuty.leave.total > 0 || backToDuty.disciplinary.total > 0) ? (
          <span className="text-gray-500">
            ({itemList('Leave', backToDuty.leave.items)}
            {backToDuty.leave.total > 0 && backToDuty.disciplinary.total > 0 ? ' — ' : ''}
            {itemList('Discipline', backToDuty.disciplinary.items)})
          </span>
        ) : null,
      )}
      {fresh.total > 0 && chip(`Fresh ${fresh.total}`, 'bg-emerald-50', { kind: 'category', category: 'fresh' })}
      {transferred.total > 0 && chip(`Transferred ${transferred.total}`, 'bg-emerald-50', { kind: 'category', category: 'transferred' })}
      {other.total > 0 && chip(`Other ${other.total}`, 'bg-gray-100', { kind: 'category', category: 'other' })}
      <Link href={reportHref} className={cn('inline-flex items-center md:inline text-blue-600 hover:underline', TAP_MD)}>Report →</Link>
    </div>
  )
}
