import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAuthUser, getMyEmployeeId, getMyActiveRoles } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { computeCurriculumProgress, type PortalModuleInput } from '@/lib/training/portal-progress'
import { resolveVisibleCurriculumIds, resolveAdminCurriculumIds } from '@/lib/training/assignment'
import { isUuid } from '@/lib/uuid'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { assertRead, TrainingReadError } from '@/lib/training/read-error'
import { buildModuleToc } from '@/lib/training/toc'
import { examPassedInCurrentCycle, effectiveDueAt, recertState, currentVersionAckLessonIds } from '@/lib/training/recert'
import { loadCadenceContextOrDefaults } from '@/lib/training/cadence-context'
import { getRefresherDueSoonDays } from '@/lib/training/settings'
import { ON_SITE_COMMAND_POSITIONS, positionRank } from '@/lib/allowance/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadEmploymentHistory } from '@/lib/experience/employment-history-load'
import type { EmploymentHistory } from '@/lib/experience/employment-history'
import { EmploymentHistoryReadError } from '@/lib/experience/employment-history-read-error'
import type {
  GuardPortalHome, GuardPortalIdentity, GuardModuleView, GuardLessonView, GuardRecordRow,
  TrainingLesson, TrainingModule, ModuleProgress, ExamIntro, ExamAttemptSummary,
  GuardCurriculumBlock, GuardCertificationRow, TrainingModuleCompletion,
} from '@/types/training'

/** React-`cache()`d: every training page resolves the viewer from several loaders
 *  in the same request (My Records alone hits it 4×). One resolve per request. */
export const resolveViewer = cache(
  async (): Promise<{ supabase: any; employeeId: string | null; isAdmin: boolean }> => {
    const supabase = await createClient()
    const user = await getAuthUser()
    if (!user) return { supabase, employeeId: null, isAdmin: false }
    // Both legs now come off shared per-request caches: getMyEmployeeId is the
    // same lookup ensureEnrollments/ensureAdminTrainingProfile make, and the
    // roles come from the shell's profile read instead of a third `profiles`
    // query for the same row.
    const [employeeId, roles] = await Promise.all([
      getMyEmployeeId(),
      getMyActiveRoles(),
    ])
    return { supabase, employeeId, isAdmin: isAdminRole(roles) }
  },
)

/** True when the current session belongs to an admin (used to gate ?as= preview). */
export async function isAdminViewer(): Promise<boolean> {
  return (await resolveViewer()).isAdmin
}

/**
 * Resolve which employee's portal to render. An admin may preview ANOTHER guard's
 * portal read-only via `?as=<employeeId>`; everyone else (and admins without the
 * param) sees their own. The preview is server-gated here — a non-admin passing
 * `as` is ignored. Admin RLS already permits reading any guard's progress/acks.
 */
export function resolveTarget(
  viewer: { employeeId: string | null; isAdmin: boolean },
  previewEmployeeId?: string,
): { employeeId: string | null; preview: boolean } {
  const preview = Boolean(previewEmployeeId && viewer.isAdmin)
  // A malformed ?as= id would make every read error out (a Retry that can never work): no target instead.
  return { employeeId: preview ? (isUuid(previewEmployeeId) ? previewEmployeeId : null) : viewer.employeeId, preview }
}

/** Authorization-resolved target employee for a certificate download.
 *
 *  **Admins only.** Certificates are an HR-issued document — guards see that a
 *  module/track is complete, but can't view or print the certificate themselves;
 *  the PDF is released by the office. A guard hitting this route (or crafting the
 *  URL) resolves to null → 404. For an admin: `?as=<id>` targets that guard,
 *  otherwise their own record. null = not resolvable / not permitted. */
export async function resolveCertificateTarget(previewEmployeeId?: string): Promise<string | null> {
  const viewer = await resolveViewer()
  if (!viewer.isAdmin) return null
  return resolveTarget(viewer, previewEmployeeId).employeeId
}

