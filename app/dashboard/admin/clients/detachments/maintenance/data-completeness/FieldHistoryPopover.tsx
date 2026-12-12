'use client'

/**
 * FieldHistoryPopover — small read-only popover that shows the per-field
 * audit history for a detachment's remediation data.
 *
 * A11y: built on the shadcn/Radix Popover primitive, which handles
 * Escape-to-close, click-outside-to-close, and focus management
 * (including returning focus to the trigger on dismiss).
 */

import { useEffect, useState } from 'react'
import { History } from 'lucide-react'
import { getDetachmentFieldHistory } from './history-actions'
import type { FieldHistoryEntry } from '@/lib/detachments/audit-flatten'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'

// ---------------------------------------------------------------------------
// Value formatter
// ---------------------------------------------------------------------------

/**
 * Renders an audit before/after value for display.
 * - string[]  → join with ', ' (or '—' if empty)
 * - string    → as-is (or '—' if blank)
 * - null/undefined → '—'
 * - other     → String(v)
 */
function fmtValue(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (Array.isArray(v)) {
    const joined = v
      .map((x) => (typeof x === 'string' ? x.trim() : String(x)))
      .filter(Boolean)
      .join(', ')
    return joined || '—'
  }
  if (typeof v === 'string') return v.trim() || '—'
  return String(v)
}

// ---------------------------------------------------------------------------
// Single history entry row
// ---------------------------------------------------------------------------

function HistoryEntryRow({ entry }: { entry: FieldHistoryEntry }) {
  const hasValues = entry.before !== undefined || entry.after !== undefined

  return (
    <li className="py-2 border-b border-zinc-100 last:border-0">
      {hasValues ? (
        <p className="text-xs text-zinc-700 break-words">
          <span className="font-mono text-zinc-400 line-through mr-1">{fmtValue(entry.before)}</span>
          <span aria-hidden="true" className="text-zinc-400 mx-1">→</span>
          <span className="font-mono text-zinc-800">{fmtValue(entry.after)}</span>
        </p>
      ) : (
        <p className="text-xs text-zinc-500 italic">changed</p>
      )}
      <p className="mt-0.5 text-[11px] text-zinc-400">
        {entry.byName && <span>{entry.byName} · </span>}
        <span>{entry.at}</span>
      </p>
    </li>
  )
}

// ---------------------------------------------------------------------------
// Main popover component
// ---------------------------------------------------------------------------

export function FieldHistoryPopover({
  detachmentId,
  field,
  fieldLabel,
}: {
  detachmentId: string
  field: string
  fieldLabel: string
}) {
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState<FieldHistoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Track whether we've fetched at least once so we don't refetch on reopen.
  const [fetched, setFetched] = useState(false)

  useEffect(() => {
    if (!open || fetched) return
    let active = true
    getDetachmentFieldHistory(detachmentId, field).then((res) => {
      if (!active) return
      if ('error' in res) {
        setError(res.error)
      } else {
        setEntries(res.entries)
      }
      setFetched(true)
    })
    return () => {
      active = false
    }
  }, [open, fetched, detachmentId, field])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Field history for ${fieldLabel}`}
          title={`Field history for ${fieldLabel}`}
          className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded p-1 text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 transition-colors')}
        >
          <History className="size-3.5" aria-hidden="true" />
        </button>
      </PopoverTrigger>

      <PopoverContent align="start" className="w-80 p-0 overflow-hidden">
        {/* Header */}
        <div className="px-3 py-2 border-b border-zinc-100 bg-zinc-50">
          <p className="text-xs font-medium text-zinc-700">
            History: {fieldLabel}
          </p>
        </div>

        {/* Body */}
        <div className="max-h-64 overflow-y-auto px-3 py-1">
          {/* Loading */}
          {!fetched && !error && (
            <p className="text-xs text-zinc-400 py-2">Loading…</p>
          )}

          {/* Error — never expose a stack trace */}
          {error && (
            <p className="text-xs text-zinc-500 py-2">{error}</p>
          )}

          {/* Empty */}
          {fetched && !error && entries !== null && entries.length === 0 && (
            <p className="text-xs text-zinc-400 py-2">No recorded history.</p>
          )}

          {/* Entry list */}
          {entries && entries.length > 0 && (
            <ul>
              {entries.map((entry, i) => (
                // No stable key available; index is safe since list is immutable
                // for the lifetime of this popover instance.
                <HistoryEntryRow key={i} entry={entry} />
              ))}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
