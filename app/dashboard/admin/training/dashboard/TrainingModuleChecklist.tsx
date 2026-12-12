'use client'
// app/dashboard/admin/training/dashboard/TrainingModuleChecklist.tsx
//
// Per-guard module checklist shown in the shell's inline row expansion
// (`config.expandedContent`, URL-persisted via `?row=<id>`).
//
// Answers the question the "3/6 modules" progress bar can't: WHICH three.
// Data comes off the row (`row.moduleProgress`, computed in the loader) — no
// extra fetch on expand, so opening ten rows costs nothing.

import { Check, Circle } from 'lucide-react'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'

/** Date-only render of a completion TIMESTAMP — must pin the zone or SSR
 *  formats UTC and the browser formats PHT (hydration #418). See CLAUDE.md. */
function fmtCompleted(ts: string | null): string {
  if (!ts) return ''
  return new Date(ts).toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}

export default function TrainingModuleChecklist({ row }: { row: TrainingDashboardRow }) {
  if (row.moduleProgress.length === 0) {
    return (
      <p className="text-sm text-gray-500">
        No required modules are published for {row.curriculumName} yet.
      </p>
    )
  }

  const done = row.moduleProgress.filter((m) => m.complete).length

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
          Required modules — {row.curriculumName}
        </h3>
        <span className="text-xs tabular-nums text-gray-500">
          {done}/{row.moduleProgress.length} complete
        </span>
      </div>
      <ul className="divide-y divide-gray-100 rounded-md border border-gray-200 bg-white">
        {row.moduleProgress.map((m) => (
          <li key={m.moduleId} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="flex min-w-0 items-center gap-2">
              {m.complete ? (
                <Check className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
              ) : (
                <Circle className="h-4 w-4 shrink-0 text-gray-300" aria-hidden="true" />
              )}
              <span className={m.complete ? 'truncate text-sm text-gray-700' : 'truncate text-sm font-medium text-gray-900'}>
                {m.title}
              </span>
              <span className="sr-only">{m.complete ? 'completed' : 'not yet completed'}</span>
            </span>
            <span className="shrink-0 text-xs tabular-nums text-gray-500">
              {m.complete
                ? (fmtCompleted(m.completedAt) || 'Completed')
                : <span className="text-amber-700">Pending</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
