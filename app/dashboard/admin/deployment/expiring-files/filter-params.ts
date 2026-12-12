// app/dashboard/admin/deployment/expiring-files/filter-params.ts
//
// Pure helpers for the page's two CROSS-TAB filters (?detachment=, ?guard=).
// Imported by both the client filter bar and the server tab loaders, so the
// two can never disagree about what "filtered" means. No React, no Supabase.
//
// Everything else the page filters by (window / type / age / estatus / q) is a property of the All-records TABLE rather than of the page, and stays
// inside that tab.

import { UUID_RE } from '@/lib/uuid'
import type { CopyFilter } from '@/lib/doc201/copy-status'
import { STATUS_LABELS } from '@/lib/employees'

/** Cursors that must reset whenever a filter changes. `page` is the
 *  All-records pager; `rpage` / `ppage` are the Renewals decided-history and pending pagers. Leaving
 *  one behind lands the user past the end of a freshly narrowed result. */
const PAGE_PARAMS = ['page', 'rpage', 'ppage'] as const

/**
 * The active guard filter. `?guard=` is canonical; `?remp=` is the legacy
 * alias shipped by the profile 201 card's deep links (#921) and is still
 * honoured. A malformed value degrades to null (unfiltered) rather than
 * throwing — a mangled link should show everything, not an error.
 */
export function resolveGuardParam(sp: { guard?: string; remp?: string }): string | null {
  for (const candidate of [sp.guard, sp.remp]) {
    if (candidate && UUID_RE.test(candidate)) return candidate
  }
  return null
}

/** The active detachment filter, validated the same way. */
export function resolveDetachmentParam(sp: { detachment?: string }): string | null {
  return sp.detachment && UUID_RE.test(sp.detachment) ? sp.detachment : null
}

/** The All-records `?copy=` filter (hard / soft copy of the 201 documents). Values are the projection's CopyFilter, one source for the
 *  filter bar, the query and the export. Record-table only: not a cross-tab filter, so it never appears on the other tabs. */
export const COPY_FILTER_OPTIONS: ReadonlyArray<{ value: CopyFilter; label: string }> = [
  { value: 'hard_missing', label: 'Hard copy missing' },
  { value: 'soft_missing', label: 'Soft copy (scan) missing' },
  { value: 'both_missing', label: 'Hard and soft missing' },
  { value: 'promised', label: 'Hard copy due date set' },
  { value: 'promise_overdue', label: 'Past due date' },
  { value: 'with_supervisor', label: 'Original with a supervisor' },
]

/** `?copy=` -> a CopyFilter, or null for anything else (a mangled link shows everything, like the other params). */
export function resolveCopyParam(sp: { copy?: string | null }): CopyFilter | null {
  const v = sp.copy
  return COPY_FILTER_OPTIONS.some((o) => o.value === v) ? (v as CopyFilter) : null
}

/**
 * "Lapsed age" chips: bucket by time SINCE expiry (not time until), so they only make sense layered on top of an already-expired
 * result. Exported so the client and the query can never drift on value/label.
 */
export const LAPSED_AGE_OPTIONS = [
  { value: 'lt1y', label: 'Lapsed < 1 year' },
  { value: '1to3y', label: 'Lapsed 1–3 years' },
  { value: 'gt3y', label: 'Lapsed 3+ years' },
] as const

/** The guard-status choices of the All-records `?estatus=` filter: every employee status, labelled like the status pill. */
export const RECORD_STATUS_OPTIONS: ReadonlyArray<{ value: string; label: string }> = Object.entries(STATUS_LABELS).map(([value, label]) => ({ value, label }))

/**
 * The All-records guard-status filter: `?estatus=on_duty,reserve` (comma list; unknown values dropped) -> the statuses to keep.
 * No usable `estatus` but the legacy `?includeInactive=1` -> every status (what that link always meant). Neither -> null = the default
 * population (permanent-out guards left out). A mangled value degrades to the default rather than matching nothing.
 */
export function parseRecordStatusFilter(sp: { estatus?: string | null; includeInactive?: string | null }): string[] | null {
  // A repeated ?estatus=a&estatus=b reaches here as an array: not a usable value, so the default population (never a thrown render).
  const wanted = new Set((typeof sp.estatus === 'string' ? sp.estatus : '').split(',').map((v) => v.trim()))
  const picked = RECORD_STATUS_OPTIONS.filter((o) => wanted.has(o.value)).map((o) => o.value)
  if (picked.length > 0) return picked
  return sp.includeInactive === '1' ? RECORD_STATUS_OPTIONS.map((o) => o.value) : null
}

