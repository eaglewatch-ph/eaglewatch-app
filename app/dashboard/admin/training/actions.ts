'use server'

import { revalidatePath } from 'next/cache'
import { unstable_rethrow } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit, requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { parseQuestionImport } from '@/lib/training/question-import'
import { validateModuleForPublish } from '@/lib/training/module-validation'
import { audioExt, buildAudioPath, ALLOWED_AUDIO_EXTS } from '@/lib/training/audio-upload'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { resolveAuditContext } from '@/lib/audit-log'
import { buildCadenceRowPayload, type CadenceExpected, type CadenceRow } from '@/lib/training/cadence-write'
import type { CadenceClearImpact } from '@/lib/training/cadence-preview'
import { POSITION_ORDER, type Position } from '@/lib/allowance/types'
import type { LessonType, ModuleStatus, TrainingExamQuestion } from '@/types/training'
import { isUuid, logId } from '@/lib/uuid'
import type { RetroLockChange } from '@/lib/training/retro-admin'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }
const ROUTE = '/dashboard/admin/training'
// No revalidatePath in these writes: every caller router.refresh()es on success
// and after any attempt that may have written (returned partial failure or a
// rejected call), and a revalidatePath in an action makes its response carry a
// second full render of the route. Kept: forceRetakeModule (its caller does not
// refresh on success) and createCurriculum (its caller only pushes, and on Next 16
// a push-only caller shows stale data on Back unless the action revalidated).

/** The DB CHECK training_modules_refresher_value_chk requires interval value+unit to be set
 *  or cleared TOGETHER (value ≥ 1). Validate the pair before writing so the admin gets a
 *  clear message instead of a raw Postgres constraint error. */
function validateInterval(value: number | null | undefined, unit: 'months' | 'days' | null | undefined): string | null {
  const hasValue = value !== null && value !== undefined
  const hasUnit = unit !== null && unit !== undefined
  if (hasValue !== hasUnit) return 'Set both a refresher interval number and a unit, or leave both blank.'
  if (hasValue && (!Number.isInteger(value) || (value as number) < 1)) return 'The refresher interval must be a whole number of at least 1.'
  return null
}

const MAX_VIDEO_URL_LENGTH = 2000

/** A lesson's video link must be an absolute http(s) URL (the lesson player embeds YouTube links and offers any other as
 *  an "open in a new tab" link). Returns the normalised URL, or a fixed message for the admin. */
function parseVideoUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const url = (raw ?? '').trim()
  if (!url) return { ok: false, error: 'Paste the video link first.' }
  if (url.length > MAX_VIDEO_URL_LENGTH) return { ok: false, error: 'That video link is too long.' }
  let parsed: URL
  try { parsed = new URL(url) } catch { return { ok: false, error: 'That does not look like a link. Paste the full video address, starting with https://' } }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'The video link must start with https:// or http://' }
  }
  // Store the normalised absolute form: `https:example.com/v` passes the check above but would open relative to the app page as typed.
  if (parsed.href.length > MAX_VIDEO_URL_LENGTH) return { ok: false, error: 'That video link is too long.' }
  return { ok: true, url: parsed.href }
}

