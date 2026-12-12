// lib/soundoff/sa-duty-timeline.ts
//
// Pure rules over one SA's sound-off timeline (sa_soundoffs, live rows only),
// shared by the delete warnings, the "merge split duty" admin action and the
// quick-restart confirm. Pairing matches the Sound-off dashboard
// ((tabs)/page.tsx) and findOpenSaStart: a Start owns the first End after it,
// unless another Start comes first; Day-Off rows are skipped.
//
// Why these exist (2026-10-07, JO Ruperto): an SA who could not find the
// inspection form filed End then Start 25 s apart, later deleted that End and
// filed a new one — leaving his morning Start with no End and his day split
// into two duties. Nothing warned him at any of the three steps.

import { minutesSinceStart } from './micro-shift'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type TimelineEntry = { id: string; type: string; submitted_at: string }

/** A Start filed this soon after the previous duty's End is asked to confirm. */
export const QUICK_RESTART_CONFIRM_MINUTES = 15
/** A duty that started this soon after the previous End can be merged back. */
export const MERGE_MAX_GAP_MINUTES = 60
/** An open duty can absorb the next one only if it started within this many hours. */
export const MERGE_MAX_OPEN_DUTY_HOURS = 24

/** Chronological order of two stored instants. PostgREST returns timestamptz
 *  with 0-6 fractional digits ("…:31+00:00" vs "…:31.26803+00:00"), so the
 *  strings do not sort as text; compare milliseconds, then the microsecond
 *  digits Date drops. NaN (unparseable) sorts last. */
export function compareInstants(a: string, b: string): number {
  const ma = Date.parse(a)
  const mb = Date.parse(b)
  if (Number.isNaN(ma) || Number.isNaN(mb)) return Number.isNaN(ma) ? (Number.isNaN(mb) ? 0 : 1) : -1
  if (ma !== mb) return ma - mb
  return micros(a) - micros(b)
}
function micros(iso: string): number {
  const frac = /\.(\d+)/.exec(iso)?.[1] ?? ''
  return Number(frac.padEnd(6, '0').slice(3, 6))
}

function sorted(timeline: readonly TimelineEntry[]): TimelineEntry[] {
  // id tiebreak, as the dashboard's fetchAllRows read orders (submitted_at, id).
  return [...timeline].sort((a, b) => compareInstants(a.submitted_at, b.submitted_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** startId → the End that closes it (or null), using the dashboard's rule. */
export function pairStartsToEnds(timeline: readonly TimelineEntry[]): Map<string, TimelineEntry | null> {
  const rows = sorted(timeline)
  const out = new Map<string, TimelineEntry | null>()
  rows.forEach((row, i) => {
    if (row.type !== 'start') return
    let end: TimelineEntry | null = null
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j].type === 'start') break
      if (rows[j].type === 'end') { end = rows[j]; break }
    }
    out.set(row.id, end)
  })
  return out
}

/** True when a Start filed at `nowMs` comes within the confirm window of `endIso`. */
export function isQuickRestart(endIso: string, nowMs: number, thresholdMinutes = QUICK_RESTART_CONFIRM_MINUTES): boolean {
  const minutes = minutesSinceStart(endIso, nowMs)
  if (Number.isNaN(minutes)) return false
  return minutes < thresholdMinutes
}

export type DeleteImpact =
  /** Deleting this End leaves its Start with no End. */
  | { kind: 'reopens_duty'; start: TimelineEntry }
  /** Deleting this End hands its Start a LATER End (an extra End already sits after it). */
  | { kind: 'end_moves'; start: TimelineEntry; newEnd: TimelineEntry }
  /** Deleting this Start moves its End onto the earlier, still-open duty. */
  | { kind: 'end_joins_previous'; end: TimelineEntry; previousStart: TimelineEntry }
  /** Deleting this Start leaves its End belonging to no duty. */
  | { kind: 'end_orphaned'; end: TimelineEntry }

