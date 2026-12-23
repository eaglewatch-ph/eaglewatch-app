// lib/uir/coverage-scope.ts
//
// Pure helpers for the UIR pages that widen a covering SA / supervisor's READ to the sites they cover (the queue, the Approved
// page, the Compliance board, the AI filter, the No-UIR shortfall). The SELECT policies and invoker RPCs still decide every row
// (including its date); these only decide which covered detachments a read may ASK about, and which returned rows to label
// view-only. Never use for a write path: coverers read, they do not edit (owner decision 2026-11-14).
// One exception to "RLS still decides": a non-admin's shortfall RPCs run with the service role (lib/uir/shortfall-reader.ts), so the
// covered detachments and dates coveredReadGroups hands them are the only limit.
import type { SaAccess } from '@/lib/auth'
import type { CoverageWindow } from '@/lib/coverage-windows-core'
import { isUirInOwnRowScope } from '@/lib/uir/row-scope'
import { ZERO_UUID, type NoUirDayRow, type NoUirShortfallRow } from '@/lib/uir/queue-filters'
import { addDaysPHT } from '@/lib/datetime/pht'

/**
 * Detachments of THIS client the viewer covers on at least one day of [from, to] (inclusive PHT days; omit a side for an open end)
 * that are not already in their own scope. Admins never cover (they see everything already).
 *
 * `excludeWindowFinalDay`: for a duty-day report (the shortfall board). A guard's night shift on a window's LAST day files its UIRs
 * after midnight, past the window, where the coverage RLS no longer shows them, so that day would read as a miss that is not
 * confirmed: leave the window's final day out (R1-B3, until the night-tail RLS lands in a later DB change).
 */
export function coveredDetachmentIdsForClient(
  windows: readonly CoverageWindow[],
  opts: { clientDetachmentIds: readonly string[]; ownDetachmentIds: readonly string[]; from?: string; to?: string; excludeWindowFinalDay?: boolean },
): string[] {
  const inClient = new Set(opts.clientDetachmentIds)
  const own = new Set(opts.ownDetachmentIds)
  const out = new Set<string>()
  for (const w of windows) {
    if (opts.to && w.from > opts.to) continue
    const until = opts.excludeWindowFinalDay ? addDaysPHT(w.until, -1) : w.until
    if (opts.from && until < opts.from) continue
    if (w.from > until) continue
    if (inClient.has(w.detachmentId) && !own.has(w.detachmentId)) out.add(w.detachmentId)
  }
  return [...out]
}

/** Adds the covered detachments to a `buildSaScopeOr` / `buildScopeOr` `.or()` string (unchanged when there are none). */
export function scopeOrWithCovered(scopeOr: string, coveredDetachmentIds: readonly string[]): string {
  if (coveredDetachmentIds.length === 0) return scopeOr
  const arm = `detachment_id.in.(${coveredDetachmentIds.join(',')})`
  return scopeOr === `store_id.eq.${ZERO_UUID}` ? arm : `${scopeOr},${arm}`
}

/**
 * A row is view-only when the viewer reads it ONLY through a coverage window: outside their own row scope (isUirInOwnRowScope)
 * and at a detachment they cover. Server-computed; never the gate (the write actions keep assertSaUirAccess).
 */
export function isCoveredViewOnly(
  access: SaAccess,
  coveredDetachmentIds: ReadonlySet<string>,
  row: { store_id?: string | null; detachment_id?: string | null },
): boolean {
  if (access.isAdmin || !row.detachment_id) return false
  return coveredDetachmentIds.has(row.detachment_id) && !isUirInOwnRowScope(access, row.store_id, row.detachment_id)
}

/**
 * The reads a covered-site shortfall report over the PERIOD [from, to] must make: DISJOINT date segments, each holding the covered
 * detachments readable on every day of it. A site's readable days are its windows' days inside the period MINUS each window's final
 * day (the night shift's UIRs land past the window, where RLS hides them: not a confirmed miss, R1-B3). The report RPC aggregates
 * only inside the span it is given, so the same guard's partial aggregates from separate segments are summed
 * (mergeCoveredShortfall) and no day may sit in two segments (two windows, or overlapping windows, on one site: R1-B1).
 */