async function loadIdentity(supabase: any, employeeId: string): Promise<GuardPortalIdentity | null> {
  const empRes = await supabase
    .from('employees')
    .select('id, full_name, guard_code, position, status, start_date, detachment_id, detachments!detachment_id(name)')
    .eq('id', employeeId).maybeSingle()
  assertRead(empRes, 'employees')
  const emp = empRes.data
  if (!emp) return null

  let supervisorName: string | null = null
  if (emp.detachment_id) {
    // On-site command roles, highest first: Detachment Commander > Assistant
    // Detachment Commander > Supervisor > Supervisor Reliever. Derived from the
    // canonical POSITION_ORDER so it can't drift — this list used to be
    // hand-rolled here and silently omitted 'Supervisor'.
    const supsRes = await supabase
      .from('detachment_supervisors')
      .select('position, employees!detachment_supervisors_employee_id_fkey(full_name)')
      .eq('detachment_id', emp.detachment_id)
      .in('position', ON_SITE_COMMAND_POSITIONS)
    assertRead(supsRes, 'detachment_supervisors')
    const picked = ((supsRes.data ?? []) as { position: string; employees?: { full_name: string | null } | null }[])
      .filter((s) => s.employees)
      .sort((a, b) => positionRank(a.position) - positionRank(b.position))[0] ?? null
    supervisorName = picked?.employees?.full_name ?? null
  }

  return {
    employeeId: emp.id, fullName: emp.full_name, guardCode: emp.guard_code ?? null,
    position: emp.position ?? null, status: emp.status,
    detachmentName: emp.detachments?.name ?? null, startDate: emp.start_date ?? null,
    supervisorName,
  }
}

interface CurriculumCatalog {
  curriculum: { id: string; name: string; description: string | null }
  modules: TrainingModule[]
  lessons: TrainingLesson[]
  examModuleIds: Set<string>
  examPassByModule: Map<string, number>
  examIdByModule: Map<string, string>
}

/** Resolve the guard's assigned curricula and load published content for each.
 *  Returns one catalog per curriculum that has ≥1 published module, default first. */
async function loadCatalogs(
  supabase: any, employeeId: string, opts: { allActive?: boolean } = {},
): Promise<CurriculumCatalog[]> {
  const admin: any = createAdminClient()
  const curriculumIds = opts.allActive
    ? await resolveAdminCurriculumIds(admin)
    : await resolveVisibleCurriculumIds(admin, employeeId)
  if (curriculumIds.length === 0) return []

  const curriculaRes = await supabase
    .from('training_curricula').select('id, name, description, is_default')
    .in('id', curriculumIds).eq('active', true)
  assertRead(curriculaRes, 'training_curricula')
  const metaById = new Map<string, any>((curriculaRes.data ?? []).map((c: any) => [c.id, c]))
  const orderedIds = curriculumIds
    .filter((id) => metaById.has(id))
    .sort((a, b) => {
      const ca = metaById.get(a), cb = metaById.get(b)
      if (ca.is_default !== cb.is_default) return ca.is_default ? -1 : 1
      return (ca.name ?? '').localeCompare(cb.name ?? '')
    })

  const modulesRes = await supabase
    .from('training_modules').select('*')
    .in('curriculum_id', orderedIds).eq('status', 'published')
    .order('position', { ascending: true })
  assertRead(modulesRes, 'training_modules')
  const allModules = (modulesRes.data ?? []) as TrainingModule[]
  const allModuleIds = allModules.map((m) => m.id)

  const [lessonsRes, examsRes] = allModuleIds.length
    ? await Promise.all([
        supabase.from('training_lessons').select('*').in('module_id', allModuleIds).order('position', { ascending: true }),
        supabase.from('training_exams').select('id, module_id, pass_pct').in('module_id', allModuleIds),
      ])
    : [{ data: [] }, { data: [] }]
  assertRead(lessonsRes, 'training_lessons')
  assertRead(examsRes, 'training_exams')
  const lessons = lessonsRes.data
  const exams = examsRes.data

  const modulesByCurr = new Map<string, TrainingModule[]>()
  for (const m of allModules) {
    const arr = modulesByCurr.get(m.curriculum_id) ?? []; arr.push(m); modulesByCurr.set(m.curriculum_id, arr)
  }
  const moduleCurrById = new Map<string, string>(allModules.map((m) => [m.id, m.curriculum_id]))
  const lessonsByCurr = new Map<string, TrainingLesson[]>()
  for (const l of (lessons ?? []) as TrainingLesson[]) {
    const curr = moduleCurrById.get(l.module_id); if (!curr) continue
    const arr = lessonsByCurr.get(curr) ?? []; arr.push(l); lessonsByCurr.set(curr, arr)
  }
  const examsByCurr = new Map<string, any[]>()
  for (const e of (exams ?? [])) {
    const curr = moduleCurrById.get(e.module_id); if (!curr) continue
    const arr = examsByCurr.get(curr) ?? []; arr.push(e); examsByCurr.set(curr, arr)
  }

  const catalogs: CurriculumCatalog[] = []
  for (const id of orderedIds) {
    const mods = modulesByCurr.get(id) ?? []
    if (mods.length === 0) continue  // drop empty/unpublished blocks (Foot-Locker-before-publish)
    const ex = examsByCurr.get(id) ?? []
    const meta = metaById.get(id)
    catalogs.push({
      curriculum: { id, name: meta.name, description: meta.description ?? null },
      modules: mods,
      lessons: lessonsByCurr.get(id) ?? [],
      examModuleIds: new Set<string>(ex.map((e: any) => e.module_id)),
      examPassByModule: new Map<string, number>(ex.map((e: any) => [e.module_id, e.pass_pct])),
      examIdByModule: new Map<string, string>(ex.map((e: any) => [e.module_id, e.id])),
    })
  }
  return catalogs
}

