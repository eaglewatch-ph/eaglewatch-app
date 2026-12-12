'use client'

// app/dashboard/admin/deployment/guard-movement/calendar/DayPanel.tsx
//
// The "logbook" half of the calendar page (spec §4). Opens below the grid
// when a day header or covered cell is clicked. Two labeled groups: movements
// STARTING on the selected day, and multi-day movements ONGOING through it.
// Each row opens the shared MovementViewSheet quick-view dialog.

import { useEffect, useRef } from 'react'
import MovementViewSheet from '@/components/movements/MovementViewSheet'
import MovementChip from '@/components/movements/MovementChip'
import { groupDayMovements, fmtLongDate, fmtShortDate } from '@/lib/movements/calendar'
import type { Row } from '@/lib/movements/types'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  dayIso: string
  /** The page's fully-filtered rows (period + guard + det + types applied). */
  rows: Row[]
  /** Pass-through to MovementViewSheet — gates its Change Status block.
   *  Defaults to false (fail closed). */
  canEdit?: boolean
  /** Pass-through to MovementViewSheet (an auto-filed Resignation's actions). Defaults to false (fail closed). */
  canActOnAutoFiledResignation?: boolean
  onClose: () => void
}

export default function DayPanel({ dayIso, rows, canEdit = false, canActOnAutoFiledResignation = false, onClose }: Props) {
  const { starts, ongoing } = groupDayMovements(rows, dayIso)
  const total = starts.length + ongoing.length

  // The grid above can be hundreds of rows tall, so the panel opens below the
  // fold — bring it into view whenever a (new) day is selected.
  const rootRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    rootRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [dayIso])

  return (
    <div ref={rootRef} className="rounded-lg border border-gray-200 bg-white scroll-mt-4">
      <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
        <h2 className="text-sm font-semibold text-gray-900">
          {fmtLongDate(dayIso)} — {total} movement{total === 1 ? '' : 's'}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close day panel"
          className={cn(TAP_ICON_MD, 'rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600')}
        >
          <svg className="h-4 w-4" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        </button>
      </div>

      {total === 0 ? (
        <p className="px-4 py-6 text-sm text-gray-400">No movements on this day.</p>
      ) : (
        <div className="divide-y divide-gray-100">
          {starts.length > 0 && <Group label="Starts this day" rows={starts} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation} />}
          {ongoing.length > 0 && <Group label="Ongoing" rows={ongoing} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation} />}
        </div>
      )}
    </div>
  )
}

function Group({ label, rows, canEdit, canActOnAutoFiledResignation }: { label: string; rows: Row[]; canEdit: boolean; canActOnAutoFiledResignation: boolean }) {
  return (
    <div className="px-4 py-3">
      <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wide text-gray-400">
        {label} · {rows.length}
      </h3>
      <ul className="space-y-0.5">
        {rows.map((r) => (
          <li key={r.id}>
            <MovementViewSheet
              row={r}
              canEdit={canEdit}
              canActOnAutoFiledResignation={canActOnAutoFiledResignation}
              trigger={
                <button
                  type="button"
                  className={cn(TAP_MD, 'flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1.5 text-left hover:bg-gray-50')}
                >
                  <span className="text-sm font-semibold text-gray-900">{r.guard_name}</span>
                  <MovementChip type={r.movement_type} />
                  <span className="text-xs text-gray-500">{r.detachment_name}</span>
                  {r.expected_return && (
                    <span className="text-xs text-gray-400 sm:ml-auto">
                      returns {fmtShortDate(r.expected_return)}
                    </span>
                  )}
                </button>
              }
            />
          </li>
        ))}
      </ul>
    </div>
  )
}
