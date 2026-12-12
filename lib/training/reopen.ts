// lib/training/reopen.ts
import 'server-only'
import { lessonIdsToResetForScope } from '@/lib/training/recert'

/**
 * Open a fresh completion cycle for a (guard, module): supersede the current
 * completed cycle, insert the next cycle, reset the scoped lesson progress, and
 * flip the owning curriculum enrollment back to in_progress. Acknowledgements are
 * NOT reset (a fresh signature is only required on a content_version bump — Phase 3).
 * `admin` is a service-role client. No-ops with an error if the module isn't
 * currently completed for the guard.
 */
export async function reopenModule(
  admin: any, employeeId: string, moduleId: string,
  opts: { source: 'retake' | 'recert' },
): Promise<{ ok: true; cycle: number } | { ok: false; error: string }> {
  // 1. Module must exist + be published; capture scope + curriculum.
  const { data: mod } = await admin.from('training_modules')
    .select('id, curriculum_id, refresher_scope, status').eq('id', moduleId).maybeSingle()
  if (!mod || mod.status !== 'published') return { ok: false, error: 'Module not available.' }

  // 2. Current cycle must exist AND be completed (can't retake an unfinished module).
  const { data: current } = await admin.from('training_module_completions')
    .select('id, cycle, completed_at')
    .eq('employee_id', employeeId).eq('module_id', moduleId).is('superseded_at', null)
    .maybeSingle()
  if (!current || !current.completed_at) return { ok: false, error: 'This module is not completed yet.' }

  const nowIso = new Date().toISOString()
  const nextCycle = current.cycle + 1

  // NOTE: steps 3→4 are NOT atomic (separate Supabase calls, no transaction). If step 4
  // fails after step 3 succeeds, the guard is left with no live cycle row and cannot retake.
  // Insert-then-supersede is impossible here — the partial unique index
  // (employee_id, module_id) WHERE superseded_at IS NULL forbids two live rows.
  // Recovery: UPDATE training_module_completions SET superseded_at=NULL WHERE id=<oldId>.
  // A future hardening sprint should wrap steps 3-4 in a Postgres RPC for true atomicity.

  // 3. Supersede the current row.
  const { error: supErr } = await admin.from('training_module_completions')
    .update({ superseded_at: nowIso }).eq('id', current.id)
  if (supErr) {
    console.error('[reopenModule] supersede current cycle failed', { error: supErr, employeeId, moduleId })
    return { ok: false, error: 'Could not reopen the module. Please try again.' }
  }

  // 4. Insert the next (in-progress) cycle. Idempotent on (employee,module,cycle).
  const { error: insErr } = await admin.from('training_module_completions').upsert({
    employee_id: employeeId, module_id: moduleId, curriculum_id: mod.curriculum_id,
    cycle: nextCycle, source: opts.source, refresher_scope: mod.refresher_scope,
    started_at: nowIso, completed_at: null, content_version: null,
  }, { onConflict: 'employee_id,module_id,cycle', ignoreDuplicates: true })
  if (insErr) {
    console.error('[reopenModule] insert next cycle failed', { error: insErr, employeeId, moduleId })
    return { ok: false, error: 'Could not reopen the module. Please try again.' }
  }

  // 5. Reset scoped lesson progress (full → non-ack lessons; exam_only → none).
  //    Spec §3.5/§7: exam_only degrades to full on a module with NO exam (else a
  //    retake would reset nothing and re-complete instantly).
  const [{ data: lessons }, { data: exam }] = await Promise.all([
    admin.from('training_lessons').select('id, type').eq('module_id', moduleId),
    admin.from('training_exams').select('id').eq('module_id', moduleId).maybeSingle(),
  ])
  const effectiveScope = (mod.refresher_scope === 'exam_only' && !exam) ? 'full' : mod.refresher_scope
  const resetIds = lessonIdsToResetForScope((lessons ?? []) as any, effectiveScope)
  if (resetIds.length > 0) {
    const { error: delErr } = await admin.from('training_lesson_progress')
      .delete().eq('employee_id', employeeId).in('lesson_id', resetIds)
    if (delErr) {
      console.error('[reopenModule] reset lesson progress failed', { error: delErr, employeeId, moduleId })
      return { ok: false, error: 'Could not reopen the module. Please try again.' }
    }
  }

  // 6. Flip the curriculum enrollment back to in_progress (clear completed_at).
  // Non-blocking: the cycle state (steps 3-4) is already correct, so a flip failure
  // must NOT fail the retake. Log it for observability so a stale-'complete' curriculum
  // (module reopened but enrollment still shows complete) can be diagnosed/corrected.
  const { error: enrollErr } = await admin.from('training_enrollments')
    .update({ status: 'in_progress', completed_at: null })
    .eq('employee_id', employeeId).eq('curriculum_id', mod.curriculum_id).eq('status', 'complete')
  if (enrollErr) {
    console.error('[reopenModule] enrollment flip failed', { error: enrollErr, employeeId, moduleId, curriculumId: mod.curriculum_id })
  }

  return { ok: true, cycle: nextCycle }
}