/** What deleting `id` does to the duty pairing — null when nothing else changes. */
export function deleteImpact(timeline: readonly TimelineEntry[], id: string): DeleteImpact | null {
  const target = timeline.find((e) => e.id === id)
  if (!target || (target.type !== 'start' && target.type !== 'end')) return null
  const before = pairStartsToEnds(timeline)
  const after = pairStartsToEnds(timeline.filter((e) => e.id !== id))

  if (target.type === 'end') {
    for (const [startId, end] of before) {
      if (end?.id !== id) continue
      const start = timeline.find((e) => e.id === startId)!
      const newEnd = after.get(startId) ?? null
      return newEnd ? { kind: 'end_moves', start, newEnd } : { kind: 'reopens_duty', start }
    }
    return null
  }

  const end = before.get(id) ?? null
  if (!end) return null
  for (const [startId, e] of after) {
    if (e?.id === end.id && before.get(startId) == null) {
      return { kind: 'end_joins_previous', end, previousStart: timeline.find((x) => x.id === startId)! }
    }
  }
  return { kind: 'end_orphaned', end }
}

export type MergePlan =
  | {
      ok: true
      /** Rows the merge moves to Trash: this Start, and the End between the two duties (if any). */
      deleteIds: string[]
      previousStart: TimelineEntry
      /** The End that closed the previous duty and is removed (null when it had none). */
      previousEnd: TimelineEntry | null
      /** The End the merged duty finishes with (this duty's End; null if still open). */
      mergedEnd: TimelineEntry | null
    }
  | { ok: false; reason: string }

/**
 * Plan merging the duty that starts at `startId` back into the duty before it.
 * Mergeable when the previous duty is still open (Start → Start), or when it
 * ended at most `maxGapMinutes` before this Start (End → Start restart). The
 * merged duty runs from the previous Start to this duty's End.
 */
export function planDutyMerge(
  timeline: readonly TimelineEntry[],
  startId: string,
  maxGapMinutes = MERGE_MAX_GAP_MINUTES,
): MergePlan {
  const rows = sorted(timeline)
  const idx = rows.findIndex((e) => e.id === startId)
  if (idx < 0 || rows[idx].type !== 'start') return { ok: false, reason: 'Only a Start of Duty can be merged.' }
  const start = rows[idx]
  const prev = idx > 0 ? rows[idx - 1] : null
  if (!prev) return { ok: false, reason: 'There is no earlier duty to merge into.' }
  if (prev.type === 'day_off') return { ok: false, reason: 'A Day-Off sits between the two duties.' }
  const mergedEnd = pairStartsToEnds(rows).get(start.id) ?? null

  if (prev.type === 'start') {
    // A Start left open for days is a forgotten End, not one duty: merging it
    // would book the whole gap as worked time.
    const openMs = new Date(start.submitted_at).getTime() - new Date(prev.submitted_at).getTime()
    if (Number.isNaN(openMs) || openMs > MERGE_MAX_OPEN_DUTY_HOURS * 3_600_000) {
      return { ok: false, reason: `The earlier duty started more than ${MERGE_MAX_OPEN_DUTY_HOURS} hours before this one.` }
    }
    return { ok: true, deleteIds: [start.id], previousStart: prev, previousEnd: null, mergedEnd }
  }
  // prev is an End: it must be the End that closes the duty right before.
  const prevStartIdx = idx - 2
  const prevStart = prevStartIdx >= 0 ? rows[prevStartIdx] : null
  if (!prevStart || prevStart.type !== 'start') {
    return { ok: false, reason: 'The End of Duty before this Start does not close a duty.' }
  }
  // Exact milliseconds, not floored minutes: 60 min 54 s is over a 60-minute limit.
  const gapMs = new Date(start.submitted_at).getTime() - new Date(prev.submitted_at).getTime()
  if (Number.isNaN(gapMs) || gapMs > maxGapMinutes * 60_000) {
    return { ok: false, reason: `The previous duty ended more than ${maxGapMinutes} minutes before this one started.` }
  }
  return { ok: true, deleteIds: [prev.id, start.id], previousStart: prevStart, previousEnd: prev, mergedEnd }
}

/**
 * The instant set T of a merge: every instant that decides WHICH payroll periods the merge touches. It is the
 * submitted_at of EVERY row the merge moves to Trash (the current Start too: a MergePlan carries it only inside
 * `deleteIds`), plus the previous Start, the removed End and the End the merged duty finishes with. De-duplicated
 * by instant, oldest first, original strings kept (PostgREST microseconds survive). The guarded Trash RPC unions the
 * deleted rows' instants into whatever it is given, so caller and RPC always pick the same windows; a T that left
 * one out would make a valid merge near a period cut-off answer 'conflict' forever.
 */