export async function getGuardPortalHome(
  previewEmployeeId?: string,
  knownEmployeeId?: string,
): Promise<GuardPortalHome | null> {
  const viewer = await resolveViewer()
  const target = resolveTarget(viewer, previewEmployeeId)
  const preview = target.preview
  // First visit: an admin's office record may have just been provisioned this
  // same request; the cookie-client self-resolve can lag the service-role
  // insert, so trust the id the page passes us.
  const employeeId = target.employeeId ?? (!preview && viewer.isAdmin ? knownEmployeeId ?? null : null)
  if (!employeeId) return null
  const { supabase } = viewer
  const allActive = viewer.isAdmin && !preview
  // For an admin's OWN portal, read identity with the service-role client so a
  // just-created office record renders on its FIRST load (not the second) — it's
  // the admin reading their own data, and it dodges the read-after-write lag.
  // Employment history always uses the SESSION client — RLS permits any active
  // authenticated user to SELECT episodes, and the admin-client branch above
  // exists only for read-after-write identity freshness, not this read.
  const [identity, employmentHistory] = await Promise.all([
    loadIdentity(allActive ? createAdminClient() : supabase, employeeId),
    loadTrainingEmploymentHistory(supabase, employeeId),
  ])
  if (!identity) return null

  const catalogs = await loadCatalogs(supabase, employeeId, { allActive })
  if (catalogs.length === 0) {
    return { identity, employmentHistory, curricula: [], overallPct: 0, requiredComplete: false, continueLessonId: null, continueExamModuleId: null, preview, isAdmin: viewer.isAdmin }
  }

  const [progressRes, ackRes, passRes, cycleRes] = await Promise.all([
    supabase.from('training_lesson_progress').select('lesson_id, status').eq('employee_id', employeeId),
    supabase.from('training_acknowledgements').select('lesson_id, content_version').eq('employee_id', employeeId),
    supabase.from('training_exam_attempts').select('exam_id, submitted_at').eq('employee_id', employeeId).eq('passed', true),
    supabase.from('training_module_completions')
      .select('module_id, cycle, completed_at, started_at')
      .eq('employee_id', employeeId).is('superseded_at', null),
  ])
  assertRead(progressRes, 'training_lesson_progress')
  assertRead(ackRes, 'training_acknowledgements')
  assertRead(passRes, 'training_exam_attempts')
  assertRead(cycleRes, 'training_module_completions')
  const { data: progressRows } = progressRes
  const { data: ackRows } = ackRes
  const { data: passRows } = passRes
  const { data: cycleRows } = cycleRes
  const completedLessonIds = new Set<string>((progressRows ?? []).filter((r: any) => r.status === 'completed').map((r: any) => r.lesson_id))
  const globalVersionByLesson = new Map<string, number>()
  for (const cat of catalogs) {
    const vbm = new Map<string, number>(cat.modules.map((m) => [m.id, m.version]))
    for (const l of cat.lessons) globalVersionByLesson.set(l.id, vbm.get(l.module_id) ?? 1)
  }
  const signedAckLessonIds = currentVersionAckLessonIds((ackRows ?? []) as any, globalVersionByLesson)
  // passing exam submitted_at grouped by exam id (for cycle-scoping)
  const passTimesByExam = new Map<string, (string | null)[]>()
  for (const p of (passRows ?? [])) {
    const arr = passTimesByExam.get(p.exam_id) ?? []; arr.push(p.submitted_at); passTimesByExam.set(p.exam_id, arr)
  }
  const currentCycleByModule = new Map<string, { cycle: number; completed_at: string | null; started_at: string }>()
  for (const c of (cycleRows ?? [])) currentCycleByModule.set(c.module_id, c)
  const now = Date.now()

  const dueSoonDays = await getRefresherDueSoonDays(createAdminClient() as any)
  const cadenceCtx = await loadCadenceContextOrDefaults(
    createAdminClient() as any,
    employeeId ? [employeeId] : [],
    catalogs.map((cat) => cat.curriculum.id),
    'training-page',
  )

  const blocks: GuardCurriculumBlock[] = []
  let continueLessonId: string | null = null
  let continueExamModuleId: string | null = null
  let aggTotal = 0, aggDone = 0

  for (const cat of catalogs) {
    const lessonsByModule = new Map<string, TrainingLesson[]>()
    for (const l of cat.lessons) { const a = lessonsByModule.get(l.module_id) ?? []; a.push(l); lessonsByModule.set(l.module_id, a) }
    const passedExamModuleIds = new Set<string>(
      cat.modules.filter((m) => {
        const ex = cat.examIdByModule.get(m.id); if (!ex) return false
        const started = currentCycleByModule.get(m.id)?.started_at ?? null
        return examPassedInCurrentCycle(passTimesByExam.get(ex) ?? [], started)
      }).map((m) => m.id))

    const progInput: PortalModuleInput[] = cat.modules.map((m) => {
      const mls = lessonsByModule.get(m.id) ?? []
      return {
        id: m.id, isRequired: m.is_required, hasExam: cat.examModuleIds.has(m.id),
        lessonIds: mls.map((l) => l.id),
        requiredAckLessonIds: mls.filter((l) => l.type === 'acknowledgement' && l.ack_requires_signature).map((l) => l.id),
      }
    })
    const prog = computeCurriculumProgress({ modules: progInput, completedLessonIds, signedAckLessonIds, passedExamModuleIds })
    const progByModule = new Map<string, ModuleProgress>(prog.perModule.map((p) => [p.moduleId, p]))

    const moduleViews: GuardModuleView[] = cat.modules.map((m) => {
      const mls = lessonsByModule.get(m.id) ?? []
      const firstIncomplete = mls.find((l) =>
        l.type === 'acknowledgement' && l.ack_requires_signature ? !signedAckLessonIds.has(l.id) : !completedLessonIds.has(l.id)) ?? null
      if (!continueLessonId && firstIncomplete && m.is_required) continueLessonId = firstIncomplete.id
      const cyc = currentCycleByModule.get(m.id)
      const completedAt = cyc?.completed_at ?? null
      const cadence = cadenceCtx.cadenceFor(employeeId, m.curriculum_id, m.id, {
        value: m.refresher_interval_value ?? null,
        unit: m.refresher_interval_unit ?? null,
      })
      const dueAt = (completedAt && cadence.value && cadence.unit)
        ? effectiveDueAt(completedAt, cadence.value, cadence.unit)
        : null
      return {
        ...m, lessons: mls, hasExam: cat.examModuleIds.has(m.id),
        examPassPct: cat.examPassByModule.get(m.id) ?? null, examId: cat.examIdByModule.get(m.id) ?? null,
        progress: progByModule.get(m.id)!, resumeLessonId: firstIncomplete?.id ?? null,
        completedAt, cycle: cyc?.cycle ?? 0, dueAt, recertState: recertState(dueAt, now, dueSoonDays),
        cadenceSource: cadence.source,
      }
    })
    if (!continueLessonId && !continueExamModuleId) {
      const examModule = cat.modules.find((m) => m.is_required && progByModule.get(m.id)?.state === 'ready_for_exam')
      if (examModule) continueExamModuleId = examModule.id
    }

    for (const m of progInput.filter((m) => m.isRequired)) {
      const p = progByModule.get(m.id)!; aggTotal += p.stepsTotal; aggDone += p.stepsDone
    }
    blocks.push({
      curriculumId: cat.curriculum.id, name: cat.curriculum.name, description: cat.curriculum.description,
      overallPct: prog.requiredStepsTotal > 0 ? prog.overallPct : prog.allStepsPct, requiredComplete: prog.requiredComplete, modules: moduleViews,
    })
  }

  const overallPct = aggTotal === 0 ? 100 : Math.round((aggDone / aggTotal) * 100)
  const requiredComplete = blocks.every((b) => b.requiredComplete)
  // A lesson found in a LATER curriculum must clear an exam-ready target set by an
  // earlier one: continue is lesson-first across ALL curricula (spec §4).
  return {
    identity, employmentHistory, curricula: blocks, overallPct, requiredComplete,
    continueLessonId,
    continueExamModuleId: continueLessonId ? null : continueExamModuleId,
    preview, isAdmin: viewer.isAdmin,
  }
}

