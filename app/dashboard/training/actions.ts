'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findEmployeeIdForUserRead, getMyEmployeeId, getMyActiveRoles } from '@/lib/auth'
import { EMPLOYEE_LINK_UNVERIFIED } from '@/lib/auth/employee-link'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { enrollInTargetedCurricula, enrollmentSyncIsFresh, stampEnrollmentSync } from '@/lib/training/enroll'
import { recomputeAndFlipEnrollment, curriculumIdForLesson } from '@/lib/training/completion'
import { reopenModule } from '@/lib/training/reopen'
import { isAdminRole } from '@/lib/roles'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { logId } from '@/lib/uuid'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }
// retakeModule does not revalidatePath: its caller router.refresh()es on success and after
// any attempt that may have written, and a revalidate makes the response carry a second
// full render. markLessonComplete / signAcknowledgement are the push-only exception: on
// Next 16 Back shows stale data unless the action revalidated, so each revalidates the
// lesson page on its SUCCESS return only (sign's returned failure makes the caller refresh).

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

/** Idempotently enroll the guard in EVERY curriculum currently assigned to them
 *  (default ⋃ detachment-targeted ⋃ client-targeted). Safe to call on every Home
 *  load. Self-heals on transfer (it simply stops ensuring the old track — existing
 *  rows are never deleted). */
export async function ensureEnrollments(knownEmployeeId?: string): Promise<Result<{ count: number }>> {
  const supabase = await createClient()
  // Network-verifying getUser() stays: this is a 'use server' export and a
  // write path, where getAuthUser()'s local verification is deliberately not
  // the check (see its docblock). Only the profile/employee LOOKUPS below move
  // onto the shared per-request caches.
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in.' }
  const isAdmin = isAdminRole(await getMyActiveRoles())
  // First-visit fallback: an admin just provisioned this request may not yet be
  // resolvable via the cookie client (read-after-write lag), so trust the id the
  // page passes us. Admins take ALL trainings; guards take their assigned set.
  const employeeId = (await getMyEmployeeId()) ?? (isAdmin ? knownEmployeeId : undefined)
  if (!employeeId) return { ok: false, error: 'No training profile is linked to your account.' }
  const admin: any = createAdminClient()
  // Durable throttle, the same one syncMyEnrollments already uses. Without it
  // this re-resolved every targeted curriculum and re-upserted the enrollment
  // rows on EVERY My Training load, serially, in front of the page's own reads.
  // A never-synced employee is never suppressed, so a new guard's first visit
  // still enrols before the portal renders.
  if (await enrollmentSyncIsFresh(admin, employeeId)) {
    return { ok: true, data: { count: 0 } }
  }
  const r = await enrollInTargetedCurricula(admin, employeeId, isAdmin)
  if (!r.ok) return { ok: false, error: r.error }
  if (r.count === 0) return { ok: false, error: 'No curriculum is configured.' }
  await stampEnrollmentSync(admin, employeeId)
  return { ok: true, data: { count: r.count } }
}

