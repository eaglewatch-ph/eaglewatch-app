// lib/movements/calendar.ts
//
// Pure helpers for the Guard Movement Calendar page (bar building, day-panel
// grouping, summary counts, types-URL-param codec). Client-safe: no server
// imports, no Supabase. Unit-tested in calendar.test.ts.

import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { addDaysPHT } from '@/lib/datetime/pht'
import { REQUIRES_END } from '@/lib/movements/payload'
import { employeeStatusDotClass } from '@/lib/employee-status-tone'
import type { CalendarBar } from '@/components/admin/queue-page/types'

/** Subset of the movement Row the calendar helpers need. */
export type CalendarMovementRow = {
  id: string
  guard_id: string
  guard_name: string
  movement_type: string
  effective_date: string
  expected_return: string | null
  detachment_name: string
}

/**
 * The Types popover checklist, grouped by category (spec §1). The flat union
 * must exactly equal Object.keys(MOVEMENT_LABEL) — enforced by a unit test so
 * a new movement type can't silently go missing from the filter.
 */
export const MOVEMENT_TYPE_GROUPS: ReadonlyArray<{ label: string; types: readonly string[] }> = [
  {
    label: 'Leaves',
    types: [
      'on_educational_leave', 'on_vacation_leave', 'on_paternity_leave',
      'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave',
      'on_emergency_leave', 'on_sick_leave',
    ],
  },
  { label: 'AWOL', types: ['awol_unverified', 'awol_notice_sent', 'awol_confirmed', 'awol_permanent'] },
  { label: 'Discipline', types: ['under_investigation', 'suspended'] },
  { label: 'Onboarding', types: ['new_guard', 'for_interview', 'for_ojt'] },
  { label: 'Separations', types: ['backout', 'resigned', 'dismissed', 'deceased'] },
  { label: 'Other', types: ['assignment_order', 'on_duty_borrowed', 'request_back_to_duty'] },
]

export const ALL_CALENDAR_TYPES: readonly string[] =
  MOVEMENT_TYPE_GROUPS.flatMap((g) => [...g.types])

// ── Date helpers (noon-UTC pattern — DOW/day stable in every runtime tz) ────

export function addDaysISO(iso: string, n: number): string {
  return addDaysPHT(iso, n)
}

/** Inclusive ISO day list start → end. [] when end < start; hard-capped at
 *  400 columns so a typo'd custom range can't hang the render. */
export function listDays(startIso: string, endIso: string): string[] {
  const out: string[] = []
  for (let d = startIso; d <= endIso; d = addDaysISO(d, 1)) {
    out.push(d)
    if (out.length >= 400) break
  }
  return out
}

/** "Jul 8" — date-only, anchored to noon UTC (lint:tz-safe). */
export function fmtShortDate(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}

/** "Wed, Jul 8" — day-panel heading. */
export function fmtLongDate(iso: string): string {
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}

// ── Grid bars ────────────────────────────────────────────────────────────────

/**
 * Movements → CalendarGrid bars, clamped to the visible window.
 * Duration bars only for REQUIRES_END types with a sane expected_return;
 * everything else (AO, AWOL, terminal, RBTD, onboarding, null returns)
 * renders single-day. Single-day bars get priority 1 so a start marker stays
 * visible on top of an ongoing multi-day bar on the same guard row.
 */
export function buildCalendarBars(
  rows: CalendarMovementRow[],
  windowStart: string,
  windowEnd: string,
): CalendarBar[] {
  const bars: CalendarBar[] = []
  for (const r of rows) {
    const isDuration =
      REQUIRES_END.has(r.movement_type) &&
      !!r.expected_return &&
      r.expected_return >= r.effective_date
    const rawEnd = isDuration ? (r.expected_return as string) : r.effective_date
    if (r.effective_date > windowEnd || rawEnd < windowStart) continue
    const label = MOVEMENT_LABEL[r.movement_type] ?? r.movement_type
    bars.push({
      rowId: r.guard_id,
      startIso: r.effective_date < windowStart ? windowStart : r.effective_date,
      endIso: rawEnd > windowEnd ? windowEnd : rawEnd,
      label,
      toneClass: employeeStatusDotClass(r.movement_type),
      priority: isDuration ? 0 : 1,
      tooltip: `${r.guard_name} · ${label} · ${fmtShortDate(r.effective_date)}${
        isDuration ? ` → ${fmtShortDate(r.expected_return as string)}` : ''
      }`,
    })
  }
  return bars
}

// ── Day panel grouping ───────────────────────────────────────────────────────

/**
 * Split the filtered rows for one selected day into "Starts this day"
 * (effective_date = day) and "Ongoing" (multi-day movement spanning the day,
 * duration types only). Both sorted by guard name.
 */
export function groupDayMovements<
  T extends { effective_date: string; expected_return: string | null; movement_type: string; guard_name: string },
>(rows: T[], dayIso: string): { starts: T[]; ongoing: T[] } {
  const byName = (a: T, b: T) => a.guard_name.localeCompare(b.guard_name)
  const starts = rows.filter((r) => r.effective_date === dayIso).sort(byName)
  const ongoing = rows
    .filter(
      (r) =>
        r.effective_date < dayIso &&
        REQUIRES_END.has(r.movement_type) &&
        !!r.expected_return &&
        r.expected_return >= dayIso,
    )
    .sort(byName)
  return { starts, ongoing }
}

// ── Summary strip ────────────────────────────────────────────────────────────

export function summarizeMovements(rows: Array<{ movement_type: string }>): {
  total: number
  top: Array<{ type: string; label: string; count: number }>
} {
  const counts = new Map<string, number>()
  for (const r of rows) counts.set(r.movement_type, (counts.get(r.movement_type) ?? 0) + 1)
  const top = Array.from(counts.entries())
    .map(([type, count]) => ({ type, label: MOVEMENT_LABEL[type] ?? type, count }))
    // Tie-break is a plain codepoint compare, NOT localeCompare — locale-aware
    // comparison orders "AWOL (Unverified)" after "Assignment Order", which
    // flips the deterministic order the unit tests pin down.
    .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
    .slice(0, 3)
  return { total: rows.length, top }
}

/** Per-day count of movements STARTING that day (drives header badges). */
export function countStartsPerDay(rows: Array<{ effective_date: string }>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.effective_date] = (out[r.effective_date] ?? 0) + 1
  return out
}

// ── ?types= codec (encodes the OFF set — compact when most types are on) ────

/** null = omit the param (off-set equals the default). 'none' = nothing off. */
export function encodeTypesParam(
  offTypes: Iterable<string>,
  defaultOff: readonly string[],
): string | null {
  const off = Array.from(new Set(offTypes)).sort()
  const def = [...defaultOff].sort()
  if (off.length === def.length && off.every((t, i) => t === def[i])) return null
  if (off.length === 0) return 'none'
  return off.join(',')
}

export function decodeTypesParam(
  param: string | undefined,
  defaultOff: readonly string[],
): Set<string> {
  if (!param) return new Set(defaultOff)
  if (param === 'none') return new Set()
  const known = new Set(ALL_CALENDAR_TYPES)
  return new Set(param.split(',').filter((t) => known.has(t)))
}
