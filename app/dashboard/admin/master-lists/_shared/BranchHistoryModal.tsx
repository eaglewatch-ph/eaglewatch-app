'use client'

import { useState, useEffect } from 'react'
import { getSlotHistory, type SlotHistoryRow } from './slot-actions'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { historySideLabel } from '@/lib/manpower/guard-name'

const ACTION_COLORS: Record<string, string> = {
  assign:   'bg-green-500',
  remove:   'bg-red-500',
  reassign: 'bg-blue-500',
  swap:     'bg-amber-500',
}

const SLOT_LABELS: Record<number, string> = {
  1: 'Slot 1', 2: 'Slot 2', 3: 'Slot 3', 4: 'Slot 4', 5: 'Reliever',
}

interface Props {
  detachmentId: string
  branchName: string
  onClose: () => void
}

export default function BranchHistoryModal({ detachmentId, branchName, onClose }: Props) {
  const [rows, setRows] = useState<SlotHistoryRow[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    // A server action REJECTS (out-of-scope throw, or a deploy invalidating
    // the action id) — without the catch the spinner never stops.
    getSlotHistory(detachmentId)
      .then((data) => setRows(data))
      .catch(() => setFailed(true))
      .finally(() => setLoading(false))
  }, [detachmentId])

  return (
    // tap-ok: full-screen backdrop — the dialog panel inside is the real target
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Guard assignment history — ${branchName}`}
        className="bg-white rounded-xl shadow-2xl border border-gray-200 w-[600px] max-w-[calc(100vw-2rem)] max-h-[80dvh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ backgroundColor: '#0F172A' }} className="px-5 py-4 flex items-center justify-between rounded-t-xl">
          <div>
            <p className="text-xs font-bold text-white/60 uppercase tracking-widest">Guard Assignment History</p>
            <p className="text-sm font-bold text-white mt-0.5">{branchName}</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className={cn(TAP_ICON_MD, 'text-white/60 hover:text-white transition-colors flex items-center justify-center')}>
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Timeline */}
        <div className="overflow-y-auto flex-1 p-5">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <div className="w-5 h-5 rounded-full border-2 border-blue-500 border-t-transparent animate-spin" />
            </div>
          ) : failed ? (
            <div className="text-center py-12 text-red-600 text-sm">Couldn&apos;t load the history. Close and try again.</div>
          ) : rows.length === 0 ? (
            <div className="text-center py-12 text-gray-400 text-sm">No changes recorded yet.</div>
          ) : (
            <div className="relative">
              {/* Vertical line */}
              <div className="absolute left-[7px] top-2 bottom-2 w-px bg-gray-200" />
              {rows.some((r) => r.phones_unavailable) && (
                <p className="text-[11px] text-amber-700 mb-3 pl-6">Phone numbers are unavailable right now; names are shown without them.</p>
              )}

              <div className="space-y-4">
                {rows.map((r) => {
                  const dotColor = ACTION_COLORS[r.action] ?? 'bg-gray-400'
                  // A name-less number (migration B) reads "(no name)", not the em dash that means "nobody there".
                  // When the phone read failed, a blank name on a side that holds someone is a hidden number, not nobody.
                  const unavailable = !!r.phones_unavailable
                  const oldName = historySideLabel(r.old_guard_name, r.old_guard_phone, { phonesUnavailable: unavailable, sideEmpty: r.action === 'assign' })
                  const newName = historySideLabel(r.new_guard_name, r.new_guard_phone, { phonesUnavailable: unavailable, sideEmpty: r.action === 'remove' })
                  return (
                    <div key={r.id} className="flex gap-4 relative">
                      {/* Dot */}
                      <div className={`w-3.5 h-3.5 rounded-full flex-shrink-0 mt-0.5 z-10 ${dotColor} ring-2 ring-white`} />

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-0.5">
                          <span className="text-xs font-bold bg-gray-100 text-gray-700 rounded-full px-2 py-0.5">
                            {SLOT_LABELS[r.slot_number] ?? `Slot ${r.slot_number}`}
                          </span>
                          <span className="text-xs font-semibold capitalize text-gray-500">{r.action}</span>
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-semibold text-gray-700">{oldName}</span>
                          <svg className="w-4 h-4 text-gray-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                          </svg>
                          <span className="text-sm font-semibold text-gray-900">{newName}</span>
                        </div>

                        <p className="text-xs text-gray-400 mt-0.5"><PhtDateTime value={r.changed_at} preset="medium" /></p>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
