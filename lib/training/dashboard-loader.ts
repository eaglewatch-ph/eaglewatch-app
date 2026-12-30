// lib/training/dashboard-loader.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks, IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'
import { getTrainingDashboardSettingsStrict } from '@/lib/training/settings'
import { deriveTrainingState, daysStuck, buildTrainingDashboardMetrics, matchesAudience, type TrainingAudience, type TrainingState } from '@/lib/training/dashboard-state'
import { isFixturePosition } from '@/lib/employees'
import {
  buildModuleProgressIndex,
  buildModulePendingCounts,
  type ModuleProgressEntry,
  type ModuleStepTotals,
  type TrainingModuleMeta,
} from '@/lib/training/module-progress'
import type { MetricCardSpec } from '@/components/admin/queue-page/types'

export interface TrainingDashboardRow {
  employeeId: string
  guardCode: string | null
  fullName: string
  status: string            // employees.status (onboarding pill)
  detachmentId: string | null
  detachmentName: string | null
  dateHired: string | null
  assignedAt: string
  completedAt: string | null
  enrollmentStatus: string
  requiredModulesTotal: number
  requiredModulesComplete: number
  overallPct: number
  requiredComplete: boolean
  lastActivityAt: string | null
  /** Whole days since the last activity (or since assignment when never
   *  started); null once finished. Server-derived so it's hydration-stable. */
  daysStuck: number | null
  state: TrainingState
  curriculumId: string
  curriculumName: string
  /** Per-module ✓/✗ for the required published modules of THIS row's
   *  curriculum, in `training_modules.position` order. Powers the row-expand
   *  checklist and the module chips' pending counts. Its complete-count equals
   *  `requiredModulesComplete` by construction — see lib/training/module-progress.ts. */
  moduleProgress: ModuleProgressEntry[]
}

export interface LoadArgs {
  scopeDetachmentIds: string[] | null
  q?: string
  detachmentId?: string | null
  /** When set, keep only rows whose guard has NOT completed this module (the
   *  active module chip). Applied AFTER the chip counts are computed, so
   *  selecting one chip doesn't zero out its siblings. */
  moduleId?: string | null
  /** Which cohort to report on. `guards` (default) is the operational workforce;
   *  `office` is the head-office training-only records shown by the Office staff
   *  lens. The two are disjoint and never mixed — see the audience split below. */
  audience?: TrainingAudience
  now?: Date
}

/** A chip-row entry: a required published module plus its owning curriculum's
 *  display name (chips are labelled per-curriculum when more than one is on
 *  screen, since a pending count only ever spans one curriculum). */
export type TrainingDashboardModule = TrainingModuleMeta & { curriculumName: string }

export interface LoadResult {
  rows: TrainingDashboardRow[]
  metrics: MetricCardSpec[]
  noRequiredCurriculum: boolean
  /** Published required modules of the curricula present in the (q/det-scoped)
   *  row set, in display order — the chip row's source. */
  modules: TrainingDashboardModule[]
  /** moduleId → number of q/det-scoped rows still pending that module. NOT
   *  narrowed by `moduleId`, so every chip keeps a stable, comparable count. */
  modulePendingCounts: Record<string, number>
}

const EMPTY_MODULE_DATA = { modules: [] as TrainingDashboardModule[], modulePendingCounts: {} as Record<string, number> }

