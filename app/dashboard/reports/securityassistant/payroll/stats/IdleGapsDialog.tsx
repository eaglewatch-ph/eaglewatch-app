'use client'
// app/dashboard/reports/securityassistant/payroll/stats/IdleGapsDialog.tsx
// Idle drill-down: the exact uncovered gaps behind an SA's idle figure.

import { useEffect, useRef } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { PhtTime } from '@/components/datetime/PhtTime'
import { formatMins } from '@/lib/sa-payroll/format'
import type { IdleGapRow } from './types'
import { TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function IdleGapsDialog({ name, gaps, onClose }: {
  name: string
  gaps: IdleGapRow[]
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  // Component only mounts while open, so the trap is always active.
  useFocusTrap(true, dialogRef)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const byDate = new Map<string, IdleGapRow[]>()
  for (const g of gaps) {
    const list = byDate.get(g.workDate)
    if (list) list.push(g)
    else byDate.set(g.workDate, [g])
  }
  const total = gaps.reduce((s, g) => s + g.mins, 0)

  return (
    <div
      // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
      // viewport — nothing to grow, and not a control a thumb aims for.
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Idle gaps for ${name}`}
        className="w-full max-w-md max-h-[80dvh] overflow-y-auto rounded-xl bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 bg-white border-b border-gray-100 px-4 py-3 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">Idle gaps — {name}</h3>
            <p className="text-[11px] text-gray-500">{gaps.length} gaps · {formatMins(total)} total · insight only, never deducted</p>
          </div>
          <button type="button" onClick={onClose} className={cn('inline-flex items-center justify-center text-gray-400 hover:text-gray-700 text-lg leading-none px-1', TAP_ICON_ALWAYS)} aria-label="Close">×</button>
        </div>
        <div className="p-4 space-y-3">
          {gaps.length === 0 && <p className="text-sm text-gray-500">No idle gaps this period.</p>}
          {[...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, list]) => (
            <div key={date}>
              <div className="text-xs font-semibold text-gray-700 mb-1">{date}</div>
              <ul className="space-y-1">
                {list.map((g, i) => (
                  <li key={i} className="flex items-center justify-between rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5 text-xs">
                    <span className="tabular-nums text-gray-700">
                      <PhtTime value={g.startAt} /> → <PhtTime value={g.endAt} />
                    </span>
                    <span className="font-medium text-slate-700 tabular-nums">{formatMins(g.mins)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
