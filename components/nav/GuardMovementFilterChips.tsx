// components/nav/GuardMovementFilterChips.tsx
//
// "Filters active" chip row rendered directly under the Guard Movement tab bar
// on EVERY tab (mounted inside GuardMovementTabBarLive). It surfaces:
//   • the two filters the tab bar carries across tabs — detachment + name/code
//     search — plus each tab's OWN filter params (Out Guards' "no movement on
//     file", Records' type / status / date range, Queue's movement-type,
//     Calendar's custom period window + one chip per hidden movement type);
//   • a "Clear all" action when 2+ filters are active;
//   • a "Restore last filters" affordance: the per-tab filter set is remembered
//     (per-browser) so that when you land on a tab with nothing applied, you can
//     one-click bring back what you last had there. Cross-tab carry-over (URL)
//     always wins — restore only offers itself on an otherwise-empty tab.
// Each chip's × removes that param (and any pagination params) and replaces the
// URL.

'use client'

import { useEffect, useMemo, useState } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { getDetachmentById } from '@/lib/detachment-search'
import { useUrlParams } from '@/lib/use-url-params'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import {
  extrasForPath,
  filterKeysForPath,
  pathReadsSearch,
  filterChipStorageKey,
} from '@/lib/movements/filter-chip-registry'