export type FilterChip = { param: 'detachment' | 'guard' | 'copy' | 'estatus' | 'type' | 'age' | 'month' | 'window'; label: string }

/** What clearing a chip writes: the guard-status chip also drops the legacy `includeInactive` flag that can stand in for it. */
export function chipClearOverrides(param: FilterChip['param']): Record<string, string | null> {
  if (param === 'month') return { month: null, from: null }
  return param === 'estatus' ? { estatus: null, includeInactive: null } : { [param]: null }
}

function statusChipLabel(statuses: string[]): string {
  if (statuses.length === RECORD_STATUS_OPTIONS.length) return 'Guard status: All statuses'
  const names = statuses.map((v) => STATUS_LABELS[v as keyof typeof STATUS_LABELS] ?? v)
  return `Guard status: ${names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ')}`
}

/**
 * One chip per ACTIVE cross-tab filter. This is what stops a narrowed view
 * from being silent: before this PR, a detachment filter set on All records
 * still applied on Missing docs with no control and no indication on screen.
 *
 * Only the two cross-tab filters appear here. The All-records-only controls
 * are already visible as controls on the one tab where they apply, so
 * chipping them too would just duplicate them.
 */
export function activeFilterChips(f: {
  detachment: string
  detachmentLabel: string
  guard: string
  guardLabel: string
  /** Active `?copy=` value (All-records only; the bar shows its chip only where it renders the control). */
  copy?: string
  /** All-records only, like `copy`: raw `?estatus=` / legacy `?includeInactive=`, the document type id + its name, and the lapsed-age bucket. */
  estatus?: string
  includeInactive?: string
  type?: string
  typeLabel?: string
  age?: string
}): FilterChip[] {
  const chips: FilterChip[] = []
  if (f.detachment) {
    chips.push({ param: 'detachment', label: `Detachment: ${f.detachmentLabel || 'selected detachment'}` })
  }
  if (f.guard) {
    chips.push({ param: 'guard', label: `Guard: ${f.guardLabel || 'selected guard'}` })
  }
  const copy = resolveCopyParam({ copy: f.copy })
  if (copy) {
    chips.push({ param: 'copy', label: `Copies: ${COPY_FILTER_OPTIONS.find((o) => o.value === copy)!.label}` })
  }
  const statuses = parseRecordStatusFilter({ estatus: f.estatus, includeInactive: f.includeInactive })
  if (statuses) chips.push({ param: 'estatus', label: statusChipLabel(statuses) })
  if (f.type) chips.push({ param: 'type', label: `Document: ${f.typeLabel || 'selected type'}` })
  const age = LAPSED_AGE_OPTIONS.find((o) => o.value === f.age)
  if (age) chips.push({ param: 'age', label: age.label })
  return chips
}

/**
 * Apply filter overrides to a URLSearchParams in place. A null/empty override
 * removes the param. Every pagination cursor resets unless the caller set it
 * explicitly. Writing `guard` also drops the legacy `remp` alias so the two
 * can never hold different ids at once.
 */
export function applyFilterOverrides(
  sp: URLSearchParams,
  overrides: Record<string, string | null>,
): void {
  for (const p of PAGE_PARAMS) {
    if (!(p in overrides)) sp.delete(p)
  }
  if ('guard' in overrides) sp.delete('remp')
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null || v === '') sp.delete(k)
    else sp.set(k, v)
  }
}

/**
 * The All-records list's calendar-only filters (`?docs=` / `?pending=0` / `?from=`, written by the Overview due-by-month links). They belong to
 * that one list: a tab link clears them so they never leak into another tab or survive a trip back through Overview.
 */
export const CALENDAR_ONLY_PARAMS = ['docs', 'pending', 'from'] as const

/** Overrides for a tab link: the caller's own, plus a clear of every calendar-only filter (the caller's explicit value wins). */
export function tabLinkOverrides(overrides: Record<string, string | null>): Record<string, string | null> {
  const clears: Record<string, string | null> = {}
  for (const p of CALENDAR_ONLY_PARAMS) clears[p] = null
  return { ...clears, ...overrides }
}
