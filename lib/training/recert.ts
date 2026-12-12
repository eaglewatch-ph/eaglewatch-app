// lib/training/recert.ts
// Pure, EDGE-SAFE re-certification helpers. NO `server-only`, no node/next imports —
// later phases (the gate/middleware) reuse these.
import type { RecertState, LessonType } from '@/types/training'

export const DUE_SOON_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000

/** completedAt + (value × unit), as an ISO string. Months use calendar arithmetic
 *  (JS Date month rollover: Jan 31 + 1mo → Mar 3). */
export function effectiveDueAt(completedAt: string, value: number, unit: 'months' | 'days'): string {
  const base = new Date(completedAt)
  if (unit === 'days') return new Date(base.getTime() + value * DAY_MS).toISOString()
  const d = new Date(base.getTime())
  // date-math-ok: shifts a timestamp instant by calendar months, not a YYYY-MM-DD day
  d.setUTCMonth(d.getUTCMonth() + value)
  return d.toISOString()
}

/** none when no due date; else overdue / due_soon (within `dueSoonDays`) / up_to_date.
 *  `dueSoonDays` defaults to the DUE_SOON_DAYS constant (14) so every legacy caller keeps
 *  its behavior; the recert sweep + portal badge + admin lenses pass the owner-tunable
 *  `training.refresher_due_soon_days` app-setting so they all agree on the window. */
export function recertState(dueAt: string | null, now: number, dueSoonDays: number = DUE_SOON_DAYS): RecertState {
  if (!dueAt) return 'none'
  const due = Date.parse(dueAt)
  if (Number.isNaN(due)) return 'none'
  if (now > due) return 'overdue'
  if (due - now <= dueSoonDays * DAY_MS) return 'due_soon'
  return 'up_to_date'
}

/** Cycle-scoped exam pass: any passing attempt is enough when there is no current
 *  cycle (legacy/never-reopened); otherwise the pass must be at/after the cycle start.
 *  Comparison is lexicographic and assumes UTC Z-suffixed ISO timestamps (as produced by
 *  DB timestamptz JSON serialization and Date.toISOString()). */
export function examPassedInCurrentCycle(
  passedSubmittedAts: (string | null)[],
  cycleStartedAt: string | null,
): boolean {
  const stamps = passedSubmittedAts.filter((t): t is string => Boolean(t))
  if (stamps.length === 0) return false
  if (!cycleStartedAt) return true
  return stamps.some((t) => t >= cycleStartedAt)
}

/** Lessons to reset when reopening a module for the given scope:
 *  `full` → every non-acknowledgement lesson; `exam_only` → none. */
export function lessonIdsToResetForScope(
  lessons: { id: string; type: LessonType }[],
  scope: 'full' | 'exam_only',
): string[] {
  if (scope === 'exam_only') return []
  return lessons.filter((l) => l.type !== 'acknowledgement').map((l) => l.id)
}

/** Max of a list of UTC ISO timestamps (Z-suffix only; ignoring null/undefined), or null. */
export function latestTimestamp(times: (string | null | undefined)[]): string | null {
  let max: string | null = null
  for (const t of times) if (t && (max === null || t > max)) max = t
  return max
}

export const RECERT_DUE_SOON_TIER = 1
export const RECERT_OVERDUE_TIER = 2

/** Which refresher tier to fire now, or null. due_soon→1, overdue→2; each fires once per
 *  cycle (deduped against notifiedTiers). A cadence shortening that jumps straight to overdue
 *  fires tier 2 without a prior tier 1. */
export function nextRefresherTier(state: RecertState, notifiedTiers: number[]): number | null {
  const fired = new Set(notifiedTiers)
  if (state === 'overdue' && !fired.has(RECERT_OVERDUE_TIER)) return RECERT_OVERDUE_TIER
  if (state === 'due_soon' && !fired.has(RECERT_DUE_SOON_TIER)) return RECERT_DUE_SOON_TIER
  return null
}

/** Required-ack version gate: an acknowledgement satisfies its lesson only when its
 *  content_version equals the owning module's CURRENT version — so bumping
 *  training_modules.version (a content-update force-retake) invalidates prior signatures and
 *  forces a fresh sign. Lessons whose module version is unknown count (backward-compatible:
 *  legacy data is all version 1, so this is a no-op until a version bump happens). */
export function currentVersionAckLessonIds(
  acks: { lesson_id: string; content_version: number | null }[],
  moduleVersionByLesson: Map<string, number>,
): Set<string> {
  const out = new Set<string>()
  for (const a of acks) {
    const v = moduleVersionByLesson.get(a.lesson_id)
    if (v === undefined || a.content_version === v) out.add(a.lesson_id)
  }
  return out
}

/** Minimum % of guards up-to-date on ALL their recurring modules for a cohort
 *  (workforce / client / detachment / curriculum) to be considered compliant.
 *  Drives the analytics bullet-rate threshold bands + the 90% target marker
 *  (recert-analytics-config.ts) and the dashboard scorecard severity. Making it
 *  app_settings-configurable is a §F follow-up. */
export const RECERT_SLA_TARGET = 90
