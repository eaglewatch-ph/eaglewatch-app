// lib/training/retro-sweep.ts
// Daily retro-enforcement sweep: (1) scheduled soft→hard auto-flip, (2) personal
// grace-warnings to within-grace guards (deduped via training_retro_warnings).
// The pure classifier reuses evaluateRetroGate so it can never disagree with the gate.
import 'server-only'
import { evaluateRetroGate, type RetroCurriculumFact, type RetroMode } from '@/lib/training/retro-gate'
import { createAdminClient } from '@/lib/supabase/admin'
import { getTrainingDashboardSettings } from '@/lib/training/settings'
import { loadEnforcedGuardFacts } from '@/lib/training/retro-admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'
import { resolveDispatch } from '@/lib/notifications/dispatch'

export interface RetroWarningInput {
  employeeId: string
  employeeType: string | null
  employeeStatus: string | null
  userId: string | null
  linkedUserIds: string[] | null
  fullName: string
  enforced: RetroCurriculumFact[]
}
export interface RetroWarningHit {
  employeeId: string
  userId: string | null
  linkedUserIds: string[]
  fullName: string
  curriculumId: string
  curriculumName: string | null
  reason: 'incomplete' | 'overdue'
  anchorAt: string            // the worstDueAt / assignedAt the dedup key uses
  graceEndsAt: string         // in the future (within grace)
}

export interface RetroSweepResult { scanned: number; fired: number; errors: number; deferred: number; autoFlipped: boolean }

