'use client'

// UirColumnControls.tsx
//
// Bespoke "⚙ Columns" popover for the UIR Approval Queue table.
// Controlled (parent owns value + persistence via useUirColumnVisibility +
// useUirDensity). Modeled on components/admin/queue-page/ColumnControls.tsx —
// same button / popover / close behaviour and the same Compact-rows toggle —
// but without drag-reorder (the fixed-layout table makes reorder a poor fit).

import { useEffect, useRef, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'

type ColumnMeta = { id: string; label: string }

export default function UirColumnControls({
  columns,
  hidden,
  onToggle,
  onReset,
  dense,
  onDenseChange,
}: {
  columns: readonly ColumnMeta[]
  hidden: Set<string>
  onToggle: (id: string) => void
  onReset: () => void
  dense: boolean
  onDenseChange: (next: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // Close on outside click / Escape — copied verbatim from ColumnControls.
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

  return (
    <div className="relative" ref={ref}>
      {/* `TAP_MD` is INERT: this component's only call site
          (UirApprovalClient) wraps it in a static `hidden md:block`, so below
          `md` there is no button to size and from `md` up it reverts. (That
          page's `useTableView` toggle governs a different subtree — it does
          not un-hide this wrapper, so the #1009 shape does not apply here.)
          Constant rather than a desktop-only opt-out marker because that claim has
          shipped FALSE twice (#1004, #1009) — see RankedSection.tsx's
          SortHeader. If a second call site renders this below `md`, it is
          44px on the day that lands. */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD}`}
        title="Show / hide columns and row density"
      >
        <span aria-hidden="true">⚙</span>
        Columns{hidden.size > 0 ? ` (${hidden.size} hidden)` : ''}
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-1 w-60 rounded-md border border-gray-200 bg-white p-2 shadow-lg">
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">Columns</div>
          <div className="max-h-72 overflow-y-auto">
            {columns.map((c) => (
              <label
                key={c.id}
                className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-gray-50 cursor-pointer"
              >
                {/* tap-ok: this component's only call site (UirApprovalClient) wraps it `hidden md:block` — desktop-only, never reaches a thumb */}
                <input
                  type="checkbox"
                  checked={!hidden.has(c.id)}
                  onChange={() => onToggle(c.id)}
                  className="cursor-pointer"
                />
                <span className="truncate text-gray-700">{c.label}</span>
              </label>
            ))}
          </div>
          <div className="mt-1 border-t border-gray-100 pt-1">
            <label className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-gray-50 cursor-pointer">
              {/* tap-ok: this component's only call site (UirApprovalClient) wraps it `hidden md:block` — desktop-only, never reaches a thumb */}
              <input
                type="checkbox"
                checked={dense}
                onChange={() => onDenseChange(!dense)}
                className="cursor-pointer"
              />
              <span className="text-gray-700">Compact rows</span>
            </label>
            {hidden.size > 0 && (
              // `TAP_MD` is INERT here for the same reason as the trigger above.
              <button
                type="button"
                onClick={onReset}
                className={`mt-1 w-full rounded px-2 py-1 text-left text-xs text-blue-600 hover:bg-blue-50 ${TAP_MD}`}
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