export function coveredReadGroups(
  windows: readonly CoverageWindow[],
  coveredDetachmentIds: readonly string[],
  from: string,
  to: string,
): Array<{ detachmentIds: string[]; from: string; to: string }> {
  const wanted = new Set(coveredDetachmentIds)
  // Per site, windows that overlap or touch are ONE stretch of coverage: only its true last day has its night tail outside it.
  const stretches: Array<{ id: string; from: string; until: string }> = []
  const bySite = new Map<string, CoverageWindow[]>()
  for (const w of windows) if (wanted.has(w.detachmentId)) bySite.set(w.detachmentId, [...(bySite.get(w.detachmentId) ?? []), w])
  for (const [id, ws] of bySite) {
    let cur: { id: string; from: string; until: string } | null = null
    for (const w of [...ws].sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0))) {
      if (cur && w.from <= addDaysPHT(cur.until, 1)) { if (w.until > cur.until) cur.until = w.until; continue }
      if (cur) stretches.push(cur)
      cur = { id, from: w.from, until: w.until }
    }
    if (cur) stretches.push(cur)
  }
  const spans: Array<{ id: string; lo: string; hi: string }> = []
  for (const w of stretches) {
    if (w.from > to || w.until < from) continue
    const lo = w.from > from ? w.from : from
    const lastDay = addDaysPHT(w.until, -1)
    const hi = lastDay < to ? lastDay : to
    if (lo <= hi) spans.push({ id: w.id, lo, hi })
  }
  const edges = [...new Set(spans.flatMap((s) => [s.lo, addDaysPHT(s.hi, 1)]))].sort()
  const out: Array<{ detachmentIds: string[]; from: string; to: string }> = []
  for (let i = 0; i + 1 < edges.length; i++) {
    const segFrom = edges[i]
    const ids = [...new Set(spans.filter((s) => s.lo <= segFrom && s.hi >= segFrom).map((s) => s.id))].sort()
    if (ids.length === 0) continue
    const segTo = addDaysPHT(edges[i + 1], -1)
    const prev = out[out.length - 1]
    if (prev && addDaysPHT(prev.to, 1) === segFrom && prev.detachmentIds.join('|') === ids.join('|')) prev.to = segTo
    else out.push({ detachmentIds: ids, from: segFrom, to: segTo })
  }
  return out
}

/**
 * Folds the covered-site reads (one result set per disjoint segment) into one row per guard: the days are summed (each segment saw
 * different days), the latest last_missed row wins with its own site fields. Every row is view-only.
 */
export function mergeCoveredShortfall(results: ReadonlyArray<readonly NoUirShortfallRow[]>): NoUirShortfallRow[] {
  const byGuard = new Map<string, NoUirShortfallRow>()
  for (const r of results.flat()) {
    const cur = byGuard.get(r.guard_id)
    if (!cur) { byGuard.set(r.guard_id, { ...r, view_only: true }); continue }
    const latest = r.last_missed_date > cur.last_missed_date ? r : cur
    byGuard.set(r.guard_id, {
      ...latest,
      zero_days: cur.zero_days + r.zero_days,
      one_days: cur.one_days + r.one_days,
      view_only: true,
    })
  }
  return [...byGuard.values()]
}

/** Folds the by-day reads (the own read and each covered segment) into one row per day: the counts are summed, days ascending. */
export function mergeShortfallByDay(results: ReadonlyArray<readonly NoUirDayRow[]>): NoUirDayRow[] {
  const byDay = new Map<string, NoUirDayRow>()
  for (const r of results.flat()) {
    const cur = byDay.get(r.report_date)
    byDay.set(r.report_date, cur
      ? { report_date: r.report_date, duty_guards: cur.duty_guards + r.duty_guards, zero_guards: cur.zero_guards + r.zero_guards, one_guards: cur.one_guards + r.one_guards }
      : { ...r })
  }
  return [...byDay.values()].sort((a, b) => (a.report_date < b.report_date ? -1 : a.report_date > b.report_date ? 1 : 0))
}
