'use client'

import type { TopListEntry } from './lib/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

function List({ title, entries, onPick, pickLabel }: {
  title: string
  entries: TopListEntry[]
  onPick?: (id: string) => void
  pickLabel?: string
}) {
  const max = Math.max(1, ...entries.map((e) => e.count))
  return (
    <div>
      <h4 className="text-xs font-semibold text-gray-500 mb-2">{title}</h4>
      {entries.length === 0 ? (
        <p className="text-xs text-gray-400">No cases in this period.</p>
      ) : (
        <ol className="space-y-1.5">
          {entries.map((e, i) => (
            <li key={e.id} className="flex items-center gap-2 text-sm">
              <span className="w-4 text-xs text-gray-400 tabular-nums">{i + 1}</span>
              {onPick ? (
                <button className={cn(TAP_MD, 'flex-1 text-left text-indigo-700 hover:underline truncate')} title={pickLabel} onClick={() => onPick(e.id)}>{e.name}</button>
              ) : (
                <span className="flex-1 truncate text-gray-800">{e.name}</span>
              )}
              <span className="relative h-1.5 w-16 rounded bg-gray-100 overflow-hidden">
                <span className="absolute inset-y-0 left-0 rounded bg-indigo-400" style={{ width: `${(e.count / max) * 100}%` }} />
              </span>
              <span className="w-6 text-right tabular-nums text-gray-600">{e.count}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function TopLists({ detachments, supervisors, onPickDetachment, onPickSupervisor }: {
  detachments: TopListEntry[]
  supervisors: TopListEntry[]
  onPickDetachment: (id: string) => void
  onPickSupervisor: (id: string) => void
}) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
      <List title="Top detachments" entries={detachments} onPick={onPickDetachment} pickLabel="Filter caseload by this detachment" />
      <List title="Top supervisors filing" entries={supervisors} onPick={onPickSupervisor} pickLabel="Filter caseload by this filer" />
    </div>
  )
}
