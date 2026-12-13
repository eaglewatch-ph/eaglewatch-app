// app/dashboard/training/exam/actions.ts
'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findEmployeeIdForUserRead } from '@/lib/auth'
import { EMPLOYEE_LINK_UNVERIFIED } from '@/lib/auth/employee-link'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { scoreAttempt } from '@/lib/training/exam-scoring'
import { recomputeAndFlipEnrollment, curriculumIdForModule } from '@/lib/training/completion'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import type { ExamDrawResult, ExamSubmitResult, ExamReviewResult, ExamReviewItem } from '@/types/training'
import { logId } from '@/lib/uuid'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }
const HOME = '/dashboard/training'

async function currentEmployee(): Promise<
  { ok: true; userId: string; employeeId: string } | { ok: false; error: string }
> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in.' }
  const link = await findEmployeeIdForUserRead(supabase, user.id)
  // A failed read is "could not verify" (retry), never "no training profile linked" (#2096).
  if (link.readFailed) return { ok: false, error: EMPLOYEE_LINK_UNVERIFIED }
  const employeeId = link.employeeId
  if (!employeeId) return { ok: false, error: 'No training profile is linked to your account.' }
  return { ok: true, userId: user.id, employeeId }
}

async function limited(userId: string, resourceType: string): Promise<Result> {
  const r = await gate('default_server_action', `user:${userId}`, { userId, resourceType })
  return r.allowed ? { ok: true } : { ok: false, error: rateLimitError(r, 'default_server_action').message }
}

const DRAW_ERROR: Record<string, string> = {
  no_employee: 'No training profile is linked to your account.',
  exam_unavailable: 'This exam is not available.',
  no_questions: 'This exam has no questions yet. Please contact HR.',
}