/** Mark a (non-acknowledgement) lesson complete. Idempotent upsert. */
// authz-ok: self-scoped — writes keyed to me.employeeId from
// currentEmployee()/findEmployeeIdForUser, never a client id.
export async function markLessonComplete(lessonId: string): Promise<Result> {
  const me = await currentEmployee(); if (!me.ok) return me
  const rl = await limited(me.userId, 'training_lesson_progress'); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  // validate the lesson belongs to a published module
  const { data: lesson } = await admin.from('training_lessons')
    .select('id, module_id, training_modules!inner(status)').eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published')
    return { ok: false, error: 'Lesson not available.' }
  const { error } = await admin.from('training_lesson_progress').upsert({
    employee_id: me.employeeId, lesson_id: lessonId, status: 'completed',
    progress_pct: 100, last_activity_at: new Date().toISOString(), completed_at: new Date().toISOString(),
  }, { onConflict: 'employee_id,lesson_id' })
  if (error) {
    console.error('[training] mark lesson complete failed', { lessonId: logId(lessonId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save your progress. Please try again.') }
  }
  const curriculumId = await curriculumIdForLesson(admin, lessonId)
  if (curriculumId) await recomputeAndFlipEnrollment(admin, me.employeeId, curriculumId).catch(() => {})
  revalidatePath(`/dashboard/training/lesson/${lessonId}`)
  return { ok: true }
}

/** Sign an acknowledgement lesson. Immutable; idempotent on (employee, lesson, version). */
// authz-ok: self-scoped — writes keyed to me.employeeId from
// currentEmployee()/findEmployeeIdForUser, never a client id.
export async function signAcknowledgement(lessonId: string, signatureText: string | null = null): Promise<Result> {
  const me = await currentEmployee(); if (!me.ok) return me
  const rl = await limited(me.userId, 'training_acknowledgement'); if (!rl.ok) return rl
  const admin: any = createAdminClient()
  const { data: lesson } = await admin.from('training_lessons')
    .select('id, type, ack_requires_signature, module_id, training_modules!inner(status, version)')
    .eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published' || lesson.type !== 'acknowledgement')
    return { ok: false, error: 'Acknowledgement not available.' }
  if (lesson.ack_requires_signature && !(signatureText ?? '').trim())
    return { ok: false, error: 'A signature is required for this acknowledgement.' }
  const version = lesson.training_modules?.version ?? 1
  // cap the typed signature (client-supplied, unbounded text column) — it's a name, not an essay
  const signature = signatureText?.trim().slice(0, 200) || null
  const { error } = await admin.from('training_acknowledgements').upsert({
    employee_id: me.employeeId, lesson_id: lessonId, content_version: version,
    signature_text: signature,
  }, { onConflict: 'employee_id,lesson_id,content_version', ignoreDuplicates: true })
  if (error) {
    console.error('[training] sign acknowledgement failed', { lessonId: logId(lessonId), code: error.code })
    return { ok: false, error: userFacingDbError(error, 'Could not save your acknowledgement. Please try again.') }
  }
  // also record lesson progress so the ack lesson shows as done. This is a core write
  // (it's how the ack lesson is shown complete in the portal), so surface its error —
  // a retry is safe: the ack upsert above is DO-NOTHING on conflict so it heals.
  const { error: progressError } = await admin.from('training_lesson_progress').upsert({
    employee_id: me.employeeId, lesson_id: lessonId, status: 'completed',
    progress_pct: 100, last_activity_at: new Date().toISOString(), completed_at: new Date().toISOString(),
  }, { onConflict: 'employee_id,lesson_id' })
  if (progressError) {
    console.error('[training] acknowledgement progress failed', { lessonId: logId(lessonId), code: progressError.code })
    return { ok: false, error: userFacingDbError(progressError, 'Your acknowledgement is recorded, but the lesson is not marked complete yet. Please try again.') }
  }
  const curriculumId = await curriculumIdForLesson(admin, lessonId)
  if (curriculumId) await recomputeAndFlipEnrollment(admin, me.employeeId, curriculumId).catch(() => {})
  revalidatePath(`/dashboard/training/lesson/${lessonId}`)
  return { ok: true }
}

/** Guard self-service: reopen a COMPLETED module for a fresh cycle (whole module
 *  or exam-only, per the module's refresher_scope). Acts on the signed-in guard. */
// authz-ok: self-scoped — writes keyed to me.employeeId from
// currentEmployee()/findEmployeeIdForUser, never a client id.
export async function retakeModule(moduleId: string): Promise<Result> {
  const me = await currentEmployee(); if (!me.ok) return me
  const r = await gate('training_module_retake', `user:${me.userId}`, { userId: me.userId, resourceType: 'training_module_retake' })
  if (!r.allowed) return { ok: false, error: rateLimitError(r, 'training_module_retake').message }
  const admin: any = createAdminClient()
  const res = await reopenModule(admin, me.employeeId, moduleId, { source: 'retake' })
  if (!res.ok) return { ok: false, error: res.error }
  return { ok: true }
}

/** Return a playable media URL: signed (1h) for private audio, or the raw video URL. */
// authz-ok: self-scoped — reads no per-employee row; only serves media for a
// module that is 'published', i.e. shared course content.
export async function getLessonMediaUrl(lessonId: string): Promise<Result<{ kind: 'audio' | 'video'; url: string }>> {
  const me = await currentEmployee(); if (!me.ok) return me
  const admin: any = createAdminClient()
  const { data: lesson } = await admin.from('training_lessons')
    .select('type, video_url, audio_path, training_modules!inner(status)').eq('id', lessonId).maybeSingle()
  if (!lesson || lesson.training_modules?.status !== 'published')
    return { ok: false, error: 'Lesson not available.' }
  if (lesson.type === 'video') {
    if (!lesson.video_url) return { ok: false, error: 'No video on this lesson.' }
    return { ok: true, data: { kind: 'video', url: lesson.video_url } }
  }
  if (lesson.type === 'audio') {
    if (!lesson.audio_path) return { ok: false, error: 'No audio on this lesson.' }
    const { data, error } = await admin.storage.from('training-content').createSignedUrl(lesson.audio_path, 3600)
    if (error || !data?.signedUrl) {
      console.error('[training] lesson audio link failed', { lessonId: logId(lessonId), name: error?.name, statusCode: error?.statusCode })
      return { ok: false, error: userFacingDbError(error, 'Could not load audio. Please try again.') }
    }
    return { ok: true, data: { kind: 'audio', url: data.signedUrl } }
  }
  return { ok: false, error: 'This lesson has no media.' }
}