/** The training pages show one panel for any read error: an employment-history read error becomes a TrainingReadError. */
async function loadTrainingEmploymentHistory(supabase: unknown, employeeId: string): Promise<EmploymentHistory> {
  try {
    return await loadEmploymentHistory(supabase, employeeId)
  } catch (e) {
    if (e instanceof EmploymentHistoryReadError) throw new TrainingReadError(e.read)
    throw e
  }
}

/** Employment history for the resolved viewer/preview target (null = no employee). */
export async function getGuardEmploymentHistory(
  previewEmployeeId?: string,
): Promise<{ history: EmploymentHistory; today: string } | null> {
  const viewer = await resolveViewer()
  const { employeeId } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return null
  return { history: await loadTrainingEmploymentHistory(viewer.supabase, employeeId), today: getRequestTodayPHT() }
}

export async function getLessonForGuard(lessonId: string, previewEmployeeId?: string): Promise<GuardLessonView | null> {
  if (!isUuid(lessonId)) return null   // a malformed id is a 404, not a read error
  const viewer = await resolveViewer()
  const { employeeId, preview } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return null
  const { supabase } = viewer
  const lessonRes = await supabase.from('training_lessons').select('*').eq('id', lessonId).maybeSingle()
  assertRead(lessonRes, 'training_lessons')
  const lesson = lessonRes.data
  if (!lesson) return null   // RLS hides unpublished-module lessons
  // module title/version + the guard's progress/ack are all independent of each
  // other once we have the lesson — fetch them in one parallel round-trip. Also
  // pull the whole module's lessons + the guard's module-wide progress so we can
  // compute where to send the guard NEXT (next incomplete lesson → exam → home).
  const [modRes, progRes, ackOneRes, siblingRes, modProgRes, modAcksRes, examRes] = await Promise.all([
    supabase.from('training_modules').select('title, version').eq('id', lesson.module_id).maybeSingle(),
    supabase.from('training_lesson_progress').select('status')
      .eq('employee_id', employeeId).eq('lesson_id', lessonId).maybeSingle(),
    supabase.from('training_acknowledgements').select('id')
      .eq('employee_id', employeeId).eq('lesson_id', lessonId).limit(1).maybeSingle(),
    supabase.from('training_lessons').select('id, position, type, title, ack_requires_signature')
      .eq('module_id', lesson.module_id).order('position', { ascending: true }),
    supabase.from('training_lesson_progress').select('lesson_id')
      .eq('employee_id', employeeId).eq('status', 'completed'),
    supabase.from('training_acknowledgements').select('lesson_id').eq('employee_id', employeeId),
    supabase.from('training_exams').select('id').eq('module_id', lesson.module_id).maybeSingle(),
  ])
  assertRead(modRes, 'training_modules')
  assertRead(progRes, 'training_lesson_progress')
  assertRead(ackOneRes, 'training_acknowledgements')
  assertRead(siblingRes, 'training_lessons')
  assertRead(modProgRes, 'training_lesson_progress')
  assertRead(modAcksRes, 'training_acknowledgements')
  assertRead(examRes, 'training_exams')
  const { data: mod } = modRes
  const { data: prog } = progRes
  const { data: ack } = ackOneRes
  const { data: siblingLessons } = siblingRes
  const { data: modProg } = modProgRes
  const { data: modAcks } = modAcksRes
  const { data: exam } = examRes

  // Actual module-wide completion (for the TOC step states).
  const rawCompleted = new Set<string>((modProg ?? []).map((r: any) => r.lesson_id))
  const rawSigned = new Set<string>((modAcks ?? []).map((r: any) => r.lesson_id))
  // Has the guard passed this module's exam? (Needed for both nextHref + the TOC.)
  let examPassed = false
  if (exam?.id) {
    const passedRes = await supabase.from('training_exam_attempts')
      .select('id').eq('employee_id', employeeId).eq('exam_id', exam.id).eq('passed', true).limit(1).maybeSingle()
    assertRead(passedRes, 'training_exam_attempts')
    examPassed = Boolean(passedRes.data)
  }

  // Treat THIS lesson as just-completed when picking the next step (the write that
  // triggers navigation has succeeded by the time the guard moves on).
  const completedLessonIds = new Set<string>(rawCompleted)
  const signedAckLessonIds = new Set<string>(rawSigned)
  completedLessonIds.add(lessonId)
  if (lesson.type === 'acknowledgement' && lesson.ack_requires_signature) signedAckLessonIds.add(lessonId)
  const isIncomplete = (l: any) =>
    l.type === 'acknowledgement' && l.ack_requires_signature
      ? !signedAckLessonIds.has(l.id)
      : !completedLessonIds.has(l.id)
  const nextLesson = (siblingLessons ?? []).find(isIncomplete) ?? null
  const withAs = (href: string) => (preview && previewEmployeeId ? `${href}?as=${previewEmployeeId}` : href)
  const nextHref = nextLesson
    ? withAs(`/dashboard/training/lesson/${nextLesson.id}`)
    : exam?.id && !examPassed
      ? withAs(`/dashboard/training/exam/${lesson.module_id}`)
      : withAs('/dashboard/training')

  const toc = buildModuleToc({
    moduleId: lesson.module_id, moduleTitle: mod?.title ?? '',
    lessons: (siblingLessons ?? []) as any,
    completedLessonIds: rawCompleted, signedAckLessonIds: rawSigned,
    hasExam: Boolean(exam?.id), examPassed,
    current: { kind: 'lesson', lessonId },
    as: preview && previewEmployeeId ? previewEmployeeId : undefined,
  })

  return {
    lesson: lesson as TrainingLesson, moduleId: lesson.module_id,
    moduleTitle: mod?.title ?? '', moduleVersion: mod?.version ?? 1, toc,
    completed: prog?.status === 'completed', acknowledged: Boolean(ack), nextHref, preview,
  }
}