/** Draw a fresh attempt for this exam. Server-side only; returns shuffled options, no answer key. */
// authz-ok: delegates — the draw_training_exam RPC derives the employee from
// auth.uid() and ignores any client-supplied employee id.
export async function startExamAttempt(examId: string): Promise<Result<ExamDrawResult>> {
  const me = await currentEmployee(); if (!me.ok) return me
  const rl = await limited(me.userId, 'training_exam_draw'); if (!rl.ok) return rl
  // Call the SECURITY DEFINER RPC as the GUARD (cookie client) so auth.uid()
  // resolves to them — the RPC omits correct_key by construction.
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('draw_training_exam', { p_exam_id: examId })
  if (error) {
    const code = (error.message || '').match(/no_employee|exam_unavailable|no_questions/)?.[0]
    return { ok: false, error: (code && DRAW_ERROR[code]) || 'Could not start the exam.' }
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

/** Score a submitted attempt server-side, freeze it, fan out the 3rd-fail alert. */
// authz-ok: self-scoped — rejects unless attempt.employee_id === me.employeeId.
export async function submitExamAttempt(
  attemptId: string,
  answers: Record<string, string>,
  timeTakenSeconds?: number,
): Promise<Result<ExamSubmitResult>> {
  const me = await currentEmployee(); if (!me.ok) return me
  const rl = await limited(me.userId, 'training_exam_submit'); if (!rl.ok) return rl
  const admin: any = createAdminClient()

  const { data: attempt } = await admin.from('training_exam_attempts')
    .select('id, employee_id, exam_id, drawn_question_ids, submitted_at, started_at')
    .eq('id', attemptId).maybeSingle()
  if (!attempt) return { ok: false, error: 'Attempt not found.' }
  if (attempt.employee_id !== me.employeeId) return { ok: false, error: 'This attempt is not yours.' }
  if (attempt.submitted_at) return { ok: false, error: 'This attempt was already submitted.' }

  const drawnIds: string[] = Array.isArray(attempt.drawn_question_ids) ? attempt.drawn_question_ids : []
  const { data: exam } = await admin.from('training_exams')
    .select('pass_pct, module_id, attempts_before_alert, show_answers_policy').eq('id', attempt.exam_id).maybeSingle()
  if (!exam) return { ok: false, error: 'Exam not found.' }

  // correct_key read with SERVICE ROLE only — never sent to the client.
  const { data: qs } = await admin.from('training_exam_questions').select('id, correct_key').in('id', drawnIds)
  const correctByQuestion: Record<string, string> = {}
  for (const q of (qs ?? [])) correctByQuestion[q.id] = q.correct_key

  // accept only answers for drawn questions
  const cleanAnswers: Record<string, string> = {}
  for (const qid of drawnIds) {
    const v = (answers as Record<string, unknown>)?.[qid]
    if (typeof v === 'string') cleanAnswers[qid] = v
  }

  const result = scoreAttempt({ drawnQuestionIds: drawnIds, answers: cleanAnswers, correctByQuestion, passPct: exam.pass_pct })
  const elapsed = Math.max(0, Math.round((Date.now() - new Date(attempt.started_at).getTime()) / 1000))
  const timeTaken = typeof timeTakenSeconds === 'number' && timeTakenSeconds >= 0
    ? Math.min(Math.round(timeTakenSeconds), elapsed + 5) : elapsed

  const { data: updated, error: upErr } = await admin.from('training_exam_attempts').update({
    answers: cleanAnswers, score_pct: result.scorePct, passed: result.passed,
    submitted_at: new Date().toISOString(), time_taken_seconds: timeTaken,
  }).eq('id', attemptId).is('submitted_at', null).select('id')   // double-submit race guard
  if (upErr) {
    console.error('[training] submit exam attempt failed', { attemptId: logId(attemptId), code: upErr.code })
    return { ok: false, error: userFacingDbError(upErr, 'Could not save your exam answers. Please try again.') }
  }
  // A concurrent submit won the race: zero rows matched, so do not re-count, re-notify or re-flip enrollment.
  if (!updated || updated.length === 0) return { ok: false, error: 'This attempt was already submitted.' }

  const { count } = await admin.from('training_exam_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('employee_id', me.employeeId).eq('exam_id', attempt.exam_id).not('submitted_at', 'is', null)
  const attemptNumber = count ?? 1

  // Fire EXACTLY once — on the Nth submitted attempt — so repeat fails past the
  // threshold don't flood the supervisor/HR inbox.
  if (!result.passed && attemptNumber === (exam.attempts_before_alert ?? 3)) {
    await fireExamFailedFinal(admin, me.employeeId, exam.module_id, attemptNumber)
  }
  if (result.passed) {
    const curriculumId = await curriculumIdForModule(admin, exam.module_id)
    if (curriculumId) await recomputeAndFlipEnrollment(admin, me.employeeId, curriculumId).catch(() => {})
  }

  revalidatePath(HOME)
  revalidatePath(`/dashboard/training/exam/${exam.module_id}`)
  return {
    ok: true,
    data: {
      scorePct: result.scorePct, passed: result.passed, total: result.total, correct: result.correct,
      attemptNumber, showAnswersPolicy: exam.show_answers_policy,
    },
  }
}

/** Notify the guard's supervisor + HR that a final exam attempt failed. */
async function fireExamFailedFinal(admin: any, employeeId: string, moduleId: string, attemptNumber: number): Promise<void> {
  const { data: emp } = await admin.from('employees')
    .select('full_name, guard_code, detachment_id').eq('id', employeeId).maybeSingle()
  const { data: mod } = await admin.from('training_modules').select('title').eq('id', moduleId).maybeSingle()
  const name = emp?.full_name ?? 'A guard'
  const title = `Training exam failed (attempt ${attemptNumber})`
  const body = `${name}${emp?.guard_code ? ` (${emp.guard_code})` : ''} failed the "${mod?.title ?? 'training'}" exam on attempt ${attemptNumber}.`
  const payload = { employee_id: employeeId, module_id: moduleId, attempt: attemptNumber }
  if (emp?.detachment_id) {
    await notifySupervisors({
      allFailed: 'queue',
      type: 'training.exam_failed_final', priority: 'high', detachmentId: emp.detachment_id, title, body, payload,
    }).catch(() => {})
  }
  await notifyAdmins({
    allFailed: 'queue',
    type: 'training.exam_failed_final', priority: 'high', resourceType: 'employees', resourceId: employeeId, title, body, payload,
  }).catch(() => {})
}

/** Policy-gated answer review for a submitted attempt. correct_key only crosses
 *  here when (policy='always') OR (policy='after_pass' AND passed). */
// authz-ok: self-scoped — rejects unless attempt.employee_id === me.employeeId.
export async function getExamReview(attemptId: string): Promise<Result<ExamReviewResult>> {
  const me = await currentEmployee(); if (!me.ok) return me
  const admin: any = createAdminClient()
  const { data: attempt } = await admin.from('training_exam_attempts')
    .select('employee_id, exam_id, drawn_question_ids, answers, score_pct, passed, submitted_at').eq('id', attemptId).maybeSingle()
  if (!attempt) return { ok: false, error: 'Attempt not found.' }
  if (attempt.employee_id !== me.employeeId) return { ok: false, error: 'This attempt is not yours.' }
  if (!attempt.submitted_at) return { ok: false, error: 'This attempt has not been submitted.' }

  const { data: exam } = await admin.from('training_exams').select('show_answers_policy').eq('id', attempt.exam_id).maybeSingle()
  const policy = exam?.show_answers_policy ?? 'after_pass'
  if (policy === 'never') return { ok: true, data: { allowed: false, reason: 'never' } }
  if (policy === 'after_pass' && !attempt.passed) return { ok: true, data: { allowed: false, reason: 'not_passed' } }

  const drawnIds: string[] = Array.isArray(attempt.drawn_question_ids) ? attempt.drawn_question_ids : []
  const { data: qs } = await admin.from('training_exam_questions')
    .select('id, stem, options, correct_key, explanation').in('id', drawnIds)
  const byId = new Map<string, any>((qs ?? []).map((q: any) => [q.id, q]))
  const answers: Record<string, string> = attempt.answers ?? {}
  const items: ExamReviewItem[] = drawnIds.map((qid) => {
    const q = byId.get(qid)
    const chosenKey = answers[qid] ?? null
    return {
      id: qid, stem: q?.stem ?? '', options: q?.options ?? [],
      correctKey: q?.correct_key ?? '', chosenKey,
      isCorrect: chosenKey != null && chosenKey === q?.correct_key,
      explanation: q?.explanation ?? null,
    }
  })
  return { ok: true, data: { allowed: true, scorePct: attempt.score_pct ?? 0, passed: Boolean(attempt.passed), items } }
}
