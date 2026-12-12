// lib/training/completion.ts
import 'server-only'
import { computeCurriculumProgress, type PortalModuleInput } from '@/lib/training/portal-progress'
import { examPassedInCurrentCycle, latestTimestamp, currentVersionAckLessonIds } from '@/lib/training/recert'

/**
 * Recompute whether the guard has finished all REQUIRED published modules of
 * the given curriculum and, if so, flip their enrollment to 'complete'.
 * Idempotent. `admin` is a service-role client. Returns true when (now) complete.
 * The onboarding-completed admin notification fires ONLY for the default curriculum.
 */
export async function recomputeAndFlipEnrollment(
  admin: any, employeeId: string, curriculumId: string,
): Promise<boolean> {
  const { data: curriculum } = await admin
    .from('training_curricula').select('id, name, is_default').eq('id', curriculumId).eq('active', true)
    .maybeSingle()
  if (!curriculum) return false

  const { data: modules } = await admin
    .from('training_modules').select('id, is_required, refresher_scope, version')
    .eq('curriculum_id', curriculum.id).eq('status', 'published')
  const mods = (modules ?? []) as { id: string; is_required: boolean; refresher_scope: string; version: number }[]
  const moduleIds = mods.map((m) => m.id)
  if (moduleIds.length === 0) return false

  const [{ data: lessons }, { data: exams }, { data: progress }, { data: acks }, { data: passes }, { data: cycles }] =
    await Promise.all([
      admin.from('training_lessons').select('id, module_id, type, ack_requires_signature').in('module_id', moduleIds),
      admin.from('training_exams').select('id, module_id').in('module_id', moduleIds),
      admin.from('training_lesson_progress').select('lesson_id, status, completed_at').eq('employee_id', employeeId).eq('status', 'completed'),
      admin.from('training_acknowledgements').select('lesson_id, ack_at, content_version').eq('employee_id', employeeId),
      admin.from('training_exam_attempts').select('exam_id, submitted_at').eq('employee_id', employeeId).eq('passed', true),
      admin.from('training_module_completions').select('id, module_id, cycle, started_at, completed_at')
        .eq('employee_id', employeeId).in('module_id', moduleIds).is('superseded_at', null),
    ])

  const examModuleByExam = new Map<string, string>((exams ?? []).map((e: any) => [e.id, e.module_id]))
  const examModuleIds = new Set<string>((exams ?? []).map((e: any) => e.module_id))
  // current cycle row per module (for cycle-scoping + stamping)
  const currentByModule = new Map<string, { id: string; cycle: number; started_at: string; completed_at: string | null }>()
  for (const c of (cycles ?? [])) currentByModule.set(c.module_id, c)
  // passing exam submitted_at grouped by module
  const passTimesByModule = new Map<string, (string | null)[]>()
  for (const p of (passes ?? [])) {
    const mid = examModuleByExam.get(p.exam_id); if (!mid) continue
    const arr = passTimesByModule.get(mid) ?? []; arr.push(p.submitted_at); passTimesByModule.set(mid, arr)
  }
  const passedExamModuleIds = new Set<string>()
  for (const mid of examModuleIds) {
    const started = currentByModule.get(mid)?.started_at ?? null
    if (examPassedInCurrentCycle(passTimesByModule.get(mid) ?? [], started)) passedExamModuleIds.add(mid)
  }

  const completedLessonIds = new Set<string>((progress ?? []).map((r: any) => r.lesson_id))
  const versionByModule = new Map<string, number>(mods.map((m) => [m.id, m.version]))
  const moduleVersionByLesson = new Map<string, number>(
    (lessons ?? []).map((l: any) => [l.id, versionByModule.get(l.module_id) ?? 1]))
  const signedAckLessonIds = currentVersionAckLessonIds((acks ?? []) as any, moduleVersionByLesson)
  const completedAtByLesson = new Map<string, string | null>((progress ?? []).map((r: any) => [r.lesson_id, r.completed_at]))
  const ackAtByLesson = new Map<string, string | null>((acks ?? []).map((r: any) => [r.lesson_id, r.ack_at]))

  const lessonsByModule = new Map<string, any[]>()
  for (const l of (lessons ?? [])) {
    const arr = lessonsByModule.get(l.module_id) ?? []; arr.push(l); lessonsByModule.set(l.module_id, arr)
  }
  const input: PortalModuleInput[] = mods.map((m) => {
    const mls = lessonsByModule.get(m.id) ?? []
    return {
      id: m.id, isRequired: m.is_required, hasExam: examModuleIds.has(m.id),
      lessonIds: mls.map((l) => l.id),
      requiredAckLessonIds: mls.filter((l) => l.type === 'acknowledgement' && l.ack_requires_signature).map((l) => l.id),
    }
  })
  const { requiredComplete, perModule } = computeCurriculumProgress({
    modules: input, completedLessonIds, signedAckLessonIds, passedExamModuleIds,
  })
  const stateByModule = new Map<string, string>(perModule.map((p) => [p.moduleId, p.state]))

  // Write/stamp a completion row for each module that is complete in its current cycle.
  const nowIso = new Date().toISOString()
  for (const m of mods) {
    if (stateByModule.get(m.id) !== 'complete') continue
    const cur = currentByModule.get(m.id)
    if (cur && cur.completed_at) continue   // already recorded for this cycle
    const mls = lessonsByModule.get(m.id) ?? []
    const passTimes = examPassedInCurrentCycle(passTimesByModule.get(m.id) ?? [], cur?.started_at ?? null)
      ? (passTimesByModule.get(m.id) ?? []) : []
    const completedAt = latestTimestamp([
      ...mls.map((l: any) => completedAtByLesson.get(l.id) ?? null),
      ...mls.map((l: any) => ackAtByLesson.get(l.id) ?? null),
      ...passTimes,
    ]) ?? nowIso
    if (cur) {
      const { error: updErr } = await admin.from('training_module_completions')
        .update({ completed_at: completedAt, content_version: m.version }).eq('id', cur.id)
      if (updErr) console.error('[recomputeAndFlipEnrollment] completion stamp update failed', { error: updErr, employeeId, moduleId: m.id, cycleId: cur.id })
    } else {
      const { error: upsErr } = await admin.from('training_module_completions').upsert({
        employee_id: employeeId, module_id: m.id, curriculum_id: curriculum.id,
        cycle: 1, source: 'initial', refresher_scope: m.refresher_scope,
        content_version: m.version, started_at: completedAt, completed_at: completedAt,
      }, { onConflict: 'employee_id,module_id,cycle', ignoreDuplicates: true })
      if (upsErr) console.error('[recomputeAndFlipEnrollment] completion stamp upsert failed', { error: upsErr, employeeId, moduleId: m.id })
    }
  }

  if (!requiredComplete) return false

  const { data: flipped } = await admin.from('training_enrollments')
    .update({ status: 'complete', completed_at: new Date().toISOString() })
    .eq('employee_id', employeeId).eq('curriculum_id', curriculum.id).neq('status', 'complete')
    .select('id')
  if (flipped && flipped.length > 0 && curriculum.is_default) {
    const { data: emp } = await admin
      // pii-read: service-role — every caller passes createAdminClient(); the request is scoped to the caller's own employeeId
      .from('employees').select('full_name, user_id, linked_user_ids, email, detachment_id')
      .eq('id', employeeId).maybeSingle()
    try {
      const { notifyAdmins } = await import('@/lib/notifications/admin-notify')
      await notifyAdmins({
        allFailed: 'queue',
        type: 'training.onboarding_completed', priority: 'low',
        resourceType: 'employees', resourceId: employeeId,
        title: 'Guard completed onboarding training',
        body: `${emp?.full_name ?? 'A guard'} has completed all required onboarding training.`,
        payload: { employee_id: employeeId },
      })
    } catch {
      // Notification is best-effort — never block the completion flip on it.
    }
    // The guard's OWN copy. Separate try so an admin-notify failure doesn't
    // swallow it (and vice versa) — same best-effort contract.
    try {
      await notifyGuardCompleted(admin, employeeId, curriculum.name ?? 'your onboarding training', emp)
    } catch {
      // Best-effort — never block the completion flip on it.
    }
  }
  return true
}

