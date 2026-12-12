// lib/doc201/backlog-target.ts
// Pure resolver + distance math for the owner-set 201 targets rendered on the
// Overview "Expired documents — monthly history" section.
//
// TWO targets now, one mechanism. PR 2 shipped the backlog target; §3e item 1
// adds the expiring-soon sibling. The module is KEYED rather than cloned —
// a second copy would be two places to fix the month-parsing rule.
//
//   doc201.backlog_target.value   — integer, the expired backlog to get down to
//   doc201.backlog_target.month   — 'YYYY-MM', the month to hit it by
//   doc201.expiring_target.value  — integer, the ≤30d wave to get down to
//   doc201.expiring_target.month  — 'YYYY-MM'
//
// Value and month are deliberately separate app_settings rows rather than one
// JSON blob, so the owner's number is greppable in the settings table and a
// malformed month can never take the number down with it.
//
// The two measure DIFFERENT POPULATIONS and point in different directions in
// time: `backlog` is a TRAILING count of documents already lapsed, `expiring`
// is a LEADING count of documents due within 30 days. They are rendered as two
// visually distinct reference lines with a legend precisely so the chart cannot
// be read as one series that jumps.
//
// No Supabase, no clock, no React — the reader (backlog-target-server.ts), the
// write actions and the section all resolve identically through here.
// Vitest-covered, matching the expired-history.ts sibling pattern.

/** Which target. Used as the app_settings key infix and as the discriminator
 *  everywhere downstream. */
export type Doc201TargetKind = 'backlog' | 'expiring'

export const DOC201_TARGET_KINDS: readonly Doc201TargetKind[] = ['backlog', 'expiring']

export const DOC201_TARGET_KEYS: Record<Doc201TargetKind, { value: string; month: string }> = {
  backlog: { value: 'doc201.backlog_target.value', month: 'doc201.backlog_target.month' },
  expiring: { value: 'doc201.expiring_target.value', month: 'doc201.expiring_target.month' },
}

/** Back-compat alias — the backlog pair, which is what most callers mean.
 *  Kept so a `.in(Object.values(...))` read at a call site still reads. */
export const DOC201_BACKLOG_TARGET_KEYS = DOC201_TARGET_KEYS.backlog

/** Every app_settings key this module owns — the reader's `.in()` list. */
export function allDoc201TargetKeys(): string[] {
  return DOC201_TARGET_KINDS.flatMap((k) => [DOC201_TARGET_KEYS[k].value, DOC201_TARGET_KEYS[k].month])
}

/** Bounds on the stored number. The backlog has run 3,957 → 6,205 this year,
 *  so anything above this is a typo (an extra digit) rather than an ambition,
 *  and a negative backlog is not a thing. */
export const DOC201_BACKLOG_TARGET_MAX = 100_000

/** Copy that has to agree across the chip, the popover, the table row and the
 *  CSV label — kept here so the four cannot describe the same number
 *  differently. */
export const DOC201_TARGET_COPY: Record<Doc201TargetKind, {
  /** Chip / row label. */
  label: string
  /** Chip text when nothing is set yet. */
  empty: string
  /** One line in the popover saying what the number means. */
  blurb: string
  /** What the distance is measured against, for the "N still to clear" line. */
  measures: string
}> = {
  backlog: {
    label: 'Backlog target',
    empty: 'Set backlog target',
    blurb: 'The expired-document backlog to get down to, and the month to hit it by. Draws a goal line on the trend and a Target row on the table.',
    measures: 'expired documents',
  },
  expiring: {
    label: 'Expiring ≤30d target',
    empty: 'Set expiring target',
    blurb: 'The size of the ≤30-day wave to get down to. This is the LEADING number — it decides whether next month\'s Change row can be green at all.',
    measures: 'documents due within 30 days',
  },
}

export interface Doc201BacklogTarget {
  /** Which target this is. */
  kind: Doc201TargetKind
  /** Figure the owner is aiming to reach. Integer, 0..MAX. */
  value: number
  /** 'YYYY-MM' to reach it by. */
  month: string
}

/** True for a well-formed 'YYYY-MM' in a plausible calendar range. Month keys
 *  are compared as STRINGS throughout this module (they sort correctly), so no
 *  Date is ever constructed and there is no timezone exposure. */