export async function createModule(input: {
  curriculumId: string; title: string; isRequired: boolean
  refresherValue?: number | null; refresherUnit?: 'months' | 'days' | null; refresherScope?: 'full' | 'exam_only'
  contentLanguage: string; notebooklmUrl: string | null
}): Promise<Result<{ id: string }>> {
  const g = await requireAdminSectionEdit('training', 'create training modules'); if (!g.ok) return g
  if (!input.title.trim()) return { ok: false, error: 'Title is required.' }
  const ivErr = validateInterval(input.refresherValue, input.refresherUnit)
  if (ivErr) return { ok: false, error: ivErr }
  const admin: any = createAdminClient()
  const { data: maxRow } = await admin.from('training_modules')
    .select('position').eq('curriculum_id', input.curriculumId)
    .order('position', { ascending: false }).limit(1).maybeSingle()
  const position = (maxRow?.position ?? -1) + 1
  const { data, error } = await admin.from('training_modules').insert({
    curriculum_id: input.curriculumId, title: input.title.trim(), is_required: input.isRequired,
    refresher_interval_value: input.refresherValue ?? null,
    refresher_interval_unit: input.refresherUnit ?? null,
    refresher_scope: input.refresherScope ?? 'full',
    content_language: input.contentLanguage,
    notebooklm_url: input.notebooklmUrl, position,
  }).select('id').single()
  if (error) {
    console.error('[training] create module failed', { curriculumId: logId(input.curriculumId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not create the module. Please try again.') }
  }
  return { ok: true, data: { id: data.id } }
}

export async function updateModule(id: string, patch: {
  title?: string; isRequired?: boolean
  refresherValue?: number | null; refresherUnit?: 'months' | 'days' | null; refresherScope?: 'full' | 'exam_only'
  contentLanguage?: string; notebooklmUrl?: string | null
}): Promise<Result> {
  const g = await requireAdminSectionEdit('training', 'edit training modules'); if (!g.ok) return g
  const admin: any = createAdminClient()
  if (patch.title !== undefined && !patch.title.trim()) return { ok: false, error: 'Title is required.' }
  const row: Record<string, unknown> = {}
  if (patch.refresherValue !== undefined || patch.refresherUnit !== undefined) {
    const ivErr = validateInterval(patch.refresherValue, patch.refresherUnit)
    if (ivErr) return { ok: false, error: ivErr }
  }
  if (patch.title !== undefined) row.title = patch.title.trim()
  if (patch.isRequired !== undefined) row.is_required = patch.isRequired
  if (patch.refresherValue !== undefined) row.refresher_interval_value = patch.refresherValue
  if (patch.refresherUnit !== undefined) row.refresher_interval_unit = patch.refresherUnit
  if (patch.refresherScope !== undefined) row.refresher_scope = patch.refresherScope
  if (patch.contentLanguage !== undefined) row.content_language = patch.contentLanguage
  if (patch.notebooklmUrl !== undefined) row.notebooklm_url = patch.notebooklmUrl
  if (Object.keys(row).length === 0) return { ok: true }
  const { error } = await admin.from('training_modules').update(row).eq('id', id)
  if (error) {
    console.error('[training] update module failed', { moduleId: logId(id), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the module. Please try again.') }
  }
  return { ok: true }
}

/**
 * Admin force-retake: reopen a published module's CURRENT completed cycle for every guard who
 * is currently certified on it (optionally narrowed to one detachment), so they must re-certify.
 *
 * - `contentUpdate:true` bumps training_modules.version FIRST — that invalidates every guard's
 *   acknowledgement for the module (acks are version-gated), forcing a fresh signature even for
 *   exam_only scope. Use when the module content changed.
 * - `contentUpdate:false` ("cohort") reopens without a version bump — existing signatures stand;
 *   guards redo lessons/exam per the module's refresher_scope.
 *
 * The whole reopen is one database transaction (reopen_training_module): everyone targeted is reopened, the
 * version bumped and the audit row written, or nothing changes. `operationId` names one intended reopen: sending
 * it again (a retry after a lost reply) changes nothing and answers the recorded count with `replayed: true`.
 * Soft: reopen flips the curriculum enrollment back to in_progress but never gates duty.
 * Rate-limited (training_force_retake) because one call reaches many guards.
 */
export async function forceRetakeModule(moduleId: string, opts: {
  contentUpdate: boolean; operationId: string; detachmentId?: string | null
}): Promise<Result<{ count: number; replayed: boolean }>> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (!isUuid(opts.operationId)) return { ok: false, error: 'Nothing was changed. Please reload the page and try again.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('training_force_retake', `user:${user.id}`, { userId: user.id, resourceType: 'training_force_retake' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_force_retake').message }

  // The function writes the audit row inside the reopen's transaction, so the actor is resolved BEFORE the call; a session
  // read that fails comes back as 'anonymous' and is refused rather than recorded.
  const { actor, ip, userAgent } = await resolveAuditContext()
  if (actor.id !== user.id || actor.role === 'anonymous') {
    return { ok: false, error: 'Could not record who is re-opening the module, so nothing was changed. Please try again.' }
  }

  const admin: any = createAdminClient()
  const { data, error } = await admin.rpc('reopen_training_module', {
    p_module_id: moduleId, p_source: 'recert', p_bump_version: opts.contentUpdate, p_detachment_id: opts.detachmentId || null,
    p_audit: {
      actor_id: user.id, actor_email: actor.email ?? null, actor_role: actor.role, ip, user_agent: userAgent,
      operation_id: opts.operationId,
    },
  })
  if (error) {
    console.error('[training] force retake failed', { moduleId: logId(moduleId), code: error.code })
    // Only an error with a code is the database's answer (the transaction rolled back). Without one the reply was
    // lost on the way, and the reopen may have gone through.
    if (!error.code) return { ok: false, error: 'No answer came back, so the module may or may not have been re-opened. Please check before trying again.' }
    return { ok: false, error: userFacingDbError(error, 'Could not re-open the module, so nobody was re-opened. Please try again.') }
  }
  // NULL: the module is missing or not published.
  if (data === null) return { ok: false, error: 'Only a published module can be force-retaken.' }

  revalidatePath(ROUTE)
  return { ok: true, data: { count: data.reopened, replayed: data.replayed } }
}

export async function addLesson(input: {
  moduleId: string; type: LessonType; title: string
  videoUrl?: string | null; audioPath?: string | null; guideMarkdown?: string | null
  ackText?: string | null; ackRequiresSignature?: boolean; estMinutes?: number | null
}): Promise<Result<{ id: string }>> {
  const g = await requireAdminSectionEdit('training', 'add training lessons'); if (!g.ok) return g
  if (!input.title.trim()) return { ok: false, error: 'Lesson title is required.' }
  // Same link check as setLessonVideoUrl; a blank link stays allowed (the lesson row offers "Add link" later).
  let videoUrl = input.videoUrl ?? null
  if (input.type === 'video' && videoUrl !== null) {
    if (videoUrl.trim()) {
      const parsed = parseVideoUrl(videoUrl)
      if (!parsed.ok) return parsed
      videoUrl = parsed.url
    } else videoUrl = null
  }
  const admin: any = createAdminClient()
  const { data: maxRow } = await admin.from('training_lessons')
    .select('position').eq('module_id', input.moduleId)
    .order('position', { ascending: false }).limit(1).maybeSingle()
  const position = (maxRow?.position ?? -1) + 1
  const { data, error } = await admin.from('training_lessons').insert({
    module_id: input.moduleId, type: input.type, title: input.title.trim(), position,
    is_primary_modality: input.type === 'audio',
    video_url: videoUrl, audio_path: input.audioPath ?? null,
    guide_markdown: input.guideMarkdown ?? null, ack_text: input.ackText ?? null,
    ack_requires_signature: input.ackRequiresSignature ?? false, est_minutes: input.estMinutes ?? null,
  }).select('id').single()
  if (error) {
    console.error('[training] add lesson failed', { moduleId: logId(input.moduleId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not add the lesson. Please try again.') }
  }
  return { ok: true, data: { id: data.id } }
}

export async function deleteLesson(id: string): Promise<Result> {
  const g = await requireAdminSectionEdit('training', 'delete training lessons'); if (!g.ok) return g
  const admin: any = createAdminClient()
  const { error } = await admin.from('training_lessons').delete().eq('id', id)
  if (error) {
    console.error('[training] delete lesson failed', { lessonId: logId(id), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not delete the lesson. Please try again.') }
  }
  return { ok: true }
}

/**
 * Mint a one-time signed URL the browser uses to upload an audio file DIRECTLY
 * to Storage (bypassing the Vercel server-action body cap, so large NotebookLM
 * Audio Overviews work). The extension is re-validated server-side.
 */
export async function createAudioUploadUrl(input: {
  moduleId: string; lessonId: string; fileName: string
}): Promise<Result<{ path: string; token: string }>> {
  const g = await requireAdminSectionEdit('training', 'upload lesson audio'); if (!g.ok) return g
  const ext = audioExt(input.fileName)
  if (!ext || !(ALLOWED_AUDIO_EXTS as readonly string[]).includes(ext)) {
    return { ok: false, error: `Unsupported audio type. Use ${ALLOWED_AUDIO_EXTS.join(', ')}.` }
  }
  // The ids go straight into the storage key: a non-uuid one could carry a typed note into a Storage error message.
  if (!isUuid(input.moduleId) || !isUuid(input.lessonId)) {
    return { ok: false, error: 'Could not start the upload. Refresh the page and try again.' }
  }
  const path = buildAudioPath(input.moduleId, input.lessonId, input.fileName)
  const admin: any = createAdminClient()
  const { data, error } = await admin.storage.from('training-content')
    .createSignedUploadUrl(path, { upsert: true })
  if (error || !data?.token) {
    console.error('[training] audio upload url failed', { moduleId: logId(input.moduleId), lessonId: logId(input.lessonId), name: error?.name, statusCode: error?.statusCode })
    return { ok: false, error: userFacingDbError(error, 'Could not start the upload. Please try again.') }
  }
  return { ok: true, data: { path: data.path ?? path, token: data.token } }
}

/** Save the uploaded object's path onto the lesson. */
export async function setLessonAudio(input: { lessonId: string; audioPath: string }): Promise<Result> {
  const g = await requireAdminSectionEdit('training', 'attach lesson audio'); if (!g.ok) return g
  const admin: any = createAdminClient()
  const { error } = await admin.from('training_lessons')
    .update({ audio_path: input.audioPath }).eq('id', input.lessonId)
  if (error) {
    console.error('[training] attach lesson audio failed', { lessonId: logId(input.lessonId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not attach the audio to the lesson. Please try again.') }
  }
  return { ok: true }
}

/** Change the video link of an existing video lesson. */
export async function setLessonVideoUrl(input: { lessonId: string; videoUrl: string }): Promise<Result> {
  const g = await requireAdminSectionEdit('training', 'change lesson video links'); if (!g.ok) return g
  const parsed = parseVideoUrl(input.videoUrl)
  if (!parsed.ok) return parsed
  const admin: any = createAdminClient()
  const { data, error } = await admin.from('training_lessons')
    .update({ video_url: parsed.url }).eq('id', input.lessonId).eq('type', 'video').select('id').maybeSingle()
  if (error) return { ok: false, error: userFacingDbError(error, 'Could not save the video link. Please try again.') }
  if (!data) return { ok: false, error: 'That video lesson no longer exists. Refresh the page.' }
  return { ok: true }
}

/** 1-hour signed playback URL for an admin to preview a lesson's audio (drafts included). A READ:
 *  Training VIEW (plus the admin role) is enough, like the module list that shows the Preview button. */
export async function getLessonAudioSignedUrl(lessonId: string): Promise<Result<{ url: string }>> {
  const g = await requireSectionView('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Only admins can preview lesson audio' }
  const admin: any = createAdminClient()
  const { data: lesson } = await admin.from('training_lessons')
    .select('audio_path').eq('id', lessonId).maybeSingle()
  if (!lesson?.audio_path) return { ok: false, error: 'No audio on this lesson yet.' }
  const { data, error } = await admin.storage.from('training-content')
    .createSignedUrl(lesson.audio_path, 3600)
  if (error) console.error('[training] could not sign the lesson audio link', { lessonId: logId(lessonId), name: error.name, statusCode: error.statusCode })
  if (error || !data?.signedUrl) return { ok: false, error: userFacingDbError(error, 'Could not load audio. Please try again.') }
  return { ok: true, data: { url: data.signedUrl } }
}

/** Upsert the module's exam config, then swap its question bank from a pasted block (old questions are retired, never deleted). */
export async function importExam(input: {
  moduleId: string; passPct: number; drawCount: number; attemptsBeforeAlert: number
  timeLimitSeconds: number | null; showAnswersPolicy: 'after_pass' | 'always' | 'never'
  rawQuestions: string
}): Promise<Result<{ imported: number }>> {
  const g = await requireAdminSectionEdit('training', 'import exam questions'); if (!g.ok) return g

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`,
    { userId: user.id, resourceType: 'training_exam_import' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const parsed = parseQuestionImport(input.rawQuestions)
  if (parsed.errors.length) return { ok: false, error: parsed.errors.join(' ') }
  if (parsed.questions.length === 0) return { ok: false, error: 'No questions found in the pasted text.' }

  // ONE database call (training_import_exam): settings upsert, per-exam lock, old questions retired (never deleted:
  // attempts keep drawn_question_ids and answer review looks questions up by id), new questions inserted. One
  // transaction, so an error leaves the settings and the old bank untouched, and two imports run one after the other.
  const admin: any = createAdminClient()
  const questions = parsed.questions.map((q) => ({
    stem: q.stem, options: q.options, correct_key: q.correctKey, explanation: q.explanation ?? null, hint: q.hint ?? null,
  }))
  const { data: imported, error } = await admin.rpc('training_import_exam', {
    p_module_id: input.moduleId, p_pass_pct: input.passPct, p_draw_count: input.drawCount,
    p_attempts_before_alert: input.attemptsBeforeAlert, p_time_limit_seconds: input.timeLimitSeconds,
    p_show_answers_policy: input.showAnswersPolicy, p_questions: questions,
  })
  if (error) {
    console.error('[training] import exam save failed', { moduleId: logId(input.moduleId), code: error.code })
    return { ok: false, error: 'Import did not save. The exam settings and the previous questions are unchanged. Please try again.' }
  }

  return { ok: true, data: { imported: typeof imported === 'number' ? imported : questions.length } }
}

/** Toggle module status; publishing runs validateModuleForPublish first. */
export async function setModuleStatus(id: string, status: ModuleStatus): Promise<Result> {
  const g = await requireAdminSectionEdit('training', 'publish or unpublish training modules'); if (!g.ok) return g
  const admin: any = createAdminClient()

  if (status === 'published') {
    const { data: m, error: mErr } = await admin.from('training_modules')
      .select('is_required').eq('id', id).single()
    if (mErr) {
      console.error('[training] read module for publish failed', { moduleId: logId(id), code: mErr.code })
      return { ok: false, error: userFacingDbError(mErr, 'Could not check the module before publishing. Please try again.') }
    }
    if (!m) return { ok: false, error: 'Module not found.' }
    // A read that failed is not "none": it would refuse a good module, or publish one past the exam checks. A reply can
    // also fail with no error: status 0 (dropped request), or an empty 404, which arrives as 204 with no data and no count.
    const notChecked = (error: { code?: string; message?: string } | null) => {
      console.error('[training] check module for publish failed', { moduleId: logId(id), code: error?.code })
      return { ok: false as const, error: userFacingDbError(error, 'Could not check the module before publishing. Please try again.') }
    }
    const lessons = await admin.from('training_lessons')
      .select('id', { count: 'exact', head: true }).eq('module_id', id)
    if (lessons.error || lessons.status === 0 || lessons.count == null) return notChecked(lessons.error)
    // "required acknowledgement" means a lesson that actually requires a signature
    const acks = await admin.from('training_lessons')
      .select('id', { count: 'exact', head: true })
      .eq('module_id', id).eq('type', 'acknowledgement').eq('ack_requires_signature', true)
    if (acks.error || acks.status === 0 || acks.count == null) return notChecked(acks.error)
    const examRead = await admin.from('training_exams')
      .select('id, draw_count, pass_pct').eq('module_id', id).maybeSingle()
    // "No exam" is a 200 with no row; any other reply without a row did not read it.
    if (examRead.error || (!examRead.data && examRead.status !== 200)) return notChecked(examRead.error)
    const exam = examRead.data
    let questionCount = 0
    if (exam) {
      const questions = await admin.from('training_exam_questions')
        .select('id', { count: 'exact', head: true }).eq('exam_id', exam.id).eq('active', true)
      if (questions.error || questions.status === 0 || questions.count == null) return notChecked(questions.error)
      questionCount = questions.count
    }
    const v = validateModuleForPublish({
      lessonCount: lessons.count, hasExam: Boolean(exam), questionCount,
      drawCount: exam?.draw_count ?? 10, passPct: exam?.pass_pct ?? 80,
      isRequired: Boolean(m?.is_required), hasRequiredAck: acks.count > 0,
    })
    if (!v.ok) return { ok: false, error: v.reasons.join(' ') }
  }

  const { error } = await admin.from('training_modules').update({ status }).eq('id', id)
  if (error) {
    console.error('[training] set module status failed', { moduleId: logId(id), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not change the module status. Please try again.') }
  }
  return { ok: true }
}

/** Read back the full question bank for an exam so an admin can REVIEW it
 *  (stem, options, correct answer, hint, explanation) before publishing — the
 *  live draw path is unavailable for drafts and never returns correct_key.
 *  Admin-only via requireSectionEdit; service-role read (guards have no RLS
 *  read on training_exam_questions). */
export async function getExamQuestions(examId: string): Promise<Result<TrainingExamQuestion[]>> {
  const g = await requireAdminSectionEdit('training', 'view exam questions and answer keys'); if (!g.ok) return g
  const admin: any = createAdminClient()
  const { data, error } = await admin.from('training_exam_questions')
    .select('id, exam_id, position, stem, options, correct_key, explanation, hint, language, active')
    .eq('exam_id', examId).eq('active', true).order('position', { ascending: true })
  if (error) {
    console.error('[training] read exam questions failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not load the exam questions. Please try again.') }
  }
  return { ok: true, data: (data ?? []) as TrainingExamQuestion[] }
}

export async function addCurriculumAssignment(input: {
  curriculumId: string; detachmentId?: string | null; clientId?: string | null; position?: string | null
}): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  const targets = [input.detachmentId, input.clientId, input.position].filter(Boolean)
  if (targets.length !== 1) return { ok: false, error: 'Pick exactly one target (a detachment, a client, or a position).' }
  if (input.position && !POSITION_ORDER.includes(input.position as Position))
    return { ok: false, error: 'Unknown position.' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'training_assignment' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  const admin: any = createAdminClient()
  const { error } = await admin.from('training_curriculum_assignments').insert({
    curriculum_id: input.curriculumId,
    detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null,
    position: input.position ?? null,
    created_by: user.id,
  })
  if (error) {
    if (error.code === '23505') return { ok: false, error: 'That target is already assigned.' }
    console.error('[training] add curriculum assignment failed', { curriculumId: logId(input.curriculumId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not add the assignment. Please try again.') }
  }
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.assignment.add', resourceType: 'training_curricula', resourceId: input.curriculumId, metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, position: input.position ?? null } })
  return { ok: true }
}

export async function removeCurriculumAssignment(input: {
  curriculumId: string; detachmentId?: string | null; clientId?: string | null; position?: string | null
}): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  const targets = [input.detachmentId, input.clientId, input.position].filter(Boolean)
  if (targets.length !== 1) return { ok: false, error: 'Pick exactly one target to remove.' }
  const admin: any = createAdminClient()
  let qy = admin.from('training_curriculum_assignments').delete().eq('curriculum_id', input.curriculumId)
  qy = input.detachmentId ? qy.eq('detachment_id', input.detachmentId)
     : input.clientId ? qy.eq('client_id', input.clientId)
     : qy.eq('position', input.position)
  const { error } = await qy
  if (error) {
    console.error('[training] remove curriculum assignment failed', { curriculumId: logId(input.curriculumId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not remove the assignment. Please try again.') }
  }
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.assignment.remove', resourceType: 'training_curricula', resourceId: input.curriculumId, metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, position: input.position ?? null } })
  return { ok: true }
}

export async function createCurriculum(input: {
  key: string; name: string; description: string | null; appliesTo: string; showToAll?: boolean
}): Promise<Result<{ id: string }>> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'training_curriculum_create' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  const key = input.key.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_')
  if (!key) return { ok: false, error: 'Short code is required.' }
  if (!input.name.trim()) return { ok: false, error: 'Name is required.' }
  const admin: any = createAdminClient()
  const { data, error } = await admin.from('training_curricula').insert({
    key, name: input.name.trim(), description: input.description?.trim() || null,
    applies_to: input.appliesTo, is_default: false, show_to_all: input.showToAll ?? false, active: true,
  }).select('id').single()
  if (error) {
    if (error.code === '23505') return { ok: false, error: 'A curriculum with that short code already exists.' }
    console.error('[training] create curriculum failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not create the curriculum. Please try again.') }
  }
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.curriculum.create', resourceType: 'training_curricula', resourceId: data.id, metadata: { key, name: input.name.trim(), applies_to: input.appliesTo, show_to_all: input.showToAll ?? false } })
  revalidatePath(ROUTE)
  return { ok: true, data: { id: data.id } }
}

/** Rename / re-describe a curriculum. (Key, applies_to and show_to_all are
 *  structural — set at creation, not editable here.) */
export async function updateCurriculum(id: string, patch: {
  name?: string; description?: string | null
}): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'training_curriculum_update' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (patch.name !== undefined && !patch.name.trim()) return { ok: false, error: 'Name is required.' }
  const row: Record<string, unknown> = {}
  if (patch.name !== undefined) row.name = patch.name.trim()
  if (patch.description !== undefined) row.description = patch.description?.trim() || null
  if (Object.keys(row).length === 0) return { ok: true }
  const admin: any = createAdminClient()
  const { error } = await admin.from('training_curricula').update(row).eq('id', id)
  if (error) {
    console.error('[training] update curriculum failed', { curriculumId: logId(id), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the curriculum. Please try again.') }
  }
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.curriculum.update', resourceType: 'training_curricula', resourceId: id, metadata: row })
  return { ok: true }
}

/** Toggle the app-wide training completion gate mode.
 *  Admin-only: requireSectionEdit is permissive for non-admins (invariant #17),
 *  so we re-check isAdmin explicitly before this privileged settings write. */
export async function setTrainingGateMode(mode: 'off' | 'soft' | 'hard'): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (mode !== 'off' && mode !== 'soft' && mode !== 'hard') {
    return { ok: false, error: 'Invalid gate mode.' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  const limit = await gate('training_gate_settings', `user:${user.id}`, {
    userId: user.id, resourceType: 'training_gate_mode',
  })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { data: prevRow } = await admin
    .from('app_settings').select('value').eq('key', 'training.gate_mode').maybeSingle()
  const previous = prevRow?.value ?? 'soft'

  const { error } = await admin.from('app_settings').upsert(
    { key: 'training.gate_mode', value: mode, updated_at: new Date().toISOString() },
    { onConflict: 'key' },
  )
  if (error) {
    console.error('[training] save gate mode failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the training gate setting. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.gate_mode.change',
    resourceType: 'app_settings',
    resourceId: 'training.gate_mode',
    metadata: { before: previous, after: mode },
  })

  return { ok: true }
}

/** Retro-enforcement mode (off|soft|hard). Same admin + rate-limit + audit as setTrainingGateMode. 'hard' locks guards
 *  out at once, so it is confirmed on counts made here and written by `switchRetroToHard`. */
export async function setRetroEnforcementMode(mode: 'off' | 'soft' | 'hard', confirmed?: ConfirmedSwitch): Promise<LockWriteResult> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (mode !== 'off' && mode !== 'soft' && mode !== 'hard') return { ok: false, error: 'Invalid mode.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  if (mode === 'hard') return switchRetroToHard(createAdminClient(), user.id, confirmed)
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_mode' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { data: prev } = await admin.from('app_settings').select('value').eq('key', 'training.retro_enforcement_mode').maybeSingle()
  const { error } = await admin.from('app_settings').upsert(
    { key: 'training.retro_enforcement_mode', value: mode, updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) {
    console.error('[training] save retro mode failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the retroactive enforcement setting. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_enforcement.change', resourceType: 'app_settings', resourceId: 'training.retro_enforcement_mode', metadata: { before: prev?.value ?? 'soft', after: mode } })
  return { ok: true }
}

type LockCounts = { locked: number; newlyLocked: number }
// A switch to hard also confirms the grace period its box named.
type ConfirmedSwitch = LockCounts & { savedGrace: number }
/** A write that can lock guards out. `confirm` on a refusal: nothing was written, and sending the counts back (for a switch
 *  to hard, the grace period too) goes ahead. */
type LockWriteResult = { ok: true } | { ok: false; error: string; confirm?: LockCounts & { savedGrace: number } }

const SETTINGS_CHANGED = 'The training settings were changed by someone else just now, so nothing was changed here. Please try again.'

/** The switch to hard, written only through `training_switch_retro_hard`, which refuses when the saved mode or grace
 *  differs, or a curriculum was enforced, an exemption removed or a module's refresher interval or curriculum changed since
 *  they were read here. */
async function switchRetroToHard(admin: any, userId: string, confirmed: ConfirmedSwitch | undefined): Promise<LockWriteResult> {
  // Read once: the count is made on this reading and the write is compared with it, so a later change is refused.
  let basis
  try {
    const { getRetroSwitchBasis } = await import('@/lib/training/retro-admin')
    basis = await getRetroSwitchBasis()
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] retro switch basis did not load', { error: e })
    return { ok: false, error: 'The enforced curricula and exemptions could not be checked, so nothing was changed. Please try again.' }
  }
  const check = await lockRefusal(admin, { switchToHard: basis }, confirmed)
  if (check.refused) return check.refused
  const limit = await gate('training_gate_settings', `user:${userId}`, { userId, resourceType: 'training_retro_mode' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const { data: written, error } = await admin.rpc('training_switch_retro_hard', {
    ...check.expected,
    p_counted_curricula: basis.curriculumIds,
    p_counted_exemptions: basis.exemptions.map((x) => x.id),
    p_counted_modules: basis.modules.map((m) => ({ id: m.id, curriculum_id: m.curriculum_id, value: m.refresher_interval_value, unit: m.refresher_interval_unit })),
  })
  if (error) {
    console.error('[training] save retro mode failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the retroactive enforcement setting. Please try again.') }
  }
  if (written !== true) return { ok: false, error: SETTINGS_CHANGED }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_enforcement.change', resourceType: 'app_settings', resourceId: 'training.retro_enforcement_mode', metadata: { before: check.expected.p_expected_mode, after: 'hard' } })
  return { ok: true }
}

/** Why `change` must not be written yet (`refused`), or the saved values it may be written against (`expected`), which
 *  the database write checks again under a row lock. The SAVED mode and grace decide, never the card's copy: a switch
 *  to hard, or a tightening while in hard, is written only when the confirmed counts are the counts true now, and a switch
 *  only when the confirmed grace period is the saved one: equal counts can come from another period. A read that does
 *  not load writes nothing. `confirmed` comes from the browser, so only those exact numbers count. */
async function lockRefusal(
  admin: any, change: RetroLockChange, confirmed: (LockCounts & { savedGrace?: number }) | undefined,
): Promise<{ refused: Extract<LockWriteResult, { ok: false }>; expected?: undefined }
  | { refused?: undefined; expected: { p_expected_mode: string; p_expected_grace: number } }> {
  const { getTrainingDashboardSettingsStrict } = await import('@/lib/training/settings')
  let saved
  try {
    saved = await getTrainingDashboardSettingsStrict(admin)
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] saved retro settings did not load', { error: e })
    return { refused: { ok: false, error: 'The saved settings could not be checked, so nothing was changed. Please try again.' } }
  }
  const expected = { p_expected_mode: saved.retroEnforcementMode, p_expected_grace: saved.retroGraceDays }
  // A switch asks even when it restricts nobody today: the admin still turns on a lock.
  const asks = 'switchToHard' in change
    ? saved.retroEnforcementMode !== 'hard'
    : saved.retroEnforcementMode === 'hard' && ('enforceCurriculumId' in change || change.graceDays < saved.retroGraceDays)
  if (!asks) return { expected }

  const { getRetroLockPreview } = await import('@/lib/training/retro-admin')
  let fresh: LockCounts
  try {
    fresh = await getRetroLockPreview(change, saved)
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] retro lock preview did not load', { error: e })
    return { refused: { ok: false, error: 'The number of guards could not be checked, so nothing was changed. Please try again.' } }
  }
  if (confirmed?.locked === fresh.locked && confirmed.newlyLocked === fresh.newlyLocked
    && (!('switchToHard' in change) || confirmed.savedGrace === saved.retroGraceDays)) return { expected }
  return { refused: { ok: false, error: 'Confirm this change first. Nothing was changed.', confirm: { ...fresh, savedGrace: saved.retroGraceDays } } }
}

/** Mark a curriculum enforced / not enforced. */
export async function setCurriculumRetroEnforced(curriculumId: string, enabled: boolean, confirmed?: LockCounts): Promise<LockWriteResult> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  // The id goes into the preview's filter string, so only a real uuid is taken.
  if (!isUuid(curriculumId)) return { ok: false, error: 'Missing curriculum.' }
  // The write below chooses its path on this value: the string "false" would enforce.
  if (typeof enabled !== 'boolean') return { ok: false, error: 'Invalid value.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const admin: any = createAdminClient()
  const check = enabled ? await lockRefusal(admin, { enforceCurriculumId: curriculumId }, confirmed) : null
  if (check?.refused) return check.refused
  // After the check: an ask writes nothing, so it spends none of the write limit.
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_enforced' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const { data: written, error } = check
    ? await admin.rpc('training_write_retro_lock', { ...check.expected, p_grace: null, p_curriculum_id: curriculumId })
    : await admin.from('training_curricula').update({ retro_enforced: false }).eq('id', curriculumId)
  if (error) {
    console.error('[training] save curriculum retro flag failed', { curriculumId: logId(curriculumId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the retroactive enforcement setting for this curriculum. Please try again.') }
  }
  if (check && written !== true) return { ok: false, error: SETTINGS_CHANGED }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.curriculum_retro_enforced.change', resourceType: 'training_curricula', resourceId: curriculumId, metadata: { enabled } })
  return { ok: true }
}

/** Grace days before a hard retro lock engages (0–365). */
export async function setRetroGraceDays(days: number, confirmed?: LockCounts): Promise<LockWriteResult> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (!Number.isInteger(days) || days < 0 || days > 365) return { ok: false, error: 'Grace must be a whole number of days (0–365).' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const admin: any = createAdminClient()
  const check = await lockRefusal(admin, { graceDays: days }, confirmed)
  if (check.refused) return check.refused
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_grace' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const { data: written, error } = await admin.rpc('training_write_retro_lock', { ...check.expected, p_grace: days, p_curriculum_id: null })
  if (error) {
    console.error('[training] save retro grace days failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the grace period. Please try again.') }
  }
  if (written !== true) return { ok: false, error: SETTINGS_CHANGED }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_grace_days.change', resourceType: 'app_settings', resourceId: 'training.retro_grace_days', metadata: { before: String(check.expected.p_expected_grace), after: String(days) } })
  return { ok: true }
}

/** Owner-tunable "due soon" window: how many days before a refresher's due date it starts
 *  showing/nudging as due_soon. Drives BOTH the recert sweep (guard + supervisor nudges) and
 *  the portal badge + admin lenses, so they always agree (app-setting
 *  `training.refresher_due_soon_days`, clamped 1–365). Mirrors setRetroGraceDays. */
export async function setRefresherDueSoonDays(days: number): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (!Number.isInteger(days) || days < 1 || days > 365) return { ok: false, error: 'The reminder window must be a whole number of days (1–365).' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_refresher_due_soon' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { data: prev } = await admin.from('app_settings').select('value').eq('key', 'training.refresher_due_soon_days').maybeSingle()
  const { error } = await admin.from('app_settings').upsert(
    { key: 'training.refresher_due_soon_days', value: String(days), updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) {
    console.error('[training] save refresher due-soon days failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the refresher reminder window. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.refresher_due_soon_days.change', resourceType: 'app_settings', resourceId: 'training.refresher_due_soon_days', metadata: { before: prev?.value ?? '14', after: String(days) } })
  return { ok: true }
}

/** Add a (curriculum, detachment) exemption. */
export async function addRetroExemption(curriculumId: string, detachmentId: string, reason: string | null): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (!curriculumId || !detachmentId) return { ok: false, error: 'Pick both a curriculum and a detachment.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_exemption' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { error } = await admin.from('training_retro_exemptions').upsert(
    { curriculum_id: curriculumId, detachment_id: detachmentId, reason: reason?.trim() || null, created_by: user.id },
    { onConflict: 'curriculum_id,detachment_id' })
  if (error) {
    console.error('[training] add retro exemption failed', { curriculumId: logId(curriculumId), detachmentId: logId(detachmentId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not add the exemption. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_exemption.add', resourceType: 'training_retro_exemptions', resourceId: `${curriculumId}:${detachmentId}`, metadata: { curriculumId, detachmentId, reason: reason?.trim() || null } })
  return { ok: true }
}

/** Remove an exemption by id. */
export async function removeRetroExemption(id: string): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (!id) return { ok: false, error: 'Missing exemption.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_exemption' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { data: row } = await admin.from('training_retro_exemptions').select('curriculum_id, detachment_id').eq('id', id).maybeSingle()
  const { error } = await admin.from('training_retro_exemptions').delete().eq('id', id)
  if (error) {
    console.error('[training] remove retro exemption failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not remove the exemption. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_exemption.remove', resourceType: 'training_retro_exemptions', resourceId: id, metadata: { curriculumId: row?.curriculum_id ?? null, detachmentId: row?.detachment_id ?? null } })
  return { ok: true }
}

// ── Cadence overrides (PR6a track-level + PR6b per-module / never / bulk) ─────────────
// Unique key: (curriculum_id, module_id, detachment_id, client_id) nulls-not-distinct.
// "Upsert" = find existing matching row, then update or insert.

async function writeCadenceRow(admin: any, row: CadenceRow): Promise<{ ok: true } | { ok: false; error: string }> {
  let q = admin.from('training_cadence_overrides').select('id').eq('curriculum_id', row.curriculum_id)
  q = row.module_id ? q.eq('module_id', row.module_id) : q.is('module_id', null)
  // row is pre-validated by buildCadenceRowPayload: exactly one of detachment_id/client_id is non-null
  q = row.detachment_id
    ? q.eq('detachment_id', row.detachment_id).is('client_id', null)
    : q.eq('client_id', row.client_id).is('detachment_id', null)
  const { data: existing } = await q.maybeSingle()
  const { error } = existing
    ? await admin.from('training_cadence_overrides').update(row).eq('id', existing.id)
    : await admin.from('training_cadence_overrides').insert(row)
  if (error) {
    console.error('[training] write cadence override failed', { curriculumId: logId(row.curriculum_id), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the cadence override. Please try again.') }
  }
  return { ok: true }
}

/** What clearing one target's override (track-level when moduleId is null) would change right now, with the row it
 *  would remove, and the rules and due-soon window that was computed from (server only: never returned to the browser).
 *  null: that row is gone. THROWS when a read does not load. */
async function readCadenceClear(
  admin: any,
  key: { curriculumId: string; moduleId: string | null; detachmentId: string | null; clientId: string | null },
): Promise<{ expected: CadenceExpected; rules: unknown } | null> {
  const { loadCadenceClearCohort } = await import('@/lib/training/recert-admin')
  const { summarizeCadenceClear } = await import('@/lib/training/cadence-preview')
  const { buildCadenceContext } = await import('@/lib/training/cadence-context')
  const { readRefresherDueSoonValueStrict, parseDueSoonDays } = await import('@/lib/training/settings')
  const { curriculumId, moduleId, detachmentId, clientId } = key
  const [cohort, dueSoonValue] = await Promise.all([
    loadCadenceClearCohort(admin, { curriculumId, detachmentId, clientId }),
    readRefresherDueSoonValueStrict(admin),
  ])
  const row = cohort.overrides.find((o) => o.module_id === moduleId
    && (detachmentId ? o.detachment_id === detachmentId : o.client_id === clientId))
  if (!row) return null
  const impact = summarizeCadenceClear({
    ...cohort, curriculumId, moduleId, detachmentId, buildContext: buildCadenceContext, now: Date.now(), dueSoonDays: parseDueSoonDays(dueSoonValue),
  })
  return {
    expected: { id: row.id, mode: row.mode, value: row.refresher_interval_value, unit: row.refresher_interval_unit, impact },
    // The shape clear_training_cadence_override compares with the live rows.
    rules: {
      client_id: cohort.clientId,
      due_soon_value: dueSoonValue,
      modules: cohort.modules,
      overrides: cohort.overrides.map((o) => ({ id: o.id, module_id: o.module_id, detachment_id: o.detachment_id, client_id: o.client_id,
        mode: o.mode, value: o.refresher_interval_value, unit: o.refresher_interval_unit })),
    },
  }
}

/** Do two boxes say the same thing? The order of the resumed rules does not matter. */
function sameClearImpact(a: CadenceClearImpact, b: CadenceClearImpact): boolean {
  const said = (i: CadenceClearImpact) => [i.affectedGuards, i.dueNow, i.overdueNow,
    ...i.resumes.map((r) => `${r.value}:${r.unit}:${r.source}:${r.modules}`).sort()].join('|')
  return said(a) === said(b)
}

async function deleteCadenceRow(
  admin: any,
  key: { curriculumId: string; moduleId: string | null; detachmentId?: string | null; clientId?: string | null },
  expected: CadenceExpected,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Guard against a silent no-op: a `.eq('client_id', null)` becomes `client_id = NULL` (never true).
  if (!key.detachmentId && !key.clientId) return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }
  if (!(expected?.mode === 'interval' || expected?.mode === 'never')
    || !(expected.value === null || Number.isInteger(expected.value))
    || !(expected.unit === null || expected.unit === 'months' || expected.unit === 'days')
    || !(typeof expected.id === 'string' && expected.id)
    || ![expected.impact?.affectedGuards, expected.impact?.dueNow, expected.impact?.overdueNow].every(Number.isInteger)
    || !(Array.isArray(expected.impact.resumes) && expected.impact.resumes.every((r) => Number.isInteger(r?.modules)))) {
    return { ok: false, error: 'The setting to clear was not sent. Reload the page and try again.' }
  }
  const changed = { ok: false as const, error: 'This refresher setting, or what clearing it would do, changed after you opened the box. Nothing was cleared. Check it and try again.' }
  // The fallback rules live in other rows. They are re-read here to judge the box again; the database function then
  // compares them once more under locks and deletes in the same step.
  let rules: unknown
  try {
    const now = await readCadenceClear(admin, {
      curriculumId: key.curriculumId, moduleId: key.moduleId, detachmentId: key.detachmentId ?? null, clientId: key.clientId ?? null,
    })
    if (!now || now.expected.id !== expected.id || now.expected.mode !== expected.mode || now.expected.value !== expected.value
      || now.expected.unit !== expected.unit || !sameClearImpact(now.expected.impact, expected.impact)) return changed
    rules = now.rules
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] clear cadence re-read failed', { curriculumId: logId(key.curriculumId) }, e)
    return { ok: false, error: 'The setting could not be checked again. Nothing was cleared. Try again.' }
  }
  // The locks cover the refresher rules and the due-soon window: a guard finishing a module or changing site at that moment can still shift a count.
  const { data, error } = await admin.rpc('clear_training_cadence_override', {
    p_override_id: expected.id, p_curriculum_id: key.curriculumId, p_rules: rules,
  })
  if (!error && data === 'changed') return changed
  // Any other reply without an error is a lost one: it cannot say whether the row went.
  if (error || data !== 'cleared') {
    console.error('[training] clear cadence override failed', { curriculumId: logId(key.curriculumId), code: error?.code })
    return { ok: false, error: userFacingDbError(error, 'Could not clear the cadence override. Please try again.') }
  }
  return { ok: true }
}

/** Auth + rate-limit shared by every cadence write. Returns the admin client or an error. */
async function guardCadenceWrite(): Promise<{ ok: true; admin: any } | { ok: false; error: string }> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'training_cadence_override' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  return { ok: true, admin: createAdminClient() }
}

/** Track-level cadence override (whole track, module_id null) for a client OR detachment.
 *  PR6b: now mode-aware ('interval' | 'never'). */
export async function setAssignmentCadence(input: {
  curriculumId: string
  detachmentId?: string | null
  clientId?: string | null
  mode?: 'interval' | 'never'
  value?: number | null
  unit?: 'months' | 'days' | null
}): Promise<Result> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  const payload = buildCadenceRowPayload({ ...input, moduleId: null, mode: input.mode ?? 'interval' })
  if (!payload.ok) return payload
  const w = await writeCadenceRow(g.admin, payload.row)
  if (!w.ok) return w
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.cadence.set', resourceType: 'training_curricula', resourceId: input.curriculumId,
    metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, module_id: null, mode: payload.row.mode, value: payload.row.refresher_interval_value, unit: payload.row.refresher_interval_unit },
  })
  return { ok: true }
}

/** Remove the track-level cadence override (reverts to module defaults). */
export async function clearAssignmentCadence(input: {
  curriculumId: string
  detachmentId?: string | null
  clientId?: string | null
  expected: CadenceExpected
}): Promise<Result> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  const hasDet = !!input.detachmentId, hasClient = !!input.clientId
  if (hasDet === hasClient) return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }
  const d = await deleteCadenceRow(g.admin, { curriculumId: input.curriculumId, moduleId: null, detachmentId: input.detachmentId ?? null, clientId: input.clientId ?? null }, input.expected)
  if (!d.ok) return d
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.cadence.clear', resourceType: 'training_curricula', resourceId: input.curriculumId,
    metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, module_id: null },
  })
  return { ok: true }
}

/** Per-module cadence override (module_id set) for a client OR detachment. Beats track-level
 *  at the same target via the resolver's precedence. */
export async function setModuleCadence(input: {
  curriculumId: string
  moduleId: string
  detachmentId?: string | null
  clientId?: string | null
  mode?: 'interval' | 'never'
  value?: number | null
  unit?: 'months' | 'days' | null
}): Promise<Result> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  if (!input.moduleId) return { ok: false, error: 'Pick a module.' }
  const payload = buildCadenceRowPayload({ ...input, mode: input.mode ?? 'interval' })
  if (!payload.ok) return payload
  const w = await writeCadenceRow(g.admin, payload.row)
  if (!w.ok) return w
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.cadence.module.set', resourceType: 'training_curricula', resourceId: input.curriculumId,
    metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, module_id: input.moduleId, mode: payload.row.mode, value: payload.row.refresher_interval_value, unit: payload.row.refresher_interval_unit },
  })
  return { ok: true }
}

/** Remove a per-module cadence override. */
export async function clearModuleCadence(input: {
  curriculumId: string
  moduleId: string
  detachmentId?: string | null
  clientId?: string | null
  expected: CadenceExpected
}): Promise<Result> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  if (!input.moduleId) return { ok: false, error: 'Pick a module.' }
  const hasDet = !!input.detachmentId, hasClient = !!input.clientId
  if (hasDet === hasClient) return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }
  const d = await deleteCadenceRow(g.admin, { curriculumId: input.curriculumId, moduleId: input.moduleId, detachmentId: input.detachmentId ?? null, clientId: input.clientId ?? null }, input.expected)
  if (!d.ok) return d
  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.cadence.module.clear', resourceType: 'training_curricula', resourceId: input.curriculumId,
    metadata: { detachment_id: input.detachmentId ?? null, client_id: input.clientId ?? null, module_id: input.moduleId },
  })
  return { ok: true }
}

/** Dry-run: how the proposed cadence would land on the matched cohort's live completions.
 *  No writes. Backs the §6.2 preview confirm step. */
export async function previewCadenceImpact(input: {
  curriculumId: string
  moduleId?: string | null
  detachmentId?: string | null
  clientId?: string | null
  mode: 'interval' | 'never'
  value?: number | null
  unit?: 'months' | 'days' | null
}): Promise<Result<{ affectedGuards: number; dueNow: number; overdueNow: number }>> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  const hasDet = !!input.detachmentId, hasClient = !!input.clientId
  if (hasDet === hasClient) return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }

  let proposed: { value: number; unit: 'months' | 'days' } | null = null
  if (input.mode === 'interval') {
    const ivErr = validateInterval(input.value ?? null, input.unit ?? null)
    if (ivErr) return { ok: false, error: ivErr }
    if (input.value == null || input.unit == null) return { ok: false, error: 'Set both a refresher interval number and a unit.' }
    proposed = { value: input.value, unit: input.unit }
  }

  const { loadCohortCompletions } = await import('@/lib/training/recert-admin')
  const { summarizeCadenceImpact } = await import('@/lib/training/cadence-preview')
  const { getRefresherDueSoonDaysStrict } = await import('@/lib/training/settings')
  try {
    const [completions, dueSoonDays] = await Promise.all([
      loadCohortCompletions(g.admin, {
        curriculumId: input.curriculumId, moduleId: input.moduleId ?? null,
        detachmentId: input.detachmentId ?? null, clientId: input.clientId ?? null,
      }),
      getRefresherDueSoonDaysStrict(g.admin),
    ])
    return { ok: true, data: summarizeCadenceImpact(completions, proposed, Date.now(), dueSoonDays) }
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] cadence preview read failed', { curriculumId: logId(input.curriculumId) }, e)
    return { ok: false, error: 'The preview could not be loaded. Nothing was changed. Try again.' }
  }
}

/** Dry-run: what removing one cadence override (track-level when moduleId is null) would change for its target.
 *  No writes. Backs the confirm box before a clear; `expected` is the row it judged, for the clear to match. */
export async function previewCadenceClear(input: {
  curriculumId: string
  moduleId?: string | null
  detachmentId?: string | null
  clientId?: string | null
}): Promise<Result<CadenceClearImpact & { expected: CadenceExpected }>> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  const hasDet = !!input.detachmentId, hasClient = !!input.clientId
  if (hasDet === hasClient) return { ok: false, error: 'Pick exactly one target — a detachment or a client.' }

  try {
    const now = await readCadenceClear(g.admin, {
      curriculumId: input.curriculumId, moduleId: input.moduleId ?? null,
      detachmentId: input.detachmentId ?? null, clientId: input.clientId ?? null,
    })
    if (!now) {
      return { ok: false, error: 'That refresher setting was already removed. Nothing was changed. Reload the page to see the current settings.' }
    }
    return { ok: true, data: { ...now.expected.impact, expected: now.expected } }
  } catch (e) {
    unstable_rethrow(e)
    console.error('[training] cadence clear preview read failed', { curriculumId: logId(input.curriculumId) }, e)
    return { ok: false, error: 'The preview could not be loaded. Nothing was changed. Try again.' }
  }
}

/** Apply one cadence to many targets at once (track-level when moduleId is null, else per-module).
 *  Validates every target first (all-or-nothing on bad input), writes each, then ONE audit event. */
export async function bulkSetCadence(input: {
  curriculumId: string
  moduleId?: string | null
  targets: { detachmentId?: string | null; clientId?: string | null }[]
  mode: 'interval' | 'never'
  value?: number | null
  unit?: 'months' | 'days' | null
}): Promise<Result<{ count: number }>> {
  const g = await guardCadenceWrite(); if (!g.ok) return g
  if (!input.targets || input.targets.length === 0) return { ok: false, error: 'Pick at least one target.' }

  // Validate & shape every row up front — reject the whole batch on any bad input.
  const rows: CadenceRow[] = []
  for (const t of input.targets) {
    const payload = buildCadenceRowPayload({
      curriculumId: input.curriculumId, moduleId: input.moduleId ?? null,
      detachmentId: t.detachmentId ?? null, clientId: t.clientId ?? null,
      mode: input.mode, value: input.value ?? null, unit: input.unit ?? null,
    })
    if (!payload.ok) return payload
    rows.push(payload.row)
  }

  let count = 0
  for (const row of rows) {
    const w = await writeCadenceRow(g.admin, row)
    if (!w.ok) return { ok: false, error: w.error }
    count++
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({
    action: 'training.cadence.bulk_set', resourceType: 'training_curricula', resourceId: input.curriculumId,
    metadata: {
      module_id: input.moduleId ?? null, mode: input.mode, value: input.value ?? null, unit: input.unit ?? null,
      target_count: count,
      targets: input.targets.map((t) => ({ detachment_id: t.detachmentId ?? null, client_id: t.clientId ?? null })),
    },
  })
  return { ok: true, data: { count } }
}

/** Schedule (or clear) an automatic soft→hard flip. Pass null to clear. */
export async function setRetroScheduledHardAt(iso: string | null): Promise<Result> {
  const g = await requireSectionEdit('training'); if (!g.ok) return g
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required.' }
  if (iso !== null) {
    const t = Date.parse(iso)
    if (Number.isNaN(t)) return { ok: false, error: 'Invalid date.' }
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('training_gate_settings', `user:${user.id}`, { userId: user.id, resourceType: 'training_retro_schedule' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'training_gate_settings').message }

  const admin: any = createAdminClient()
  const { data: prev } = await admin.from('app_settings').select('value').eq('key', 'training.retro_enforcement_scheduled_hard_at').maybeSingle()
  const { error } = await admin.from('app_settings').upsert(
    { key: 'training.retro_enforcement_scheduled_hard_at', value: iso ?? '', updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) {
    console.error('[training] save retro hard-enforcement date failed', { code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save the hard-enforcement date. Please try again.') }
  }

  const { logAuditEvent } = await import('@/lib/audit-log')
  await logAuditEvent({ action: 'training.retro_scheduled_hard_at.change', resourceType: 'app_settings', resourceId: 'training.retro_enforcement_scheduled_hard_at', metadata: { before: prev?.value ?? null, after: iso } })
  return { ok: true }
}