export async function loadTrainingDashboard(args: LoadArgs): Promise<LoadResult> {
  if (args.scopeDetachmentIds && args.scopeDetachmentIds.length === 0) {
    return { rows: [], metrics: buildTrainingDashboardMetrics([], args.now ?? new Date(), args.audience ?? 'guards'), noRequiredCurriculum: await noPublishedRequiredModule(), ...EMPTY_MODULE_DATA }
  }
  const admin = createAdminClient()
  const now = args.now ?? new Date()
  // Independent reads — run together rather than one after the other.
  // `noRequiredCurriculum` is the global publish state (independent of
  // detachment scope): when no required module is published, the view marks
  // every enrollee "vacuously complete" (required.every() over [] === true), so
  // the surface must show an honest empty-state instead of a misleading
  // "everyone 100% complete" roster.
  const [settings, noRequiredCurriculum] = await Promise.all([
    getTrainingDashboardSettingsStrict(admin),
    noPublishedRequiredModule(admin),
  ])

  // v_training_required_complete is a VIEW with no `id` — one row per
  // enrollment, so (employee_id, curriculum_id) is its natural key.
  const detFilter = args.detachmentId
    ? [args.detachmentId]
    : args.scopeDetachmentIds ?? null
  const readView = (ids: string[] | null) => fetchAllRows<any>(
    () => {
      let qy = (admin as any).from('v_training_required_complete').select('*')
      // wide-scope-ok: at most IN_CHUNK_SIZE ids (chunked below)
      if (ids) qy = qy.in('detachment_id', ids)
      return qy
    },
    1000,
    { tiebreak: ['employee_id', 'curriculum_id'] },
  )
  // A header pick can name many sites (a supervisor, or several), so the ids go in chunks.
  const chunks = detFilter
    ? Array.from({ length: Math.ceil(detFilter.length / IN_CHUNK_SIZE) }, (_, i) => detFilter.slice(i * IN_CHUNK_SIZE, (i + 1) * IN_CHUNK_SIZE))
    : [null]
  const view = (await Promise.all(chunks.map(readView))).flat()

  const employeeIds = view.map((v) => v.employee_id)
  if (employeeIds.length === 0) return { rows: [], metrics: buildTrainingDashboardMetrics([], now, args.audience ?? 'guards'), noRequiredCurriculum, ...EMPTY_MODULE_DATA }

  // Curriculum names + the employee fan-out are independent of each other —
  // one wave, not two. The id list is chunked because the view returns one row
  // per enrollment ever created, so it grows unbounded over time and would
  // eventually trip the PostgREST URL-length truncation documented in
  // CLAUDE.md (never 100+ UUIDs in .in()).
  const [curricula, emps] = await Promise.all([
    (admin as any).from('training_curricula').select('id, name'),
    selectAllInChunks<any>([...new Set(employeeIds)], (chunk) => (admin as any)
      .from('employees')
      .select('id, guard_code, full_name, status, position, start_date, detachments!detachment_id(name)')
      .in('id', chunk)),
  ])
  assertRead(curricula, 'curriculum names')
  const currNameById = new Map<string, string>((curricula.data ?? []).map((c: any) => [c.id, c.name]))
  const empById = new Map(emps.map((e) => [e.id, e]))

  let baseRows: Omit<TrainingDashboardRow, 'moduleProgress'>[] = view.map((v) => {
    const e = empById.get(v.employee_id)
    const state = deriveTrainingState({
      enrollmentStatus: v.enrollment_status,
      requiredComplete: v.required_complete,
      assignedAt: v.assigned_at,
      lastActivityAt: v.last_activity_at,
      now,
      softDeadlineDays: settings.softDeadlineDays,
      stuckThresholdDays: settings.stuckThresholdDays,
    })
    return {
      employeeId: v.employee_id,
      guardCode: e?.guard_code ?? null,
      fullName: e?.full_name ?? '—',
      status: e?.status ?? 'unknown',
      detachmentId: v.detachment_id,
      detachmentName: e?.detachments?.name ?? null,
      dateHired: e?.start_date ?? null,
      assignedAt: v.assigned_at,
      completedAt: v.completed_at,
      enrollmentStatus: v.enrollment_status,
      requiredModulesTotal: v.required_modules_total,
      requiredModulesComplete: v.required_modules_complete,
      overallPct: v.overall_pct,
      requiredComplete: v.required_complete,
      lastActivityAt: v.last_activity_at,
      daysStuck: daysStuck({
        enrollmentStatus: v.enrollment_status,
        requiredComplete: v.required_complete,
        assignedAt: v.assigned_at,
        lastActivityAt: v.last_activity_at,
        now,
      }),
      state,
      curriculumId: v.curriculum_id,
      curriculumName: currNameById.get(v.curriculum_id) ?? '—',
    }
  })

  // ── Audience split ────────────────────────────────────────────────────────
  // Head-office training-only records (`office_staff`) are a different cohort
  // from the guard workforce and must not be measured against it: admins take
  // ALL trainings, so each one carries a row for every active curriculum —
  // including client tracks they will never work a shift at, which sit
  // permanently incomplete. Mixed into this roster they inflate "In onboarding",
  // depress the completion rate and show up as overdue guards. They get their
  // own lens instead (app/dashboard/admin/training/office-staff), which reuses
  // this loader with `audience: 'office'` so the two views cannot drift.
  // Applied before the module fan-out so chips, counts and metrics all describe
  // the same cohort as the rows. `matchesAudience` is a total partition, so no
  // row is dropped by both lenses — see lib/training/dashboard-state.ts.
  const audience = args.audience ?? 'guards'
  baseRows = baseRows.filter((r) => matchesAudience(r.status, audience))

  // Synthetic load/perf fixtures are not people. They carry a real employees
  // row (so the smoke test has something to sign in as) and an office status,
  // which would otherwise list them on the Office staff lens and count them in
  // its cohort size and completion rate. Dropped from BOTH lenses, after the
  // audience split, so no fixture reaches any roster or headcount.
  baseRows = baseRows.filter((r) => !isFixturePosition(empById.get(r.employeeId)?.position))

  if (args.q && args.q.trim()) {
    const needle = args.q.trim().toLowerCase()
    baseRows = baseRows.filter((r) => r.fullName.toLowerCase().includes(needle) || (r.guardCode ?? '').toLowerCase().includes(needle))
  }

  // ── Module-level fan-out ──────────────────────────────────────────────────
  // Scoped to the curricula actually present in the (q/det-filtered) row set,
  // so a dashboard filtered to one detachment doesn't fetch a Supervisor-track
  // curriculum nobody on screen is enrolled in.
  const { modules: rawModules, progressIndex } = await loadModuleProgress(
    admin,
    [...new Set(baseRows.map((r) => r.curriculumId))],
    [...new Set(baseRows.map((r) => r.employeeId))],
  )
  const modules: TrainingDashboardModule[] = rawModules.map((m) => ({
    ...m,
    curriculumName: currNameById.get(m.curriculumId) ?? '—',
  }))
  const modulesByCurriculum = new Map<string, TrainingModuleMeta[]>()
  for (const m of modules) {
    const arr = modulesByCurriculum.get(m.curriculumId)
    if (arr) arr.push(m)
    else modulesByCurriculum.set(m.curriculumId, [m])
  }

  let rows: TrainingDashboardRow[] = baseRows.map((r) => ({
    ...r,
    moduleProgress: (modulesByCurriculum.get(r.curriculumId) ?? [])
      .map((m) => progressIndex.get(r.employeeId)?.get(m.id))
      .filter((e): e is ModuleProgressEntry => e != null),
  }))

  // Chip counts BEFORE the module filter narrows the set — otherwise picking a
  // chip would drop every other chip to 0 and the row would be unreadable.
  const modulePendingCounts = buildModulePendingCounts(rows, modules)

  if (args.moduleId) {
    rows = rows.filter((r) =>
      r.moduleProgress.some((e) => e.moduleId === args.moduleId && !e.complete),
    )
  }

  // Metrics reflect every active filter (including the module chip), matching
  // the Refreshers lens where the KPI strip tracks the filtered view.
  const metrics = buildTrainingDashboardMetrics(
    rows.map((r) => ({ employeeId: r.employeeId, state: r.state, enrollmentStatus: r.enrollmentStatus, completedAt: r.completedAt, overallPct: r.overallPct })),
    now,
    args.audience ?? 'guards',
  )
  return { rows, metrics, noRequiredCurriculum, modules, modulePendingCounts }
}

