// lib/doc201/license-offscreen.ts
//
// Pure rules for "licence changes made without the 201 screens" (doc201_license_changes rows whose writer = 'other'): the weekly
// counts on the admin Overview card (A5) and the wording of the weekly HR notice (A6). No React, no Supabase, no clock: the caller
// passes the PHT day. Week math goes through lib/datetime/pht (noon-UTC anchored; no parsed-day setUTC* here).
import {
  addDaysPHT, diffDaysPHT, formatDatePHT, formatTimestampDatePHT, mondayOfWeekPHT, phtDateOf, phtDayBoundsUtc,
} from '@/lib/datetime/pht'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { licenseChange } from './license-history'

/** Weeks the card shows: this PHT week plus the 7 before it. */
export const OFFSCREEN_WEEKS = 8
/** Changes listed under the weekly counts, and lines in the HR notice body. */
export const OFFSCREEN_LATEST = 10

export const OFFSCREEN_DIGEST_KIND = 'doc201.license_offscreen_digest'
/** The Overview card (section id in OverviewTab). */
export const OFFSCREEN_CARD_ANCHOR = 'license-offscreen'
export const OFFSCREEN_CARD_HREF = `/dashboard/admin/deployment/expiring-files?tab=overview#${OFFSCREEN_CARD_ANCHOR}`

/** Who sees the Overview card: the admin tier (an HR/admin audit signal; the log's own RLS audience is wider). */
export const canSeeOffScreenCard = (access: Pick<AdminAccess, 'isAdmin'> | null): boolean => !!access && access.isAdmin

/** One 'other' change, shaped from a doc201_license_changes row with its employee embed. Plain data. */
export type OffScreenChange = {
  id: string
  employeeId: string
  guardName: string
  guardCode: string | null
  /** timestamptz ISO. */
  changedAt: string
  oldExpiry: string | null
  newExpiry: string | null
}

export type OffScreenWeekStatus = 'tracked' | 'partial' | 'not_tracked'

export type OffScreenWeek = {
  /** Monday (PHT) of the week, YYYY-MM-DD. */
  weekStart: string
  /** Sunday (PHT) of the week, YYYY-MM-DD. */
  weekEnd: string
  isCurrent: boolean
  /** null for a week wholly before the tracking start: "not tracked", never 0. */
  count: number | null
  status: OffScreenWeekStatus
}

/** Shape one PostgREST row (embed `employees!employee_id(full_name, guard_code)`, an object or a one-item array). */
export function toOffScreenChange(r: Record<string, unknown>): OffScreenChange {
  const e = Array.isArray(r.employees) ? r.employees[0] : r.employees
  const emp = (e ?? {}) as { full_name?: string | null; guard_code?: string | null }
  return {
    id: String(r.id),
    employeeId: String(r.employee_id),
    guardName: emp.full_name?.trim() || 'Guard',
    guardCode: emp.guard_code?.trim() || null,
    changedAt: String(r.changed_at),
    oldExpiry: (r.old_expiry as string | null) ?? null,
    newExpiry: (r.new_expiry as string | null) ?? null,
  }
}

const startMs = (ymd: string): number => Date.parse(phtDayBoundsUtc(ymd).gteUtc)

/** Monday (PHT) of the oldest week the card shows. */
export const oldestOffScreenWeekStart = (todayPHT: string): string =>
  addDaysPHT(mondayOfWeekPHT(todayPHT), -7 * (OFFSCREEN_WEEKS - 1))

/** The last COMPLETED PHT week: [start, endExclusive) = Monday 00:00 PHT to the next Monday 00:00 PHT. */
export function lastCompletedWeek(todayPHT: string): { start: string; endExclusive: string } {
  const endExclusive = mondayOfWeekPHT(todayPHT)
  return { start: addDaysPHT(endExclusive, -7), endExclusive }
}

/**
 * The ISO week key ("2026-W46") of a PHT calendar date: the once-per-week claim key of the HR notice (doc201_digest_claims.window_key
 * accepts exactly this shape). ISO rule: the week belongs to the year of its Thursday.
 */
export function isoWeekKey(ymd: string): string {
  const thursday = addDaysPHT(mondayOfWeekPHT(ymd), 3)
  const year = thursday.slice(0, 4)
  const week = Math.floor(diffDaysPHT(`${year}-01-01`, thursday) / 7) + 1
  return `${year}-W${String(week).padStart(2, '0')}`
}

