// lib/movements/filter-chip-registry.ts
//
// Pure (client-safe, no React) registry backing GuardMovementFilterChips —
// the "Filters active" chip row rendered under the Guard Movement tab bar.
// Extracted so the per-tab param → chip-spec mapping (and the Calendar
// `types` multi-value codec glue) is unit-testable without mounting the
// component. See components/nav/GuardMovementFilterChips.tsx for the
// rendering + URL-mutation side.

import { MOVEMENT_LABEL, STATUS_OPTS } from '@/lib/movements/labels'
import { decodeTypesParam, encodeTypesParam, addDaysISO, fmtShortDate } from '@/lib/movements/calendar'
import { TERMINAL_MOVEMENT_TYPES } from '@/lib/movements/labels'

export const GUARD_MOVEMENT_BASE = '/dashboard/admin/deployment/guard-movement'

export const STATUS_LABEL: Record<string, string> = {
  ...Object.fromEntries(STATUS_OPTS.map((o) => [o.value, o.label])),
  out: 'Currently out',
}

// A tab-specific filter param beyond the universal det + q.
//   kind 'flag'  → a toggle; present (truthy) ⇒ a label-only chip.
//   kind 'value' → renders "Label: <text>"; skipped when empty, `skip`, or
//                  (Calendar start/end) equal to the current computed default.
//   kind 'multi' → a comma-encoded set (Calendar `types`); renders ONE chip
//                  per decoded value so a single value can be removed while
//                  the rest of the set stays intact.
export type ExtraSpec =
  | { key: string; kind: 'flag'; label: string }
  | { key: string; kind: 'value'; label: string; toText: (v: string) => string; skip?: (v: string) => boolean }
  | {
      key: string
      kind: 'multi'
      label: string
      /** Decode the raw param into the list of active chip values. */
      decode: (v: string) => string[]
      /** Re-encode the remaining values (after one chip is removed) back into
       *  a param value, or null to delete the param entirely. */
      encode: (remaining: string[]) => string | null
      toText: (v: string) => string
    }

/**
 * The per-tab filter params surfaced as chips (det + q are always included by
 * the component, not listed here). `todayIso` drives the Calendar start/end
 * `skip` predicates — they hide the From/To chips when the window is still
 * the default 14-day-ending-today preset, so the strip stays quiet until the
 * user actually customizes the period beyond a preset click (PeriodFilterChips
 * already surfaces preset state; these chips only light up for a genuinely
 * custom window).
 */
export function extrasForPath(pathname: string, todayIso: string): ExtraSpec[] {
  if (pathname.startsWith(`${GUARD_MOVEMENT_BASE}/tracker`)) {
    // ?missing=1 is only a client-side alias for the "No record on file" group (TrackerTabContent) and ?group= wins over
    // it, so it is not a saved/restorable filter: a restored stale flag would show a chip the table is not applying.
    return []
  }
  if (pathname.startsWith(`${GUARD_MOVEMENT_BASE}/records`)) {
    return [
      { key: 'type', kind: 'value', label: 'Type', toText: (v) => MOVEMENT_LABEL[v] ?? v, skip: (v) => v === 'all' },
      { key: 'status', kind: 'value', label: 'Status', toText: (v) => STATUS_LABEL[v] ?? v, skip: (v) => v === 'all' },
      { key: 'startDate', kind: 'value', label: 'From', toText: (v) => v },
      { key: 'endDate', kind: 'value', label: 'To', toText: (v) => v },
    ]
  }
  if (pathname.startsWith(`${GUARD_MOVEMENT_BASE}/calendar`)) {
    const defaultEnd = todayIso
    const defaultStart = addDaysISO(defaultEnd, -14)
    return [
      { key: 'start', kind: 'value', label: 'From', toText: (v) => fmtShortDate(v), skip: (v) => v === defaultStart },
      { key: 'end', kind: 'value', label: 'To', toText: (v) => fmtShortDate(v), skip: (v) => v === defaultEnd },
      {
        key: 'types',
        kind: 'multi',
        label: 'Hidden',
        decode: (v) => Array.from(decodeTypesParam(v, TERMINAL_MOVEMENT_TYPES)),
        encode: (remaining) => encodeTypesParam(remaining, TERMINAL_MOVEMENT_TYPES),
        toText: (v) => MOVEMENT_LABEL[v] ?? v,
      },
    ]
  }
  // Queue (base path, no sub-segment): surface the movement-type filter.
  if (pathname === GUARD_MOVEMENT_BASE) {
    return [{ key: 'type', kind: 'value', label: 'Type', toText: (v) => MOVEMENT_LABEL[v] ?? v, skip: (v) => v === 'all' }]
  }
  return []
}

/**
 * Tabs whose page does NOT read `q` (Report, Import, Held). They must neither receive a carried
 * search nor show a Search chip: a chip for a filter the page ignores claims a filter
 * that is not applied (#2608).
 */
const PATHS_IGNORING_Q = [`${GUARD_MOVEMENT_BASE}/deployment-report`, `${GUARD_MOVEMENT_BASE}/import`, `${GUARD_MOVEMENT_BASE}/held`]

/** True when the page at `pathname` reads the shared name/code search (`q`). */
export function pathReadsSearch(pathname: string): boolean {
  return !PATHS_IGNORING_Q.some((p) => pathname.startsWith(p))
}

/** All recognized filter param keys for a tab (used for persist + clear-all). */
export function filterKeysForPath(pathname: string, todayIso: string): string[] {
  return [
    'det',
    ...(pathReadsSearch(pathname) ? ['q'] : []),
    ...extrasForPath(pathname, todayIso).map((e) => e.key),
  ]
}

export function filterChipStorageKey(pathname: string): string {
  return `gm:lastfilter:${pathname}`
}
