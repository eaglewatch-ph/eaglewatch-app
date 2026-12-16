'use server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { resolveOpenKioskSession } from '@/lib/training/kiosk'
import { resolveEnrolledCurriculumIds } from '@/lib/training/assignment'
import { TrainingReadError } from '@/lib/training/read-error'
import { scoreAttempt } from '@/lib/training/exam-scoring'
import { recomputeAndFlipEnrollment, curriculumIdForModule, curriculumIdForLesson } from '@/lib/training/completion'
import type { ActionResult } from '@/types/training-auth'
import type { ExamDrawResult, ExamSubmitResult } from '@/types/training'

async function operator(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: 'Kiosk requires training-officer access.' }
  if (!g.access.isAdmin) return { ok: false, error: 'Kiosk requires training-officer access.' }
  return { ok: true, userId: g.access.userId }
}

async function limited(userId: string): Promise<ActionResult> {
  const r = await gate('training_kiosk_action', `user:${userId}`, { userId, resourceType: 'training_kiosk' })
  return r.allowed ? { ok: true } : { ok: false, error: rateLimitError(r, 'training_kiosk_action').message }
}

export async function startKioskSession(employeeId: string): Promise<ActionResult<{ sessionId: string }>> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const { data: emp } = await admin.from('employees').select('id').eq('id', employeeId).maybeSingle()
  if (!emp) return { ok: false, error: 'Guard not found.' }
  let curriculumIds: string[]
  try {
    curriculumIds = await resolveEnrolledCurriculumIds(admin, employeeId)
  } catch (e) {
    if (e instanceof TrainingReadError) return { ok: false, error: "Couldn't read this guard's training. Try again." }
    throw e
  }
  if (curriculumIds.length) {
    await admin.from('training_enrollments')
      .upsert(curriculumIds.map((curriculum_id) => ({ employee_id: employeeId, curriculum_id })),
              { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true })
  }
  const { data, error } = await admin.from('training_kiosk_sessions')
    .insert({ operator_user_id: op.userId, employee_id: employeeId }).select('id').single()
  if (error || !data) return { ok: false, error: error?.message ?? 'Could not start session.' }
  return { ok: true, data: { sessionId: data.id } }
}

export async function endKioskSession(sessionId: string): Promise<ActionResult> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const { error } = await admin.from('training_kiosk_sessions')
    .update({ ended_at: new Date().toISOString() }).eq('id', sessionId).is('ended_at', null)
  return error ? { ok: false, error: error.message } : { ok: true }
}

export async function kioskLessonMediaUrl(
  sessionId: string,
  lessonId: string,
): Promise<ActionResult<{ kind: 'audio' | 'video'; url: string }>> {
  const op = await operator(); if (!op.ok) return op
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const { data: lesson } = await admin.from('training_lessons')
    .select('type, video_url, audio_path, training_modules!inner(status)').eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published') return { ok: false, error: 'Lesson not available.' }
  if (lesson.type === 'video') {
    if (!lesson.video_url) return { ok: false, error: 'No video on this lesson.' }
    return { ok: true, data: { kind: 'video', url: lesson.video_url } }
  }
  if (lesson.type === 'audio') {
    if (!lesson.audio_path) return { ok: false, error: 'No audio on this lesson.' }
    const { data, error } = await admin.storage.from('training-content').createSignedUrl(lesson.audio_path, 3600)
    if (error || !data?.signedUrl) return { ok: false, error: error?.message ?? 'Could not load audio.' }
    return { ok: true, data: { kind: 'audio', url: data.signedUrl } }
  }
  return { ok: false, error: 'This lesson has no media.' }
}

export async function kioskMarkLessonComplete(sessionId: string, lessonId: string): Promise<ActionResult> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const { data: lesson } = await admin.from('training_lessons')
    .select('id, training_modules!inner(status)').eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published') return { ok: false, error: 'Lesson not available.' }
  const now = new Date().toISOString()
  const { error } = await admin.from('training_lesson_progress').upsert({
    employee_id: session.employee_id, lesson_id: lessonId, status: 'completed',
    progress_pct: 100, last_activity_at: now, completed_at: now,
  }, { onConflict: 'employee_id,lesson_id' })
  if (error) return { ok: false, error: error.message }
  const curriculumId = await curriculumIdForLesson(admin, lessonId)
  if (curriculumId) await recomputeAndFlipEnrollment(admin, session.employee_id, curriculumId).catch(() => {})
  return { ok: true }
}

