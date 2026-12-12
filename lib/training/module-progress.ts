// lib/training/module-progress.ts
//
// PURE per-(employee, module) completion derivation for the HR Training
// Dashboard's module chips + per-guard module checklist. No I/O, no
// `server-only` — the loader does the fetching and hands flat rows in.
//
// ---------------------------------------------------------------------------
// Why this mirrors the VIEW and not lib/training/completion.ts
// ---------------------------------------------------------------------------
// The dashboard row already prints "3/6 modules" from
// `v_training_required_complete`, whose `per_emp_mod_calc` CTE derives module
// completeness from raw STEP COUNTS: every lesson of the module, plus each
// signature-requiring acknowledgement lesson, plus one flag for "module has an
// exam". `lib/training/completion.ts` instead goes through
// `computeCurriculumProgress`, which adds recert cycle + content-version
// scoping the view has no notion of.
//
// Deriving the checklist from the richer source would let the ✓ count in the
// expanded panel disagree with the "3/6 modules" printed on the very same row.
// So this module reproduces the view's arithmetic EXACTLY, including one
// deliberate quirk:
//
//   * A signature-acknowledgement lesson counts TWICE in `stepsTotal` (once as
//     a lesson, once as an ack) — and twice in `stepsDone`. Consistent on both
//     sides, so completeness still resolves correctly.
//
// Counting rules kept in lockstep with the view (migration
// 20260806120000_training_view_step_count_asymmetry.sql, which fixed the
// asymmetries that could make a FINISHED module report as unfinished):
//
//   - Acknowledgements are deduped per (employee, lesson). The table is UNIQUE
//     (employee_id, lesson_id, content_version), so re-acknowledging a lesson
//     after its content is updated writes a SECOND row — which must still count
//     as one satisfied step, not two.
//   - Completed lessons are deduped per (employee, lesson) too. That table is
//     already unique on those columns, so this is structural rather than
//     load-bearing — it just stops the arithmetic depending on an external
//     constraint.
//   - An exam contributes at most one step regardless of how many passing
//     attempts exist, and `hasExam` is capped at 1 by the caller for the same
//     reason (the two sides must be able to express the same maximum).
//
// With all three deduped, `stepsDone` can never exceed `stepsTotal`, so
// completeness uses `>=` — matching the view, and degrading to "completes
// slightly early" rather than "silently un-completes finished guards" if a
// future counting change reintroduces an overshoot.

import { latestTimestamp } from '@/lib/training/recert'

/** A published, required module of an active curriculum. */
export type TrainingModuleMeta = {
  id: string
  curriculumId: string
  title: string
  /** `training_modules.position` — checklist display order. */
  position: number
}

/** Step denominators for one module — mirrors the view's `mod_totals` CTE. */
export type ModuleStepTotals = {
  /** count of ALL lessons in the module */
  lessonsTotal: number
  /** count of signature-requiring acknowledgement lessons (counted a SECOND time) */
  acksTotal: number
  /** 1 when the module has at least one exam, else 0 */
  hasExam: number
}

/** One module's state for one guard. */
export type ModuleProgressEntry = {
  moduleId: string
  title: string
  complete: boolean
  /** Latest contributing timestamp when complete, else null. */
  completedAt: string | null
}

export type ModuleProgressInput = {
  /** Every employee that needs an entry — including guards with zero activity,
   *  who still need `complete: true` for any module whose stepsTotal is 0. */
  employeeIds: string[]
  modules: TrainingModuleMeta[]
  /** moduleId → step denominators. A module missing here is treated as 0/0/0. */
  totals: Map<string, ModuleStepTotals>
  /** lessonId → moduleId, for every lesson of `modules`. */
  lessonModule: Map<string, string>
  /** lessonIds that count toward `acksTotal` (type='acknowledgement' AND
   *  ack_requires_signature). Acks on any other lesson are ignored — same as
   *  the view's `ack_done_agg` join predicate. */
  ackLessonIds: Set<string>
  /** examId → moduleId. */
  examModule: Map<string, string>
  /** `training_lesson_progress` rows with status='completed'. */
  completedLessons: { employeeId: string; lessonId: string; completedAt: string | null }[]
  /** `training_acknowledgements` rows. */
  acknowledgements: { employeeId: string; lessonId: string; ackAt: string | null }[]
  /** `training_exam_attempts` rows with passed=true. */
  examPasses: { employeeId: string; examId: string; submittedAt: string | null }[]
}

