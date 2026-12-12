'use client'

// components/doc201/DocSelectControl.tsx
//
// The chase list's per-document include/exclude control: one checkbox per grid document (the eight columns, in grid order) plus "Other 201
// documents", behind a disclosure next to the preset chips. The preset chips are shortcuts into this same selection (a chip click replaces
// it; a selection that matches no preset lights no chip), and `?types=` carries it — see lib/doc201/doc-selection.ts for the URL form and
// what `other` governs (only the Bring-original lines for documents outside the grid, which has no column for them).
//
// Pattern: the same disclosure ColumnControls (components/admin/queue-page) uses for its show/hide-columns list — button with
// aria-expanded, outside click and Escape close, "the last one cannot be unticked" — with a <fieldset>/<legend> around the group so a
// screen reader announces "Documents to include" once. Escape returns focus to the trigger.
//
// Empty selections are impossible by construction: the last ticked grid document is disabled (with a title saying why), not hidden, so the
// rule is visible. "Other 201 documents" may always be toggled (it never empties the grid).
//
// Controlled: the parent owns the selection and the URL write.

import { useEffect, useId, useRef, useState } from 'react'
import {
  DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, DOC201_OTHER_DOCS_LABEL, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import {
  DOC201_FULL_SELECTION, isFullDocSelection, toggleGridDoc, toggleOtherDocs, type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function docSelectionSummary(
  sel: Doc201DocSelection, opts: { hideKeys?: readonly Doc201GridKey[]; hideOther?: boolean } = {},
): string {
  const shown = DOC201_GRID_KEYS.filter((k) => !opts.hideKeys?.includes(k))
  const chosen = shown.filter((k) => sel.keys.includes(k)).length
  if (chosen === shown.length && (sel.other || opts.hideOther)) return 'All documents'
  const grid = `${chosen} of ${shown.length}`
  return sel.other && !opts.hideOther ? `${grid} + other` : grid
}

export default function DocSelectControl({
  selection, onChange, onReset, resetDisabled = false, hideKeys, hideOther = false,
}: {
  selection: Doc201DocSelection
  onChange: (next: Doc201DocSelection) => void
  /** Back to the selection the page opened with. */
  onReset: () => void
  resetDisabled?: boolean
  /** Grid documents that mean nothing on the table using this control (the Missing tab counts required types only): not offered, and they
   *  stay in the selection untouched. */
  hideKeys?: readonly Doc201GridKey[]
  /** Hide "Other 201 documents" where no such document is counted. */
  hideOther?: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open) return
    function onDoc(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  const shownKeys = DOC201_GRID_KEYS.filter((k) => !hideKeys?.includes(k))
  // The last offered document that is still ticked cannot be removed (a hidden one staying ticked would otherwise empty the visible list).
  const onlyOneGridDoc = shownKeys.filter((k) => selection.keys.includes(k)).length <= 1
  const summaryOpts = { hideKeys, hideOther }

  return (
    <div className="relative" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="Choose which documents the chase list, its PDF and its Excel cover"
        className={cn(
          TAP_MD,
          'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 md:px-2.5 md:py-1',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-1',
        )}
      >
        Documents: <b className="font-semibold">{docSelectionSummary(selection, summaryOpts)}</b>
        <span aria-hidden="true" className="text-[10px] text-gray-400">{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div
          id={panelId}
          className="absolute left-0 z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-md border border-gray-200 bg-white p-2 shadow-lg"
        >
          <fieldset className="min-w-0">
            <legend className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Documents to include</legend>
            <div className="max-h-72 overflow-y-auto">
              {shownKeys.map((k) => {
                const checked = selection.keys.includes(k)
                const isLast = checked && onlyOneGridDoc
                return (
                  <label
                    key={k}
                    title={isLast ? 'At least one document must stay selected' : undefined}
                    className={cn(TAP_MD, 'flex items-center gap-2 rounded px-2 py-0 text-sm md:py-1.5', isLast ? 'opacity-50' : 'cursor-pointer hover:bg-gray-50')}
                  >
                    {/* tap-ok: the wrapping <label> carries TAP_MD and is the real target; a tap on it is forwarded to this checkbox. */}
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isLast}
                      onChange={() => onChange(toggleGridDoc(selection, k))}
                      className="cursor-pointer"
                    />
                    <span className="truncate text-gray-700">{DOC201_GRID_SHORT_LABELS[k]}</span>
                  </label>
                )
              })}
              {!hideOther && (
              <label
                title="Documents outside the eight columns have no column here; this only governs their “Bring original” lines"
                className={cn(TAP_MD, 'mt-1 flex cursor-pointer items-center gap-2 rounded border-t border-gray-100 px-2 py-0 text-sm hover:bg-gray-50 md:py-1.5')}
              >
                {/* tap-ok: the wrapping <label> carries TAP_MD and is the real target; a tap on it is forwarded to this checkbox. */}
                <input
                  type="checkbox"
                  checked={selection.other}
                  onChange={() => onChange(toggleOtherDocs(selection))}
                  className="cursor-pointer"
                />
                <span className="truncate text-gray-700">{DOC201_OTHER_DOCS_LABEL}</span>
              </label>
              )}
            </div>
          </fieldset>
          <div className="mt-1 flex items-center gap-1 border-t border-gray-100 pt-1">
            <button
              type="button"
              onClick={() => onChange(DOC201_FULL_SELECTION)}
              disabled={isFullDocSelection(selection)}
              className={cn(TAP_MD, 'inline-flex flex-1 items-center justify-center rounded px-2 py-1 text-xs text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:text-gray-400 disabled:hover:bg-transparent')}
            >
              All
            </button>
            <button
              type="button"
              onClick={onReset}
              disabled={resetDisabled}
              title="Back to the documents selected when this page opened"
              className={cn(TAP_MD, 'inline-flex flex-1 items-center justify-center rounded px-2 py-1 text-xs text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:text-gray-400 disabled:hover:bg-transparent')}
            >
              Reset
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