export function isMonthKey(raw: string | null | undefined): boolean {
  if (!raw || !/^\d{4}-\d{2}$/.test(raw)) return false
  const year = Number(raw.slice(0, 4))
  const month = Number(raw.slice(5, 7))
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12
}

/** Parse the owner's typed value. Returns null for anything that is not a
 *  whole number inside the bounds — the caller turns that into a form error
 *  rather than silently storing a clamped number the owner did not choose
 *  (this is the one setting whose whole point is that it is THEIR figure). */
export function parseTargetValue(raw: string | number | null | undefined): number | null {
  if (raw == null || raw === '') return null
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(/,/g, ''))
  if (!Number.isInteger(n) || n < 0 || n > DOC201_BACKLOG_TARGET_MAX) return null
  return n
}

/** Narrow an untrusted string to a target kind. */
export function parseTargetKind(raw: unknown): Doc201TargetKind | null {
  return DOC201_TARGET_KINDS.includes(raw as Doc201TargetKind) ? (raw as Doc201TargetKind) : null
}

/** Resolve ONE target from raw app_settings rows. Returns null when either row
 *  is absent or malformed — a half-set target is no target, because the Target
 *  row has to say both "what" and "by when" to mean anything. */
export function resolveBacklogTarget(
  rows: { key: string; value: string | null }[] | null | undefined,
  kind: Doc201TargetKind = 'backlog',
): Doc201BacklogTarget | null {
  const map = Object.fromEntries((rows ?? []).map((r) => [r.key, r.value]))
  const keys = DOC201_TARGET_KEYS[kind]
  const value = parseTargetValue(map[keys.value])
  const month = map[keys.month]
  if (value == null || !isMonthKey(month)) return null
  return { kind, value, month: month as string }
}

export type Doc201Targets = Record<Doc201TargetKind, Doc201BacklogTarget | null>

/** Resolve BOTH targets from one app_settings read. */
export function resolveDoc201Targets(
  rows: { key: string; value: string | null }[] | null | undefined,
): Doc201Targets {
  return {
    backlog: resolveBacklogTarget(rows, 'backlog'),
    expiring: resolveBacklogTarget(rows, 'expiring'),
  }
}

export const NO_DOC201_TARGETS: Doc201Targets = { backlog: null, expiring: null }

export interface BacklogTargetStatus {
  target: Doc201BacklogTarget
  /** Latest month in the series, 'YYYY-MM'. */
  latestMonth: string
  /** Measured figure in `latestMonth`. */
  latest: number
  /** `latest - target.value`. Positive = still above target (the gap left to
   *  close); negative = below it; 0 = exactly on it. */
  gap: number
  /** True once the latest month is at or past the target month. Purely a
   *  string comparison on 'YYYY-MM' keys. */
  due: boolean
  /** met — at or under target. overdue — target month reached (or passed) and
   *  still above. tracking — target month still ahead and still above. */
  state: 'met' | 'overdue' | 'tracking'
}

/** Fold the target against the latest point of the history series. Returns
 *  null when there is no target or no series to measure it against. */
export function backlogTargetStatus(
  target: Doc201BacklogTarget | null,
  months: readonly string[],
  totals: readonly number[],
): BacklogTargetStatus | null {
  if (!target || months.length === 0 || totals.length !== months.length) return null
  const i = months.length - 1
  return foldTargetAgainst(target, months[i], totals[i])
}

/**
 * Fold a target against a single measured figure and the month it belongs to.
 *
 * The expiring target has no monthly series — it is a snapshot of the ≤30-day
 * wave as of today — so it cannot go through `backlogTargetStatus`. Both paths
 * end here so "met / overdue / tracking" can never be decided two ways.
 */
export function foldTargetAgainst(
  target: Doc201BacklogTarget | null,
  latestMonth: string,
  latest: number,
): BacklogTargetStatus | null {
  if (!target) return null
  const gap = latest - target.value
  const due = latestMonth >= target.month
  const state: BacklogTargetStatus['state'] = gap <= 0 ? 'met' : due ? 'overdue' : 'tracking'
  return { target, latestMonth, latest, gap, due, state }
}