/** employeeId → moduleId → entry. Every requested employee gets a map covering
 *  every module in `modules` (callers narrow to the row's curriculum). */
export function buildModuleProgressIndex(
  input: ModuleProgressInput,
): Map<string, Map<string, ModuleProgressEntry>> {
  // Lesson + ack step tallies, keyed `${employeeId}:${moduleId}`.
  const steps = new Map<string, { done: number; stamps: (string | null)[] }>()
  // Dedupe scope for the count — a repeated (employee, lesson) pair contributes
  // ONE step. Lessons and acks are tracked separately because a signature-ack
  // lesson legitimately satisfies one of each (see the quirk in the header).
  const countedLessons = new Set<string>()
  const countedAcks = new Set<string>()

  const bump = (
    employeeId: string,
    lessonId: string,
    stamp: string | null,
    counted: Set<string>,
  ) => {
    const moduleId = input.lessonModule.get(lessonId)
    if (!moduleId) return
    const key = `${employeeId}:${moduleId}`
    const cell = steps.get(key) ?? { done: 0, stamps: [] }
    // A duplicate pair still contributes its TIMESTAMP (so `completedAt` can be
    // the latest of them) but not a second step.
    if (!counted.has(`${employeeId}:${lessonId}`)) {
      counted.add(`${employeeId}:${lessonId}`)
      cell.done += 1
    }
    cell.stamps.push(stamp)
    steps.set(key, cell)
  }
  for (const r of input.completedLessons) {
    bump(r.employeeId, r.lessonId, r.completedAt, countedLessons)
  }
  for (const r of input.acknowledgements) {
    if (!input.ackLessonIds.has(r.lessonId)) continue
    bump(r.employeeId, r.lessonId, r.ackAt, countedAcks)
  }

  // Exams contribute exactly ONE step per (employee, module) no matter how
  // many passing attempts exist — the view's `exam_done_agg` is a DISTINCT.
  // Every pass timestamp is still kept, so `completedAt` can be the latest.
  const examStamps = new Map<string, (string | null)[]>()
  for (const r of input.examPasses) {
    const moduleId = input.examModule.get(r.examId)
    if (!moduleId) continue
    const key = `${r.employeeId}:${moduleId}`
    const arr = examStamps.get(key)
    if (arr) arr.push(r.submittedAt)
    else examStamps.set(key, [r.submittedAt])
  }

  const ordered = [...input.modules].sort(
    (a, b) => a.position - b.position || a.title.localeCompare(b.title),
  )

  const out = new Map<string, Map<string, ModuleProgressEntry>>()
  for (const employeeId of input.employeeIds) {
    const perModule = new Map<string, ModuleProgressEntry>()
    for (const m of ordered) {
      const t = input.totals.get(m.id)
      const stepsTotal = t ? t.lessonsTotal + t.acksTotal + t.hasExam : 0
      const key = `${employeeId}:${m.id}`
      const cell = steps.get(key)
      const exam = examStamps.get(key)
      const stepsDone = (cell?.done ?? 0) + (exam ? 1 : 0)
      // `>=`, matching the view — see the counting rules in the file header.
      const complete = stepsTotal === 0 || stepsDone >= stepsTotal
      perModule.set(m.id, {
        moduleId: m.id,
        title: m.title,
        complete,
        completedAt: complete
          ? latestTimestamp([...(cell?.stamps ?? []), ...(exam ?? [])])
          : null,
      })
    }
    out.set(employeeId, perModule)
  }
  return out
}

/**
 * Pending count per module across a row set — the number badged on each chip.
 *
 * A row contributes to a module only when the module belongs to that row's
 * curriculum (a guard enrolled in Onboarding is not "pending" on a
 * Supervisor-track module). Modules with zero pending rows are still present
 * in the result with `0`, so the chip row can render them greyed rather than
 * vanishing as guards finish.
 */
export function buildModulePendingCounts(
  rows: { curriculumId: string; moduleProgress: ModuleProgressEntry[] }[],
  modules: TrainingModuleMeta[],
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const m of modules) counts[m.id] = 0
  for (const row of rows) {
    for (const entry of row.moduleProgress) {
      if (entry.complete) continue
      if (!(entry.moduleId in counts)) continue
      counts[entry.moduleId] += 1
    }
  }
  return counts
}