export function mergeInstants(plan: Extract<MergePlan, { ok: true }>, timeline: readonly TimelineEntry[]): string[] {
  const byId = new Map(timeline.map((e) => [e.id, e]))
  const all: string[] = []
  for (const id of plan.deleteIds) {
    const row = byId.get(id)
    if (row) all.push(row.submitted_at)
  }
  all.push(plan.previousStart.submitted_at)
  if (plan.previousEnd) all.push(plan.previousEnd.submitted_at)
  if (plan.mergedEnd) all.push(plan.mergedEnd.submitted_at)
  const seen = new Set<number>()
  return all
    .filter((t) => {
      const ms = Date.parse(t)
      if (!Number.isFinite(ms) || seen.has(ms)) return false
      seen.add(ms)
      return true
    })
    .sort(compareInstants)
}

/** One sentence for a delete confirm, saying what else the delete changes. */
export function deleteImpactMessage(impact: DeleteImpact): string {
  const at = (e: TimelineEntry) => formatPhtDateTime(e.submitted_at, 'medium')
  switch (impact.kind) {
    case 'reopens_duty':
      return `This End of Duty closes the duty started ${at(impact.start)}. Deleting it leaves that duty open — it shows “No end submitted” until another End of Duty is filed.`
    case 'end_moves':
      return `The duty started ${at(impact.start)} will then end at ${at(impact.newEnd)} instead.`
    case 'end_joins_previous':
      return `Its End of Duty (${at(impact.end)}) will then close the earlier duty started ${at(impact.previousStart)}, making the two one duty.`
    case 'end_orphaned':
      return `Its End of Duty (${at(impact.end)}) will then belong to no duty.`
  }
}

/**
 * What a bulk delete of `ids` does to the duties: pairing is recomputed per SA
 * with the whole selection removed, so deleting an End AND the Start after it
 * (a split duty) reads as a merge, not as a duty left open.
 * - reopened: a kept Start that had an End and now has none
 * - joined:   a kept Start that ends with a different End than before
 * - detached: a kept End that closed a duty and now closes none
 */
export function bulkDeleteWarnings(
  ids: ReadonlySet<string>,
  entries: readonly (TimelineEntry & { sa_id: string })[],
): { reopened: number; joined: number; detached: number } {
  const bySa = new Map<string, TimelineEntry[]>()
  for (const e of entries) {
    const list = bySa.get(e.sa_id) ?? []
    list.push(e)
    bySa.set(e.sa_id, list)
  }
  let reopened = 0
  let joined = 0
  let detached = 0
  for (const list of bySa.values()) {
    if (!list.some((e) => ids.has(e.id))) continue
    const before = pairStartsToEnds(list)
    const after = pairStartsToEnds(list.filter((e) => !ids.has(e.id)))
    for (const [startId, endAfter] of after) {
      const endBefore = before.get(startId) ?? null
      if (endBefore && !endAfter) reopened++
      else if (endAfter && endBefore?.id !== endAfter.id) joined++
    }
    const closingBefore = new Set([...before.values()].filter(Boolean).map((e) => e!.id))
    const closingAfter = new Set([...after.values()].filter(Boolean).map((e) => e!.id))
    for (const id of closingBefore) if (!ids.has(id) && !closingAfter.has(id)) detached++
  }
  return { reopened, joined, detached }
}

/** The confirm text for an admin merge: what the duty becomes and what goes to Trash. */
export function mergeSummary(plan: Extract<MergePlan, { ok: true }>, startIso: string): string {
  const at = (iso: string) => formatPhtDateTime(iso, 'medium')
  const until = plan.mergedEnd ? `to ${at(plan.mergedEnd.submitted_at)}` : 'until its End of Duty is filed'
  const trashed = plan.previousEnd
    ? `the End of Duty at ${at(plan.previousEnd.submitted_at)} and this Start of Duty (${at(startIso)})`
    : `this Start of Duty (${at(startIso)})`
  return `One duty will run from ${at(plan.previousStart.submitted_at)} ${until}. This moves ${trashed} to Trash — a super-admin can restore them from Reports Trash.`
}
