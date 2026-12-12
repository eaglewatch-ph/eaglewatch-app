'use client'

import { useState, useEffect, useCallback, useMemo } from 'react'

// Single source of truth for which UIR queue columns are hideable.
// Order matches DOM order in UirStatusTable's <thead> / UirTableRow.
// Mandatory columns (checkbox, guard, risk, actions) are NOT listed here.
export const UIR_HIDEABLE_COLUMNS = [
  { id: 'detachment', label: 'Detachment' },
  { id: 'incident_type', label: 'Incident Type' },
  { id: 'sa', label: 'SA' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'incident', label: 'Incident' },
  { id: 'status', label: 'Status' },
] as const

export type UirHideableId = (typeof UIR_HIDEABLE_COLUMNS)[number]['id']

export const UIR_HIDEABLE_IDS: readonly string[] = UIR_HIDEABLE_COLUMNS.map((c) => c.id)

// 4 mandatory columns: select checkbox + guard + risk + actions
const MANDATORY_COL_COUNT = 4

/**
 * Parse a raw localStorage string into a validated array of hideable column ids.
 * Any garbage / non-array / null / unknown id is silently dropped.
 * Deduplicates preserving first-seen order.
 */
export function parseHiddenPref(raw: string | null, validIds: readonly string[]): string[] {
  try {
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const entry of parsed) {
      if (typeof entry !== 'string') continue
      if (!validIds.includes(entry)) continue
      if (seen.has(entry)) continue
      seen.add(entry)
      result.push(entry)
    }
    return result
  } catch {
    return []
  }
}

/**
 * Serialize a hidden-columns array to a JSON string for localStorage.
 */
export function serializeHiddenPref(hidden: string[]): string {
  return JSON.stringify(hidden)
}

/**
 * Compute the colSpan for the empty-state row.
 * = 4 mandatory + number of hideable columns NOT in the hidden set.
 * Non-hideable ids in `hidden` are ignored.
 */
export function visibleColSpan(hidden: Set<string>): number {
  return MANDATORY_COL_COUNT + UIR_HIDEABLE_COLUMNS.filter((c) => !hidden.has(c.id)).length
}

/**
 * SSR-safe hook for UIR queue column visibility preferences.
 * Mirrors lib/use-card-columns.ts:
 *   - constant initial state (empty = all visible) so server + first client render match
 *   - loads localStorage preference after mount
 *   - persists on every change
 *   - try/catch throughout for private-mode / quota errors
 */
export function useUirColumnVisibility(storageKey: string) {
  const [hidden, setHidden] = useState<string[]>([])

  useEffect(() => {
    try {
      const saved = parseHiddenPref(localStorage.getItem(storageKey), UIR_HIDEABLE_IDS)
      setHidden(saved)
    } catch {
      /* private mode / quota — keep the default */
    }
  }, [storageKey])

  const toggle = useCallback(
    (id: string) => {
      setHidden((prev) => {
        const next = prev.includes(id)
          ? prev.filter((v) => v !== id)
          : [...prev, id]
        try {
          localStorage.setItem(storageKey, serializeHiddenPref(next))
        } catch {
          /* ignore persistence failures */
        }
        return next
      })
    },
    [storageKey],
  )

  const reset = useCallback(() => {
    setHidden([])
    try {
      localStorage.setItem(storageKey, '[]')
    } catch {
      /* ignore persistence failures */
    }
  }, [storageKey])

  return {
    hidden: useMemo(() => new Set(hidden), [hidden]),
    toggle,
    reset,
  }
}
