'use client'

import { useState, useTransition } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// Multi-select bubble picker for supervisors with >1 detachment. Submits the
// selection to ?dets=a,b,c so the server scope query intersects with it.
// Default (no `dets` param) keeps showing all of the supervisor's detachments
// — first-time visitors see the same view they've always seen.
export default function DetachmentBubblePicker({
  detachments,
  selectedIds,
}: {
  detachments: { id: string; name: string }[]
  selectedIds: string[]
}) {
  const { writeParams } = useUrlParams()
  const [draft, setDraft] = useState<Set<string>>(new Set(selectedIds))
  const [isPending, startTransition] = useTransition()

  const allIds = detachments.map((d) => d.id)
  const allSelected = draft.size === allIds.length
  const noneSelected = draft.size === 0

  function toggle(id: string) {
    const next = new Set(draft)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setDraft(next)
  }

  function selectAll() {
    setDraft(new Set(allIds))
  }
  function clearAll() {
    setDraft(new Set())
  }

  function confirm() {
    startTransition(() => {
      writeParams((params) => {
        if (draft.size === 0 || draft.size === allIds.length) {
          // No filter / all selected — drop the param so the URL stays clean.
          params.delete('dets')
        } else {
          params.set('dets', Array.from(draft).join(','))
        }
        // Drop ?det too — bubble picker supersedes single-detachment mode.
        params.delete('det')
      }, { push: true })
    })
  }

  const dirty = draft.size !== selectedIds.length || ![...draft].every((id) => selectedIds.includes(id))

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 mb-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold text-gray-800">Filter by detachment</h2>
        <div className="flex gap-2 text-xs">
          <button
            type="button"
            onClick={selectAll}
            disabled={allSelected}
            className={`inline-flex items-center text-blue-600 hover:text-blue-800 font-medium disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
          >
            Select all
          </button>
          <span className="text-gray-300">·</span>
          <button
            type="button"
            onClick={clearAll}
            disabled={noneSelected}
            className={`inline-flex items-center text-gray-600 hover:text-gray-800 font-medium disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
          >
            Clear all
          </button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {detachments.map((d) => {
          const on = draft.has(d.id)
          return (
            <button
              key={d.id}
              type="button"
              onClick={() => toggle(d.id)}
              className={`inline-flex items-center text-sm rounded-full px-3 py-1.5 border transition-colors ${TAP_ALWAYS} ${
                on
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-gray-700 border-gray-300 hover:border-blue-400 hover:text-blue-700'
              }`}
            >
              {d.name}
            </button>
          )
        })}
      </div>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          onClick={confirm}
          disabled={!dirty || isPending}
          className={`inline-flex items-center text-sm px-4 py-1.5 bg-blue-600 text-white rounded-md font-medium hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
        >
          {isPending ? 'Loading…' : 'Confirm'}
        </button>
      </div>
    </div>
  )
}
