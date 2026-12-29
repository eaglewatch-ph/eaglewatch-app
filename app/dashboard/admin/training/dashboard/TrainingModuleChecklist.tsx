'use client'
// app/dashboard/admin/training/dashboard/TrainingModuleChecklist.tsx
//
// Per-guard module checklist: under the table row (the Modules button), or
// inside the phone card's Details.
//
// Answers the question the "3/6 modules" progress bar can't: WHICH three.
// Data comes off the row (`row.moduleProgress`, computed in the loader) — no
// extra fetch on expand, so opening ten rows costs nothing.

import { Check, Circle } from 'lucide-react'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'
import { PhtDate } from '@/components/datetime/PhtDate'

export default function TrainingModuleChecklist({ row }: { row: TrainingDashboardRow }) {
  if (row.moduleProgress.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No required modules are published for {row.curriculumName} yet.
      </p>
    )
  }

  const done = row.moduleProgress.filter((m) => m.complete).length

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Required modules — {row.curriculumName}
        </h3>
        <span className="text-xs tabular-nums text-muted-foreground">
          {done}/{row.moduleProgress.length} complete
        </span>
      </div>
      <ul className="divide-y rounded-md border bg-card">
        {row.moduleProgress.map((m) => (
          <li key={m.moduleId} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="flex min-w-0 items-center gap-2">
              {m.complete ? (
                <Check className="h-4 w-4 shrink-0 text-success-fg" aria-hidden="true" />
              ) : (
                <Circle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              )}
              <span className={m.complete ? 'min-w-0 break-words text-sm' : 'min-w-0 break-words text-sm font-medium'}>
                {m.title}
              </span>
              <span className="sr-only">{m.complete ? 'completed' : 'not yet completed'}</span>
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {m.complete
                ? (m.completedAt ? <PhtDate instant={m.completedAt} month="short" /> : 'Completed')
                : <span className="text-warning-fg">Pending</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