export async function getGuardRecords(previewEmployeeId?: string): Promise<GuardRecordRow[]> {
  const viewer = await resolveViewer()
  const { employeeId } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return []
  const { supabase } = viewer
  const [progRes, acksRes, attemptsRes] = await Promise.all([
    supabase.from('training_lesson_progress')
      .select('lesson_id, completed_at, status')
      .eq('employee_id', employeeId).eq('status', 'completed'),
    supabase.from('training_acknowledgements')
      .select('lesson_id, ack_at, signature_text')
      .eq('employee_id', employeeId),
    supabase.from('training_exam_attempts')
      .select('exam_id, score_pct, passed, submitted_at')
      .eq('employee_id', employeeId).not('submitted_at', 'is', null),
  ])
  assertRead(progRes, 'training_lesson_progress')
  assertRead(acksRes, 'training_acknowledgements')
  assertRead(attemptsRes, 'training_exam_attempts')
  const prog: any[] = progRes.data ?? []
  const acks: any[] = acksRes.data ?? []
  const examAttempts: any[] = attemptsRes.data ?? []

  // Service-role, for names and types only, by the ids on the guard's own rows above: the guard's read policies show
  // published modules only, so finished work in an unpublished one would lose its names (#652). Never lesson content
  // and never an id from the browser; the module itself stays closed to the guard.
  const admin: any = createAdminClient()
  const byId = async (table: string, columns: string, ids: string[]) => {
    const results = await Promise.all(chunkIds([...new Set(ids)]).map((chunk) => admin.from(table).select(columns).in('id', chunk)))
    return new Map<string, any>(results.flatMap((res: any) => { assertRead(res, table); return res.data ?? [] }).map((r: any) => [r.id, r]))
  }
  const [lessons, exams] = await Promise.all([
    byId('training_lessons', 'id, title, type, module_id', [...prog, ...acks].map((r) => r.lesson_id)),
    byId('training_exams', 'id, module_id', examAttempts.map((a) => a.exam_id)),
  ])
  const modules = await byId('training_modules', 'id, title', [...lessons.values(), ...exams.values()].map((r) => r.module_id))
  const moduleTitleOf = (row: any): string => modules.get(row?.module_id)?.title ?? ''

  const rows: GuardRecordRow[] = []
  for (const r of prog) {
    const lesson = lessons.get(r.lesson_id)
    // acknowledgement lessons also carry a progress row (so Home shows them done),
    // but in My Records they're represented by the dedicated acknowledgement entry
    // below — skip the redundant "completed" line so each ack appears once.
    if (lesson?.type === 'acknowledgement') continue
    rows.push({
      kind: 'lesson', lessonId: r.lesson_id, lessonTitle: lesson?.title ?? '',
      moduleTitle: moduleTitleOf(lesson), at: r.completed_at ?? '',
    })
  }
  for (const r of acks) {
    const lesson = lessons.get(r.lesson_id)
    rows.push({
      kind: 'acknowledgement', lessonId: r.lesson_id, lessonTitle: lesson?.title ?? '',
      moduleTitle: moduleTitleOf(lesson), at: r.ack_at, signatureText: r.signature_text,
    })
  }
  for (const a of examAttempts) {
    const moduleTitle = moduleTitleOf(exams.get(a.exam_id))
    rows.push({
      kind: 'exam', lessonId: '', lessonTitle: moduleTitle, moduleTitle,
      at: a.submitted_at, scorePct: a.score_pct, passed: a.passed,
    })
  }

  return rows.filter((r) => r.at).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))   // newest first
}

