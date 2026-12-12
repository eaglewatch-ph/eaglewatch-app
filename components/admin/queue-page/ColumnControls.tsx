'use client'

// components/admin/queue-page/ColumnControls.tsx
//
// Per-user "Columns" control for the queue tables: show/hide individual
// columns + a compact-rows (density) toggle. Preferences persist in
// localStorage per page key. The parent (QueuePageShell) owns the value and
// persistence; this component is the popover UI.
//
// Hydration note: the parent loads localStorage AFTER mount (not in the
// initial render) so server and first client render match — see
// QueuePageShell. This component is purely controlled.
//
// Tap targets: `TAP_MD` throughout, per the SHARED COMPONENTS rule in
// lib/ui/tap-target.ts — this renders in ~10 admin queue toolbars plus the two
// SA client Dashboards, and every one of those toolbars is visible at phone
// widths (none is wrapped `hidden md:block`, unlike the bespoke
// UirColumnControls next door). The trigger measured 34px and the popover rows
// 32px / the reset link 24px, so the whole control is swept, not just the
// button: a 44px trigger that opens a popover of 24px rows is a half-fix.
// From `md` up every size here is byte-for-byte what it was.

import { useEffect, useRef, useState } from 'react'
import { reorderArray } from './column-reorder'
import { TAP_MD } from '@/lib/ui/tap-target'

export type ColumnPrefs = { hidden: string[]; order: string[] }

type ColumnMeta = { id: string; label: string; nonHideable?: boolean }

export default function ColumnControls({
  columns,
  value,
  onChange,
  dense,
  onDenseChange,
  defaultPrefs = { hidden: [], order: [] },
}: {
  columns: ColumnMeta[]
  value: ColumnPrefs
  onChange: (next: ColumnPrefs) => void
  dense: boolean
  onDenseChange: (next: boolean) => void
  /** Prefs to restore when the user clicks "Reset to default". Defaults to all-visible. */
  defaultPrefs?: ColumnPrefs
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const hidden = new Set(value.hidden)
  // toggleable = columns the user can show/hide (excludes nonHideable).
  const toggleableColumns = columns.filter((c) => !c.nonHideable)
  const visibleCount = toggleableColumns.filter((c) => !hidden.has(c.id)).length

  function toggleCol(id: string) {
    const next = new Set(hidden)
    if (next.has(id)) next.delete(id)
    // Keep at least one column visible.
    else if (visibleCount > 1) next.add(id)
    onChange({ ...value, hidden: [...next] })
  }

  // Count only saved ids that are a toggleable column right now: a stale id (column absent) stays in the saved prefs but isn't "hidden".
  const hiddenCount = toggleableColumns.filter((c) => hidden.has(c.id)).length

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD}`}
        title="Show / hide columns and row density"
      >
        <span aria-hidden="true">⚙</span>
        Columns{hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ''}
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-1 w-60 rounded-md border border-gray-200 bg-white p-2 shadow-lg">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Columns</div>
          <div
            className="max-h-72 overflow-y-auto"
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setDropIndex(null)
              }
            }}
          >
            {toggleableColumns.map((c, idx) => {
              const isHidden = hidden.has(c.id)
              const isLast = !isHidden && visibleCount <= 1
              const isDragTarget = dropIndex === idx && dragIndex !== null && dragIndex !== idx
              return (
                <div
                  key={c.id}
                  draggable
                  onDragStart={(e) => {
                    // Firefox starts no native drag without a payload.
                    if (e.dataTransfer) { e.dataTransfer.setData('text/plain', c.id); e.dataTransfer.effectAllowed = 'move' }
                    setDragIndex(idx); setDropIndex(null)
                  }}
                  onDragOver={(e) => { e.preventDefault(); setDropIndex(idx) }}
                  onDragEnd={() => { setDragIndex(null); setDropIndex(null) }}
                  onDrop={() => {
                    if (dragIndex === null || dragIndex === idx) return
                    const currentOrder = value.order.length > 0
                      ? value.order
                      : toggleableColumns.map((col) => col.id)
                    onChange({ ...value, order: reorderArray(currentOrder, dragIndex, idx) })
                    setDragIndex(null); setDropIndex(null)
                  }}
                  className={`flex items-center gap-2 rounded px-2 py-0 md:py-1.5 text-sm ${TAP_MD} ${
                    isDragTarget ? 'bg-blue-50 border border-blue-200' : isLast ? 'opacity-50' : 'hover:bg-gray-50'
                  } ${isLast ? '' : 'cursor-grab active:cursor-grabbing'}`}
                  title={isLast ? 'At least one column must stay visible' : undefined}
                >
                  <span className="text-gray-300 select-none text-xs" aria-hidden="true">⋮⋮</span>
                  {/* `self-stretch` so the label fills the row rather than
                      shrink-wrapping to its 20px text inside it — it is the LABEL
                      (not the row) that forwards a tap to the checkbox, so a
                      44px row with a 32px label is still a 32px target.
                      🚨 And that is why the row is `py-0 md:py-1.5`: `self-stretch`
                      fills the row's CONTENT box, so `py-1.5` on a 44px row left
                      the label at exactly 32px — measured, WebKit @ iPhone 13,
                      after the static guard had already gone green on it. */}
                  <label className={`flex flex-1 items-center gap-2 self-stretch ${isLast ? '' : 'cursor-pointer'}`}>
                    {/* tap-ok: the wrapping <label> is the real 44px target — `self-stretch`
                        inside a TAP_MD row, and a tap on a label is forwarded to its control.
                        Handler stays on the <input> so the forwarded click fires once. */}
                    <input
                      type="checkbox"
                      checked={!isHidden}
                      disabled={isLast}
                      onChange={() => toggleCol(c.id)}
                      className="cursor-pointer"
                    />
                    <span className="truncate text-gray-700">{c.label || c.id}</span>
                  </label>
                </div>
              )
            })}
          </div>
          <div className="mt-1 border-t border-gray-100 pt-1">
            <label className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-gray-50 cursor-pointer ${TAP_MD}`}>
              {/* tap-ok: the wrapping <label> carries TAP_MD and is the real
                  44px target; a tap on it is forwarded to this checkbox. */}
              <input
                type="checkbox"
                checked={dense}
                onChange={() => onDenseChange(!dense)}
                className="cursor-pointer"
              />
              <span className="text-gray-700">Compact rows</span>
            </label>
            {(hiddenCount > 0 || value.order.length > 0) && (
              <button
                type="button"
                onClick={() => onChange({ ...defaultPrefs, order: [] })}
                className={`mt-1 flex w-full items-center rounded px-2 py-1 text-left text-xs text-blue-600 hover:bg-blue-50 ${TAP_MD}`}
              >
                Reset to default
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