/** IMPURE: (1) auto-flip at the scheduled time, (2) fire deduped personal grace-warnings. */
export async function runTrainingRetroSweep(now = new Date()): Promise<RetroSweepResult> {
  const admin = createAdminClient() as any
  const settings = await getTrainingDashboardSettings(admin)
  let mode = settings.retroEnforcementMode
  const cap = settings.recertSweepMaxPerRun
  let autoFlipped = false

  // (1) Scheduled auto-flip soft→hard. Runs first so the same run can then warn.
  const sched = settings.retroScheduledHardAt
  if (mode === 'soft' && sched && Date.parse(sched) <= now.getTime()) {
    const { error } = await admin.from('app_settings').upsert(
      { key: 'training.retro_enforcement_mode', value: 'hard', updated_at: now.toISOString() }, { onConflict: 'key' })
    if (!error) {
      await admin.from('app_settings').upsert(
        { key: 'training.retro_enforcement_scheduled_hard_at', value: '', updated_at: now.toISOString() }, { onConflict: 'key' })
      const { logAuditEvent } = await import('@/lib/audit-log')
      await logAuditEvent({
        action: 'training.retro_enforcement.auto_flip', actor: { role: 'system' },
        resourceType: 'app_settings', resourceId: 'training.retro_enforcement_mode',
        metadata: { before: 'soft', after: 'hard', scheduled_for: sched, triggered_by: 'cron' },
      })
      mode = 'hard'; autoFlipped = true
    } else {
      console.error('[training-retro-sweep] auto-flip write failed', error)
    }
  }

  // (2) Personal grace-warnings (only meaningful under hard).
  if (mode !== 'hard') return { scanned: 0, fired: 0, errors: 0, deferred: 0, autoFlipped }

  const guards = await loadEnforcedGuardFacts()
  const inputs: RetroWarningInput[] = guards.map((g) => ({
    employeeId: g.employeeId, employeeType: g.emp.employee_type, employeeStatus: g.emp.status ?? null,
    userId: g.emp.user_id ?? null, linkedUserIds: g.emp.linked_user_ids ?? [],
    fullName: g.emp.full_name ?? 'A guard', enforced: g.facts,
  }))
  const allHits = classifyRetroWarnings(inputs, 'hard', settings.retroGraceDays, now.getTime())

  // Dedup against the ledger (already-warned (employee,curriculum,anchor) episodes).
  // training_retro_warnings has no `id` — its PK is (employee_id, curriculum_id, anchor_at).
  const warned = await fetchAllRows<any>(
    () => admin.from('training_retro_warnings').select('employee_id, curriculum_id, anchor_at'),
    1000,
    { tiebreak: ['employee_id', 'curriculum_id', 'anchor_at'] },
  )
  const seen = new Set<string>(warned.map((w: any) => `${w.employee_id}:${w.curriculum_id}:${new Date(w.anchor_at).toISOString()}`))
  const fresh = allHits.filter((h) => !seen.has(`${h.employeeId}:${h.curriculumId}:${new Date(h.anchorAt).toISOString()}`))

  const hits = fresh.slice(0, cap)
  const deferred = fresh.length - hits.length
  if (deferred > 0) {
    console.warn('[training-retro-sweep] per-run cap reached — grace-warning(s) deferred to next run', { cap, deferred })
  }
  const optional = OPTIONAL_NOTIFICATIONS.has('training.retro_warning')

  let fired = 0, errors = 0
  for (const h of hits) {
    try {
      const userIds = Array.from(new Set([h.userId, ...(h.linkedUserIds ?? [])].filter(Boolean) as string[]))
      // Registry-routed (personal): this kind previously had NO registry enabled-gate at
      // all — it now honors the Settings toggle like the recert-sweep guard notice does.
      const dispatch = await resolveDispatch(
        'personal', 'training.retro_warning', { subjectGuardUserIds: userIds }, 'training',
      )
      if (dispatch.mode === 'skip') continue
      const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds
      for (const uid of targetIds) {
        if (optional) {
          const { data: pref } = await admin.from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
          if (((pref?.prefs ?? {}) as Record<string, boolean>)['training.retro_warning'] === false) continue
        }
        const { error } = await admin.from('notifications').insert({
          recipient_id: uid, kind: 'training.retro_warning', related_guard_id: h.employeeId,
          payload: { employee_id: h.employeeId, curriculum_id: h.curriculumId, curriculum_name: h.curriculumName, reason: h.reason, grace_ends_at: h.graceEndsAt, source: 'cron' },
        })
        if (error) throw error
      }
      // Stamp the ledger only after the notify(s) resolved (fire-then-stamp = at-least-once
      // per hit, incl. per uid within the fan-out: a mid-loop failure re-warns already-notified uids next run).
      await admin.from('training_retro_warnings').upsert(
        { employee_id: h.employeeId, curriculum_id: h.curriculumId, anchor_at: h.anchorAt }, { onConflict: 'employee_id,curriculum_id,anchor_at' })
      fired++
    } catch (e) {
      errors++
      console.error('[training-retro-sweep] warn failed', { employeeId: h.employeeId, error: e })
    }
  }
  return { scanned: allHits.length, fired, errors, deferred, autoFlipped }
}

/** PURE: which within-grace guards should be warned now (one hit per guard, the binding finding). */
export function classifyRetroWarnings(
  guards: RetroWarningInput[], mode: RetroMode, graceDays: number, now: number,
): RetroWarningHit[] {
  if (mode !== 'hard') return []
  const hits: RetroWarningHit[] = []
  for (const g of guards) {
    const d = evaluateRetroGate({ mode: 'hard', employeeType: g.employeeType, employeeStatus: g.employeeStatus, graceDays, enforced: g.enforced, now })
    // within grace = applies, not yet locked, and a future grace deadline exists
    if (!d.applies || d.locked || !d.graceEndsAt) continue
    if (Date.parse(d.graceEndsAt) <= now) continue
    if (!d.reason || !d.curriculumId || !d.worstDueAt) continue
    hits.push({
      employeeId: g.employeeId, userId: g.userId, linkedUserIds: g.linkedUserIds ?? [],
      fullName: g.fullName, curriculumId: d.curriculumId, curriculumName: d.curriculumName,
      reason: d.reason, anchorAt: d.worstDueAt, graceEndsAt: d.graceEndsAt,
    })
  }
  return hits
}