/**
 * Chunk an id list for the URL-length limit AND page each chunk past
 * PostgREST's 1000-row cap. Both guards are needed here: a chunk of 50 guards
 * × ~39 lessons each is already ~2,000 rows, so a plain `selectInChunks`
 * would silently return the first 1,000 and mark finished modules as pending.
 * `id` is the tiebreak — all three activity tables have an `id` PK.
 */
async function fetchAllChunked<T>(
  ids: string[],
  build: (chunk: string[]) => any,
): Promise<T[]> {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) chunks.push(ids.slice(i, i + IN_CHUNK_SIZE))
  const results = await Promise.all(chunks.map((c) => fetchAllRows<T>(() => build(c), 1000)))
  return results.flat()
}

/**
 * Fetch every input `buildModuleProgressIndex` needs for the given curricula +
 * employees. Six small reads; the three employee-keyed ones go through
 * `fetchAllChunked` (CLAUDE.md: never 100+ UUIDs in `.in()`, and never trust a
 * single request to return more than 1,000 rows).
 */
async function loadModuleProgress(
  admin: any,
  curriculumIds: string[],
  employeeIds: string[],
): Promise<{ modules: TrainingModuleMeta[]; progressIndex: Map<string, Map<string, ModuleProgressEntry>> }> {
  if (curriculumIds.length === 0 || employeeIds.length === 0) {
    return { modules: [], progressIndex: new Map() }
  }
  // Mirrors the view's `req_mod` CTE: published + required, active curriculum.
  // The curriculum-active check is implicit — `curriculumIds` come from
  // enrollment rows the view already filtered through `training_curricula.active`.
  const moduleRows = await selectAllInChunks<any>(curriculumIds, (chunk) => admin
    .from('training_modules')
    .select('id, curriculum_id, title, position')
    .in('curriculum_id', chunk)
    .eq('status', 'published')
    .eq('is_required', true))

  const modules: TrainingModuleMeta[] = moduleRows
    .map((m) => ({
      id: m.id,
      curriculumId: m.curriculum_id,
      title: m.title ?? '—',
      position: m.position ?? 0,
    }))
    .sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))

  const moduleIds = modules.map((m) => m.id)
  if (moduleIds.length === 0) return { modules, progressIndex: new Map() }

  // ONE wave: the module definitions (lessons / exams) and the guards' activity
  // rows don't depend on each other — the activity queries are keyed on
  // employee ids, which we already have. Awaiting definitions first would add a
  // whole round-trip to every page load. Rows pointing at a lesson/exam outside
  // `moduleIds` simply miss the lookup maps below and are ignored, which is the
  // same thing the view's joins do.
  const [lessons, exams, progress, acks, passes] = await Promise.all([
    selectAllInChunks<any>(moduleIds, (chunk) => admin
      .from('training_lessons')
      .select('id, module_id, type, ack_requires_signature')
      .in('module_id', chunk)),
    selectAllInChunks<any>(moduleIds, (chunk) => admin
      .from('training_exams').select('id, module_id').in('module_id', chunk)),
    fetchAllChunked<any>(employeeIds, (chunk) => admin
      .from('training_lesson_progress')
      .select('employee_id, lesson_id, completed_at')
      .in('employee_id', chunk)
      .eq('status', 'completed')),
    fetchAllChunked<any>(employeeIds, (chunk) => admin
      .from('training_acknowledgements')
      .select('employee_id, lesson_id, ack_at')
      .in('employee_id', chunk)),
    fetchAllChunked<any>(employeeIds, (chunk) => admin
      .from('training_exam_attempts')
      .select('employee_id, exam_id, submitted_at')
      .in('employee_id', chunk)
      .eq('passed', true)),
  ])

  const lessonModule = new Map<string, string>(lessons.map((l) => [l.id, l.module_id]))
  const ackLessonIds = new Set<string>(
    lessons.filter((l) => l.type === 'acknowledgement' && l.ack_requires_signature).map((l) => l.id),
  )
  const examModule = new Map<string, string>(exams.map((x) => [x.id, x.module_id]))

  // Step denominators — `acksTotal` deliberately re-counts ack lessons that are
  // already in `lessonsTotal`; see lib/training/module-progress.ts quirk 1.
  const totals = new Map<string, ModuleStepTotals>()
  for (const m of modules) totals.set(m.id, { lessonsTotal: 0, acksTotal: 0, hasExam: 0 })
  for (const l of lessons) {
    const t = totals.get(l.module_id)
    if (!t) continue
    t.lessonsTotal += 1
    if (l.type === 'acknowledgement' && l.ack_requires_signature) t.acksTotal += 1
  }
  // Capped at 1, not a count: the done side is an existence check, so a
  // two-exam module must not raise the denominator to a 2 it can never reach.
  // Mirrors the view's LEAST(count(*), 1) after migration 20260806120000.
  for (const x of exams) {
    const t = totals.get(x.module_id)
    if (t) t.hasExam = 1
  }

  return {
    modules,
    progressIndex: buildModuleProgressIndex({
      employeeIds,
      modules,
      totals,
      lessonModule,
      ackLessonIds,
      examModule,
      // Rows for lessons/exams outside `modules` are ignored by the index
      // (the lessonModule / examModule lookups miss), matching the view's joins.
      completedLessons: progress.map((r) => ({ employeeId: r.employee_id, lessonId: r.lesson_id, completedAt: r.completed_at })),
      acknowledgements: acks.map((r) => ({ employeeId: r.employee_id, lessonId: r.lesson_id, ackAt: r.ack_at })),
      examPasses: passes.map((r) => ({ employeeId: r.employee_id, examId: r.exam_id, submittedAt: r.submitted_at })),
    }),
  }
}