export async function kioskSignAcknowledgement(
  sessionId: string,
  lessonId: string,
  signatureText: string | null = null,
): Promise<ActionResult> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const { data: lesson } = await admin.from('training_lessons')
    .select('id, type, ack_requires_signature, training_modules!inner(status, version)')
    .eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published' || lesson.type !== 'acknowledgement')
    return { ok: false, error: 'Acknowledgement not available.' }
  if (lesson.ack_requires_signature && !(signatureText ?? '').trim())
    return { ok: false, error: 'A signature is required.' }
  const version = lesson.training_modules?.version ?? 1
  const signature = signatureText?.trim().slice(0, 200) || null
  const { error: ackErr } = await admin.from('training_acknowledgements').upsert({
    employee_id: session.employee_id, lesson_id: lessonId, content_version: version, signature_text: signature,
  }, { onConflict: 'employee_id,lesson_id,content_version', ignoreDuplicates: true })
  if (ackErr) return { ok: false, error: ackErr.message }
  const now = new Date().toISOString()
  const { error: progErr } = await admin.from('training_lesson_progress').upsert({
    employee_id: session.employee_id, lesson_id: lessonId, status: 'completed',
    progress_pct: 100, last_activity_at: now, completed_at: now,
  }, { onConflict: 'employee_id,lesson_id' })
  if (progErr) return { ok: false, error: progErr.message }
  const curriculumId = await curriculumIdForLesson(admin, lessonId)
  if (curriculumId) await recomputeAndFlipEnrollment(admin, session.employee_id, curriculumId).catch(() => {})
  return { ok: true }
}

const KIOSK_DRAW_ERROR: Record<string, string> = {
  no_operator: 'Your kiosk session is not signed in.',
  bad_session: 'This guard session is no longer active.',
  exam_unavailable: 'This exam is not available.',
  no_questions: 'This exam has no questions yet.',
}

export async function kioskStartExam(
  sessionId: string,
  examId: string,
): Promise<ActionResult<ExamDrawResult>> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('draw_training_exam_kiosk', {
    p_exam_id: examId, p_employee_id: session.employee_id, p_kiosk_session_id: sessionId,
  })
  if (error) {
    const code = (error.message || '').match(/no_operator|bad_session|exam_unavailable|no_questions/)?.[0]
    return { ok: false, error: (code && KIOSK_DRAW_ERROR[code]) || 'Could not start the exam.' }
  }
  return {
    ok: true,
    data: {
      attemptId: data.attempt_id,
      timeLimitSeconds: data.time_limit_seconds ?? null,
      questions: data.questions ?? [],
    },
  }
}

export async function kioskSubmitExam(
  sessionId: string,
  attemptId: string,
  answers: Record<string, string>,
  timeTakenSeconds?: number,
): Promise<ActionResult<ExamSubmitResult>> {
  const op = await operator(); if (!op.ok) return op
  const rl = await limited(op.userId); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, op.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const { data: attempt } = await admin.from('training_exam_attempts')
    .select('id, employee_id, exam_id, drawn_question_ids, submitted_at, started_at')
    .eq('id', attemptId).maybeSingle()
  if (!attempt) return { ok: false, error: 'Attempt not found.' }
  if (attempt.employee_id !== session.employee_id) return { ok: false, error: 'Attempt does not belong to this guard.' }
  if (attempt.submitted_at) return { ok: false, error: 'This attempt was already submitted.' }
  const drawnIds: string[] = Array.isArray(attempt.drawn_question_ids) ? attempt.drawn_question_ids : []
  const { data: exam } = await admin.from('training_exams')
    .select('pass_pct, module_id, attempts_before_alert, show_answers_policy').eq('id', attempt.exam_id).maybeSingle()
  if (!exam) return { ok: false, error: 'Exam not found.' }
  const { data: qs } = await admin.from('training_exam_questions').select('id, correct_key').in('id', drawnIds)
  const correctByQuestion: Record<string, string> = {}
  for (const q of (qs ?? [])) correctByQuestion[q.id] = q.correct_key
  const cleanAnswers: Record<string, string> = {}
  for (const qid of drawnIds) {
    const v = (answers as Record<string, unknown>)?.[qid]
    if (typeof v === 'string') cleanAnswers[qid] = v
  }
  const result = scoreAttempt({
    drawnQuestionIds: drawnIds, answers: cleanAnswers, correctByQuestion, passPct: exam.pass_pct,
  })
  const elapsed = Math.max(0, Math.round((Date.now() - new Date(attempt.started_at).getTime()) / 1000))
  const timeTaken = typeof timeTakenSeconds === 'number' && timeTakenSeconds >= 0
    ? Math.min(Math.round(timeTakenSeconds), elapsed + 5) : elapsed
  const { data: updated, error: upErr } = await admin.from('training_exam_attempts').update({
    answers: cleanAnswers, score_pct: result.scorePct, passed: result.passed,
    submitted_at: new Date().toISOString(), time_taken_seconds: timeTaken,
  }).eq('id', attemptId).is('submitted_at', null).select('id')
  if (upErr) return { ok: false, error: upErr.message }
  // A concurrent submit won the race: zero rows matched, so do not re-count or re-flip enrollment.
  if (!updated || updated.length === 0) return { ok: false, error: 'This attempt was already submitted.' }
  if (result.passed) {
    const curriculumId = await curriculumIdForModule(admin, exam.module_id)
    if (curriculumId) await recomputeAndFlipEnrollment(admin, session.employee_id, curriculumId).catch(() => {})
  }
  const { count } = await admin.from('training_exam_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('employee_id', session.employee_id).eq('exam_id', attempt.exam_id).not('submitted_at', 'is', null)
  return {
    ok: true,
    data: {
      scorePct: result.scorePct, passed: result.passed, total: result.total, correct: result.correct,
      attemptNumber: count ?? 1, showAnswersPolicy: exam.show_answers_policy,
    },
  }
}
