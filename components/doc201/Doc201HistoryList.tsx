// components/doc201/Doc201HistoryList.tsx
//
// The collapsible "201 history" list of the profile panel, with a source filter (All · By hand · Import · Renewal).
// A client child so the panel stays server-renderable. The filter is local state over the loaded events (no URL param,
// no storage); counts are over what was loaded, which is why a full page of events says "Latest N entries".
'use client'

import { useState } from 'react'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import {
  DOC201_PROFILE_EVENT_CAP,
  DOC201_RENEWAL_SOURCES,
  DOC201_RENEWAL_SOURCE_CHIP_LABELS,
  type Doc201RenewalSource,
} from '@/lib/doc201/renewal-events'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { Doc201ProfileEvent } from './Doc201ProfilePanel'

const KIND_LABELS: Record<Exclude<Doc201ProfileEvent['kind'], 'manual_edit'>, { label: string; className: string }> = {
  renewed: { label: 'Renewed', className: 'text-green-700' },
  newly_expired: { label: 'Newly expired', className: 'text-red-700' },
  new_record: { label: 'First recorded', className: 'text-gray-500' },
}

const FALLBACK_LABEL = { label: 'Changed', className: 'text-gray-500' }

/** Label for one history row. A hand edit is named by what it did to the date; a kind this build does not know
 *  (e.g. one a newer deploy wrote before a rollback) gets a neutral label instead of crashing the tab. */
function kindLabel(e: Doc201ProfileEvent): { label: string; className: string } {
  if (e.kind === 'manual_edit') {
    const label = e.oldExpiry === null ? 'Added by hand' : e.newExpiry === null ? 'Cleared by hand' : 'Edited by hand'
    return { label, className: 'text-blue-700' }
  }
  return KIND_LABELS[e.kind] ?? FALLBACK_LABEL
}

export default function Doc201HistoryList({ events }: { events: Doc201ProfileEvent[] }) {
  const [source, setSource] = useState<Doc201RenewalSource | null>(null)

  const counts: Record<Doc201RenewalSource, number> = { hand: 0, import: 0, renewal: 0 }
  for (const e of events) counts[e.source] += 1
  const shown = source ? events.filter((e) => e.source === source) : events

  const chips: { value: Doc201RenewalSource | null; label: string; count: number }[] = [
    { value: null, label: 'All', count: events.length },
    ...DOC201_RENEWAL_SOURCES.map((s) => ({ value: s, label: DOC201_RENEWAL_SOURCE_CHIP_LABELS[s], count: counts[s] })),
  ]

  return (
    <details className="border-t border-gray-200">
      <summary className="px-4 py-2.5 bg-gray-50 text-sm font-medium text-gray-700 cursor-pointer select-none">
        {source ? `201 history (${shown.length} / ${events.length})` : `201 history (${events.length})`}
      </summary>

      <div className="px-4 py-2 border-b border-gray-100 flex items-center gap-2 flex-wrap">
        <div role="group" aria-label="Filter 201 history by source" className="flex items-center rounded-md border border-gray-300 p-0.5 text-xs">
          {chips.map((c) => (
            <button
              key={c.label}
              type="button"
              onClick={() => setSource(c.value)}
              aria-pressed={source === c.value}
              disabled={c.value !== null && c.count === 0}
              className={cn(
                TAP_MD,
                'rounded px-2.5 py-1 font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed',
                source === c.value ? 'bg-emerald-600 text-white' : 'text-gray-600 hover:bg-gray-100',
              )}
            >
              {c.label} ({c.count})
            </button>
          ))}
        </div>
        {events.length >= DOC201_PROFILE_EVENT_CAP && (
          <span className="text-xs text-gray-500">Latest {DOC201_PROFILE_EVENT_CAP} entries</span>
        )}
      </div>

      {shown.length === 0 ? (
        <p className="px-4 py-3 text-sm text-gray-500">
          No {source ? DOC201_RENEWAL_SOURCE_CHIP_LABELS[source].toLowerCase() : ''} entries
        </p>
      ) : (
        <div className="divide-y divide-gray-100">
          {shown.map((e) => {
            const kind = kindLabel(e)
            return (
              <div key={e.id} className="px-4 py-2 text-sm flex items-center justify-between gap-3 flex-wrap">
                <span className="flex items-center gap-2">
                  <span className={`font-medium ${kind.className}`}>{kind.label}</span>
                  {e.source === 'renewal' && (
                    <span className="text-[10px] uppercase tracking-wide text-blue-600 ml-1">via renewal</span>
                  )}
                  <span className="text-gray-600">{DOC201_GRID_SHORT_LABELS[e.docKey]}</span>
                  {e.kind === 'renewed' || e.kind === 'manual_edit' ? (
                    <span className="text-gray-500">
                      {e.oldExpiry && <span className="line-through">{fileDateLabel(e.oldExpiry)}</span>}
                      {' → '}
                      {e.newExpiry ? fileDateLabel(e.newExpiry) : '—'}
                    </span>
                  ) : (
                    <span className="text-gray-500">{e.newExpiry ? fileDateLabel(e.newExpiry) : '—'}</span>
                  )}
                  {e.newIssueDate && (
                    <span className="text-xs text-gray-400">issued {fileDateLabel(e.newIssueDate)}</span>
                  )}
                </span>
                <span className="text-xs text-gray-400 whitespace-nowrap">· {e.occurredOn}</span>
              </div>
            )
          })}
        </div>
      )}
    </details>
  )
}