export default function GuardMovementFilterChips({
  today,
}: {
  // Server-computed (todayPHT(), via GuardMovementTabBarLive) — never derive
  // from todayPHT() here, or the server HTML and the device clock can
  // disagree and fail hydration. Only the Calendar tab's start/end skip
  // predicates use it.
  today: string
}) {
  const pathname = usePathname()
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()

  const todayIso = today
  const extras = useMemo(() => extrasForPath(pathname, todayIso), [pathname, todayIso])
  const det = sp.get('det')
  const q = sp.get('q')

  // Which recognized filters are currently active (drives persist + restore).
  const activeKeys = filterKeysForPath(pathname, todayIso).filter((k) => {
    const v = sp.get(k)
    if (!v) return false
    const spec = extras.find((e) => e.key === k)
    if (spec && spec.kind === 'value' && spec.skip?.(v)) return false
    return true
  })

  // Resolve the detachment id → name for a human-readable chip.
  const [detLabel, setDetLabel] = useState<string | null>(null)
  useEffect(() => {
    if (!det) {
      setDetLabel(null)
      return
    }
    let cancelled = false
    setDetLabel(null)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? undefined : getDetachmentById(det)))
      .then((d) => {
        if (!cancelled) setDetLabel(d?.name || det)
      })
      .catch(() => {
        if (!cancelled) setDetLabel(det)
      })
    return () => {
      cancelled = true
    }
  }, [det])

  // Remember the last non-empty filter set for THIS tab (per-browser), so it can
  // be restored later. Never overwrite with an empty set — that keeps the memory
  // alive after a "Clear all" so restore stays offer-able.
  const [restorable, setRestorable] = useState<Record<string, string> | null>(null)
  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      if (activeKeys.length > 0) {
        const snapshot: Record<string, string> = {}
        for (const k of activeKeys) {
          const v = sp.get(k)
          if (v) snapshot[k] = v
        }
        window.localStorage.setItem(filterChipStorageKey(pathname), JSON.stringify(snapshot))
        setRestorable(null) // filters are active → nothing to restore right now
      } else {
        const saved = window.localStorage.getItem(filterChipStorageKey(pathname))
        const parsed = saved ? (JSON.parse(saved) as Record<string, string>) : null
        // Snapshots saved by an older version can hold keys this tab no longer recognises (the tracker's old
        // "missing" flag): offer only recognised keys, or Restore would write a param nothing reads and stay offered.
        const known = new Set(filterKeysForPath(pathname, todayIso))
        const usable = parsed ? Object.fromEntries(Object.entries(parsed).filter(([k]) => known.has(k))) : null
        setRestorable(usable && Object.keys(usable).length ? usable : null)
      }
    } catch {
      /* private mode / bad JSON — memory is a nicety, don't crash the bar */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, sp.toString()])

  function replaceWith(mutate: (next: URLSearchParams) => void) {
    writeParams((next) => {
      mutate(next)
      // Dropping/adding a filter can push the current page out of range; reset any
      // pagination params (this tab-bar is shared, so match generically).
      for (const k of Array.from(next.keys())) {
        if (k === 'page' || k.endsWith('_page')) next.delete(k)
      }
    })
  }

  function clearParam(key: string) {
    replaceWith((next) => {
      next.delete(key)
    })
  }

  function clearAll() {
    replaceWith((next) => {
      for (const k of filterKeysForPath(pathname, todayIso)) next.delete(k)
    })
  }

  function restore() {
    if (!restorable) return
    replaceWith((next) => {
      for (const [k, v] of Object.entries(restorable)) next.set(k, v)
    })
  }

  // Build the visible chip list.
  const chips: { key: string; label: string; value: string; onClear: () => void }[] = []
  if (det) chips.push({ key: 'det', label: 'Detachment', value: detLabel ?? '…', onClear: () => clearParam('det') })
  if (q && pathReadsSearch(pathname)) chips.push({ key: 'q', label: 'Search', value: q, onClear: () => clearParam('q') })
  for (const spec of extras) {
    const v = sp.get(spec.key)
    if (!v) continue
    if (spec.kind === 'flag') {
      chips.push({ key: spec.key, label: spec.label, value: '', onClear: () => clearParam(spec.key) })
    } else if (spec.kind === 'multi') {
      // One chip per decoded value so removing one keeps the rest of the set
      // (Calendar `types` — the "Hidden" set). An override that hides NOTHING
      // (types=none, i.e. every type — including the normally-hidden terminal
      // ones — is shown) decodes to an empty list; surface a single
      // informational chip instead of silently dropping the active override.
      const values = spec.decode(v)
      if (values.length === 0) {
        chips.push({ key: spec.key, label: spec.label, value: 'None (all shown)', onClear: () => clearParam(spec.key) })
        continue
      }
      for (const val of values) {
        chips.push({
          key: `${spec.key}:${val}`,
          label: spec.label,
          value: spec.toText(val),
          onClear: () => {
            replaceWith((next) => {
              const remaining = values.filter((x) => x !== val)
              const encoded = spec.encode(remaining)
              if (encoded === null) next.delete(spec.key)
              else next.set(spec.key, encoded)
            })
          },
        })
      }
    } else {
      if (spec.skip?.(v)) continue
      chips.push({ key: spec.key, label: spec.label, value: spec.toText(v), onClear: () => clearParam(spec.key) })
    }
  }

  if (chips.length === 0 && !restorable) return null

  return (
    <div className="-mx-4 px-4 sm:-mx-6 sm:px-6 pt-2 pb-1 flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] font-medium uppercase tracking-wide text-gray-400">Filters</span>
      {chips.map((c) => (
        <Chip key={c.key} label={c.label} value={c.value} onClear={c.onClear} />
      ))}
      {chips.length >= 2 && (
        <button
          type="button"
          onClick={clearAll}
          className="ml-0.5 rounded-full px-2 py-1 text-xs font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-800"
        >
          Clear all
        </button>
      )}
      {chips.length === 0 && restorable && (
        <button
          type="button"
          onClick={restore}
          className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs text-gray-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
        >
          <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h5M20 20v-5h-5M4 9a8 8 0 0114-3M20 15a8 8 0 01-14 3" />
          </svg>
          Restore last filters
        </button>
      )}
    </div>
  )
}

function Chip({
  label,
  value,
  onClear,
}: {
  label: string
  value: string
  onClear: () => void
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 pl-2.5 pr-1 py-1 text-xs text-blue-800">
      <span className="text-blue-500">{label}{value ? ':' : ''}</span>
      {value && <span className="font-medium max-w-[16rem] truncate">{value}</span>}
      <button
        type="button"
        onClick={onClear}
        aria-label={`Clear ${label} filter`}
        className="flex h-4 w-4 items-center justify-center rounded-full text-blue-400 hover:bg-blue-200 hover:text-blue-700"
      >
        <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </span>
  )
}