/** Intro/summary for one module's exam: meta, unlock state, attempt history. */
export async function getExamIntro(moduleId: string, previewEmployeeId?: string): Promise<ExamIntro | null> {
  if (!isUuid(moduleId)) return null   // a malformed id is a 404, not a read error
  const viewer = await resolveViewer()
  const { employeeId, preview } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return null
  const { supabase } = viewer

  const modRes = await supabase.from('training_modules')
    .select('id, title, status').eq('id', moduleId).maybeSingle()
  assertRead(modRes, 'training_modules')
  const mod = modRes.data
  if (!mod || mod.status !== 'published') return null   // RLS also hides drafts

  const examRes = await supabase.from('training_exams')
    .select('id, pass_pct, draw_count, time_limit_seconds, attempts_before_alert, show_answers_policy')
    .eq('module_id', moduleId).maybeSingle()
  assertRead(examRes, 'training_exams')
  const exam = examRes.data
  if (!exam) return null

  const lessonsRes = await supabase.from('training_lessons')
    .select('id, position, type, title, ack_requires_signature').eq('module_id', moduleId)
  assertRead(lessonsRes, 'training_lessons')
  const lessons = lessonsRes.data
  const lessonIds = (lessons ?? []).map((l: any) => l.id)
  const ackIds = (lessons ?? []).filter((l: any) => l.type === 'acknowledgement' && l.ack_requires_signature).map((l: any) => l.id)

  const [progressRes, acksRes, attemptsRes] = await Promise.all([
    supabase.from('training_lesson_progress').select('lesson_id, status').eq('employee_id', employeeId).eq('status', 'completed'),
    supabase.from('training_acknowledgements').select('lesson_id').eq('employee_id', employeeId),
    supabase.from('training_exam_attempts').select('id, score_pct, passed, submitted_at')
      .eq('employee_id', employeeId).eq('exam_id', exam.id).not('submitted_at', 'is', null)
      .order('submitted_at', { ascending: false }),
  ])
  assertRead(progressRes, 'training_lesson_progress')
  assertRead(acksRes, 'training_acknowledgements')
  assertRead(attemptsRes, 'training_exam_attempts')
  const { data: progress } = progressRes
  const { data: acks } = acksRes
  const { data: attempts } = attemptsRes
  // Bank size is admin-only on training_exam_questions (no guard RLS read) and is only
  // displayed in admin preview — so skip the always-0 round-trip for real guards.
  let bankCount = 0
  if (viewer.isAdmin) {
    const bankRes = await supabase.from('training_exam_questions')
      .select('id', { count: 'exact', head: true }).eq('exam_id', exam.id).eq('active', true)
    assertRead(bankRes, 'training_exam_questions')
    bankCount = bankRes.count ?? 0
  }

  const completed = new Set<string>((progress ?? []).map((r: any) => r.lesson_id))
  const signed = new Set<string>((acks ?? []).map((r: any) => r.lesson_id))
  const lessonsComplete =
    lessonIds.every((id: string) => completed.has(id)) && ackIds.every((id: string) => signed.has(id))

  const summaries: ExamAttemptSummary[] = (attempts ?? []).map((a: any) => ({
    id: a.id, scorePct: a.score_pct, passed: a.passed, submittedAt: a.submitted_at,
  }))
  const passed = summaries.some((a) => a.passed)
  const bestScorePct = summaries.reduce<number | null>(
    (best, a) => (a.scorePct == null ? best : best == null ? a.scorePct : Math.max(best, a.scorePct)), null)

  const toc = buildModuleToc({
    moduleId, moduleTitle: mod.title, lessons: (lessons ?? []) as any,
    completedLessonIds: completed, signedAckLessonIds: signed,
    hasExam: true, examPassed: passed, current: { kind: 'exam' },
    as: preview && previewEmployeeId ? previewEmployeeId : undefined,
  })

  return {
    moduleId, moduleTitle: mod.title, examId: exam.id,
    passPct: exam.pass_pct, drawCount: exam.draw_count, questionBankSize: bankCount ?? 0,
    timeLimitSeconds: exam.time_limit_seconds ?? null, attemptsBeforeAlert: exam.attempts_before_alert,
    showAnswersPolicy: exam.show_answers_policy, lessonsComplete, bestScorePct, passed,
    attempts: summaries, toc, preview,
  }
}