/**
 * Counts per PHT week (Monday 00:00 PHT start), THIS week first, `OFFSCREEN_WEEKS` weeks. Rows outside the window are ignored.
 * `trackingStart` is the earliest recorded_at of the log (the first moment it could see a write): a week wholly before it is
 * 'not_tracked' (count null, never 0), the week containing it is 'partial'. null = no start known (an empty log): every week
 * counts as tracked.
 */
export function weeklyOffScreenCounts(
  rows: ReadonlyArray<{ changedAt: string }>,
  todayPHT: string,
  trackingStart: string | null,
): OffScreenWeek[] {
  const thisMonday = mondayOfWeekPHT(todayPHT)
  const weekStarts = Array.from({ length: OFFSCREEN_WEEKS }, (_, i) => addDaysPHT(thisMonday, -7 * i))
  const counts = new Map<string, number>(weekStarts.map((w) => [w, 0]))
  for (const r of rows) {
    if (Number.isNaN(Date.parse(r.changedAt))) continue
    const w = mondayOfWeekPHT(phtDateOf(r.changedAt))
    if (counts.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1)
  }
  const trackMs = trackingStart ? Date.parse(trackingStart) : NaN
  return weekStarts.map((weekStart, i) => {
    const nextStart = addDaysPHT(weekStart, 7)
    let status: OffScreenWeekStatus = 'tracked'
    if (!Number.isNaN(trackMs)) {
      if (startMs(nextStart) <= trackMs) status = 'not_tracked'
      else if (startMs(weekStart) < trackMs) status = 'partial'
    }
    return {
      weekStart,
      weekEnd: addDaysPHT(weekStart, 6),
      isCurrent: i === 0,
      count: status === 'not_tracked' ? null : counts.get(weekStart) ?? 0,
      status,
    }
  })
}

// id is a bigint identity, sent as a string: compare by length then text so ids past 2^53 still order.
const idDesc = (a: string, b: string): number => (a.length !== b.length ? b.length - a.length : a < b ? 1 : a > b ? -1 : 0)

/** The latest `n` changes, newest first (changed_at desc, then id desc). Does not mutate the input. */
export function latestOffScreen(rows: ReadonlyArray<OffScreenChange>, n: number = OFFSCREEN_LATEST): OffScreenChange[] {
  return [...rows]
    .sort((a, b) => Date.parse(b.changedAt) - Date.parse(a.changedAt) || idDesc(a.id, b.id))
    .slice(0, n)
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function changeText(c: OffScreenChange): string {
  const ch = licenseChange(c.oldExpiry, c.newExpiry)
  switch (ch.kind) {
    case 'changed': return `${formatDatePHT(ch.from)} → ${formatDatePHT(ch.to)}`
    case 'set': return `set to ${formatDatePHT(ch.to)}`
    case 'cleared': return 'cleared'
    default: return 'no date change'
  }
}

/**
 * The weekly HR notice for the last completed week. null when there is nothing to say (the sender then sends nothing).
 * Title carries the count; the body lists up to `OFFSCREEN_LATEST` changes (guard name + code, old → new expiry, PHT date),
 * newest first, then "and N more".
 */
export function buildOffScreenDigest(
  rows: ReadonlyArray<OffScreenChange>,
  week: { start: string; endExclusive: string },
): { title: string; body: string; payload: Record<string, unknown> } | null {
  const n = rows.length
  if (n === 0) return null
  const shown = latestOffScreen(rows, OFFSCREEN_LATEST)
  const lines = [
    `Week of ${formatDatePHT(week.start)} to ${formatDatePHT(addDaysPHT(week.endExclusive, -1))} (Manila time).`,
    ...shown.map((c) => {
      const who = c.guardCode ? `${c.guardName} (${c.guardCode})` : c.guardName
      return `- ${who}: ${changeText(c)}, on ${formatTimestampDatePHT(c.changedAt)}`
    }),
  ]
  if (n > shown.length) lines.push(`and ${n - shown.length} more`)
  return {
    title: `${plural(n, 'licence change', 'licence changes')} made without the 201 screens last week`,
    body: lines.join('\n'),
    payload: { week: week.start, count: n },
  }
}