/**
 * True when no required module is published in the default curriculum — the
 * condition under which `v_training_required_complete` marks every enrollee
 * vacuously complete. Scoped to the default curriculum so that adding
 * modules to a non-default curriculum does not suppress the empty-state.
 * Cheap HEAD count; reuses the caller's admin client when provided. Mirrors
 * the view's `req_mod` predicate (published + is_required).
 */
async function noPublishedRequiredModule(
  admin = createAdminClient(),
): Promise<boolean> {
  const def = await (admin as any)
    .from('training_curricula').select('id').eq('is_default', true).eq('active', true).limit(1).maybeSingle()
  assertRead(def, 'default curriculum')
  if (!def.data) return true
  const required = await (admin as any)
    .from('training_modules')
    .select('id', { count: 'exact', head: true })
    .eq('curriculum_id', def.data.id)
    .eq('status', 'published')
    .eq('is_required', true)
  assertRead(required, 'required module count')
  return (required.count ?? 0) === 0
}

/** A read that did not load throws, never a wrong roster. An error-less status 0 reply is a network failure, not an empty result. */
function assertRead(reply: { error?: unknown; status?: number }, what: string): void {
  if (reply.error || reply.status === 0) throw new Error(`The training ${what} read did not load`, { cause: reply.error })
}