/** BEST-EFFORT: tell the GUARD they finished, in-app to their own login(s) (own user_id +
 *  any linked accounts), honoring the optional-notification opt-out; email fallback when the
 *  guard has no login at all. Mirrors fireGuardRefresherNotice / emailGuardRefresherNotice in
 *  lib/training/recert-sweep.ts. Never throws. */
async function notifyGuardCompleted(
  admin: any,
  employeeId: string,
  curriculumName: string,
  emp: { full_name?: string | null; user_id?: string | null; linked_user_ids?: string[] | null; email?: string | null; detachment_id?: string | null } | null,
): Promise<void> {
  const KIND = 'training.onboarding_completed_personal'
  const { resolveDispatch } = await import('@/lib/notifications/dispatch')
  const { OPTIONAL_NOTIFICATIONS } = await import('@/lib/guard-requests/types')

  const userIds = [...new Set(
    [emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean) as string[],
  )]

  // Registry-routed: disabling the kind silences this leg too, not just email.
  const dispatch = await resolveDispatch(
    'personal', KIND,
    { subjectGuardUserIds: userIds, detachmentId: emp?.detachment_id ?? null },
    'training',
  )
  if (dispatch.mode === 'skip') return
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds

  const optional = OPTIONAL_NOTIFICATIONS.has(KIND as any)
  for (const uid of targetIds) {
    try {
      if (optional) {
        const { data: pref } = await admin
          .from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
        if (((pref?.prefs ?? {}) as Record<string, boolean>)[KIND] === false) continue
      }
      const { error } = await admin.from('notifications').insert({
        recipient_id: uid,
        kind: KIND,
        related_guard_id: employeeId,
        related_detachment_id: emp?.detachment_id ?? null,
        payload: { employee_id: employeeId, curriculum_name: curriculumName },
      })
      if (error) throw error
    } catch (e) {
      console.error('[training-completion] guard notice failed', { employeeId, userId: uid, error: e })
    }
  }

  // Email is a fallback for guards with NO login at all — keyed on userIds, NOT on how many
  // in-app rows we managed to insert. Keying it on the insert count would mail a guard who
  // has a login and deliberately opted this kind OFF (the opt-out `continue`s without
  // inserting), silently overriding their preference. Mirrors the userIds.length === 0
  // branch in lib/training/recert-sweep.ts, including the env gate.
  if (userIds.length > 0 || !emp?.email) return
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') return
  try {
    const { getNotificationMeta } = await import('@/lib/notifications/registry')
    const meta = await getNotificationMeta('personal', KIND)
    if (!meta.enabled || !meta.channels.includes('email')) return
    const { sendEmail } = await import('@/lib/notifications/email')
    const { buildGuardCompletionEmailSubject, buildGuardCompletionEmailHtml } =
      await import('@/lib/training/completion-guard-email')
    const input = { guardName: emp.full_name ?? 'there', curriculumName }
    await sendEmail({
      to: emp.email,
      subject: buildGuardCompletionEmailSubject(input),
      html: buildGuardCompletionEmailHtml(input),
      log: { source: 'personal', kind: KIND, resourceType: 'employees', resourceId: employeeId },
      throttle: { source: 'personal', kind: KIND },
    })
  } catch (e) {
    console.error('[training-completion] guard email failed', { employeeId, error: e })
  }
}

/** Resolve the curriculum id that owns a module (for scoping a recompute). */
export async function curriculumIdForModule(admin: any, moduleId: string): Promise<string | null> {
  const { data } = await admin.from('training_modules').select('curriculum_id').eq('id', moduleId).maybeSingle()
  return data?.curriculum_id ?? null
}

/** Resolve the curriculum id that owns a lesson (via its module). */
export async function curriculumIdForLesson(admin: any, lessonId: string): Promise<string | null> {
  const { data } = await admin.from('training_lessons')
    .select('training_modules!inner(curriculum_id)').eq('id', lessonId).maybeSingle()
  return data?.training_modules?.curriculum_id ?? null
}