/** Per-module certification history (newest cycle first) for the My Records view. */
export async function getGuardCertifications(previewEmployeeId?: string): Promise<GuardCertificationRow[]> {
  const viewer = await resolveViewer()
  const { employeeId } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return []
  const { supabase } = viewer
  const rowsRes = await supabase
    .from('training_module_completions')
    .select('module_id, curriculum_id, cycle, source, completed_at, superseded_at')
    .eq('employee_id', employeeId)
    .not('completed_at', 'is', null)
    .order('completed_at', { ascending: false, nullsFirst: false })
  assertRead(rowsRes, 'training_module_completions')
  const cycles = (rowsRes.data ?? []) as Pick<TrainingModuleCompletion, 'module_id' | 'curriculum_id' | 'cycle' | 'source' | 'completed_at' | 'superseded_at'>[]
  if (cycles.length === 0) return []

  const moduleIds = [...new Set(cycles.map((c) => c.module_id))]
  const modsRes = await supabase.from('training_modules')
    .select('id, title, refresher_interval_value, refresher_interval_unit').in('id', moduleIds)
  assertRead(modsRes, 'training_modules')
  const modById = new Map<string, any>((modsRes.data ?? []).map((m: any) => [m.id, m]))
  const certCtx = await loadCadenceContextOrDefaults(
    createAdminClient() as any,
    employeeId ? [employeeId] : [],
    cycles.map((c) => c.curriculum_id),
    'training-certifications',
  )
  const nowTs = Date.now()
  // Read the tunable window with the SERVICE-ROLE client, not the guard's session client:
  // app_settings is admin-only RLS, so the guard's client returns null → silent fallback to
  // 14, and this "My Records" page would disagree with the sweep/lens once the owner tunes
  // it. Mirrors the certCtx admin client above + getGuardPortalHome.
  const dueSoonDays = await getRefresherDueSoonDays(createAdminClient() as any)
  return cycles.map((c) => {
    const mod = modById.get(c.module_id)
    // Due/recert state only meaningful for the CURRENT (non-superseded) cycle.
    const isCurrent = c.superseded_at === null
    const cadence = certCtx.cadenceFor(employeeId, c.curriculum_id, c.module_id, {
      value: mod?.refresher_interval_value ?? null,
      unit: mod?.refresher_interval_unit ?? null,
    })
    const dueAt = (isCurrent && c.completed_at && cadence.value && cadence.unit)
      ? effectiveDueAt(c.completed_at, cadence.value, cadence.unit)
      : null
    return {
      moduleId: c.module_id, moduleTitle: mod?.title ?? '',
      cycle: c.cycle, source: c.source,
      completedAt: c.completed_at, dueAt, recertState: recertState(dueAt, nowTs, dueSoonDays),
      superseded: !isCurrent,
    }
  })
}

/** Completed curricula (for the My Records curriculum-certificate links). */
export async function getGuardCurriculumCertifications(
  previewEmployeeId?: string,
): Promise<{ curriculumId: string; name: string; completedAt: string }[]> {
  const viewer = await resolveViewer()
  const { employeeId } = resolveTarget(viewer, previewEmployeeId)
  if (!employeeId) return []
  const res = await viewer.supabase
    .from('training_enrollments')
    .select('curriculum_id, completed_at, training_curricula!inner(name)')
    .eq('employee_id', employeeId)
    .eq('status', 'complete')
    .not('completed_at', 'is', null)
    .order('completed_at', { ascending: false })
  assertRead(res, 'training_enrollments')
  return ((res.data ?? []) as any[]).map((r) => ({
    curriculumId: r.curriculum_id,
    name: r.training_curricula?.name ?? 'Training curriculum',
    completedAt: r.completed_at,
  }))
}
