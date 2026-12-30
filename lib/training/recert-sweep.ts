// lib/training/recert-sweep.ts
// Daily sweep: finds completed module cycles whose refresher is due_soon / overdue, notifies
// BOTH the guard's detachment supervisor (training.refresher_due) AND the guard themselves
// (training.refresher_due_personal, in_app to their own login(s)), and stamps the per-cycle
// dedup tier. Mirrors lib/training/stuck-sweep.ts; the guard notice mirrors the
// training.retro_warning personal-notification fan-out in lib/training/retro-sweep.ts.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getTrainingDashboardSettings } from '@/lib/training/settings'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { sendEmail } from '@/lib/notifications/email'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { effectiveDueAt, recertState, nextRefresherTier, RECERT_OVERDUE_TIER, DUE_SOON_DAYS } from '@/lib/training/recert'
import { loadCadenceContext, hasCadenceOverrides } from '@/lib/training/cadence-context'
import { buildGuardRefresherEmailSubject, buildGuardRefresherEmailHtml } from '@/lib/training/recert-guard-email'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'
import { pgArrayLiteral, isEmailed, withEmailed, isOthersNotified, withOthersNotified, withDelivered } from '@/lib/training/notified-tiers'
import { supervisorNoticeDelivered } from '@/lib/notifications/notice-delivered'

export interface RecertRow {
  completionId: string
  employeeId: string
  moduleId: string
  moduleTitle: string
  detachmentId: string | null
  completedAt: string
  intervalValue: number | null // null = resolved to no recurrence; filtered out before classify
  intervalUnit: 'months' | 'days' | null
  notifiedTiers: number[]
  retroEnforced: boolean
}

export interface RecertHit {
  completionId: string
  employeeId: string
  moduleId: string
  moduleTitle: string
  detachmentId: string
  dueAt: string
  tier: number
  retroEnforced: boolean
}

/** PURE: which completed cycles have newly crossed a refresher tier (due_soon/overdue) that
 *  hasn't fired yet. Skips rows with no detachment (can't route a supervisor notification). */
export function classifyDueRefreshers(rows: RecertRow[], now: number, dueSoonDays: number = DUE_SOON_DAYS): RecertHit[] {
  const hits: RecertHit[] = []
  for (const r of rows) {
    if (!r.detachmentId) continue
    if (!r.intervalValue || !r.intervalUnit) continue
    const dueAt = effectiveDueAt(r.completedAt, r.intervalValue, r.intervalUnit)
    const tier = nextRefresherTier(recertState(dueAt, now, dueSoonDays), r.notifiedTiers)
    if (tier === null) continue
    hits.push({
      completionId: r.completionId, employeeId: r.employeeId, moduleId: r.moduleId,
      moduleTitle: r.moduleTitle, detachmentId: r.detachmentId, dueAt, tier,
      retroEnforced: r.retroEnforced,
    })
  }
  return hits
}

/** BEST-EFFORT: fan the guard's own copy of the refresher-due nudge out to their login(s)
 *  (own user_id + any linked accounts), honoring the optional-notification opt-out. Never
 *  throws — a guard-notice failure must NOT block the supervisor fan-out's dedup-tier stamp
 *  (the supervisor notice is the reliable backbone). Mirrors retro-sweep's per-uid loop.
 *  Returns the number of guard rows actually inserted. */
async function fireGuardRefresherNotice(
  admin: any,
  hit: RecertHit,
  userIds: string[],
  dueDay: string,
): Promise<number> {
  // Registry-routed (personal, cron-safe): a disabled kind now silences this in-app leg
  // too, not just the (already-registry-routed) supervisor fan-out above.
  const dispatch = await resolveDispatch(
    'personal', 'training.refresher_due_personal',
    { subjectGuardUserIds: userIds, detachmentId: hit.detachmentId ?? null },
    'training',
  )
  if (dispatch.mode === 'skip') return 0
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds

  const optional = OPTIONAL_NOTIFICATIONS.has('training.refresher_due_personal' as any)
  const overdue = hit.tier === RECERT_OVERDUE_TIER
  let inserted = 0
  for (const uid of targetIds) {
    try {
      if (optional) {
        const { data: pref } = await admin
          .from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
        if (((pref?.prefs ?? {}) as Record<string, boolean>)['training.refresher_due_personal'] === false) continue
      }
      const { error } = await admin.from('notifications').insert({
        recipient_id: uid,
        kind: 'training.refresher_due_personal',
        related_guard_id: hit.employeeId,
        related_detachment_id: hit.detachmentId,
        payload: {
          employee_id: hit.employeeId, module_id: hit.moduleId, module_title: hit.moduleTitle,
          tier: hit.tier, due_at: hit.dueAt, due_day: dueDay, overdue, source: 'cron',
        },
      })
      if (error) throw error
      inserted++
    } catch (e) {
      console.error('[training-recert-sweep] guard notice failed', { employeeId: hit.employeeId, userId: uid, error: e })
    }
  }
  return inserted
}

/** BEST-EFFORT email FALLBACK for a guard with NO app login (no user_id / linked account).
 *  Mirrors the awol guard email-fallback: gated by the registry `email` channel + the
 *  double email flag inside sendEmail (silent no-op in dev/preview). Never throws. Returns 1
 *  if an email was accepted for send, else 0. */
async function emailGuardRefresherNotice(
  email: string, guardName: string, hit: RecertHit, dueDay: string,
): Promise<number> {
  try {
    const meta = await getNotificationMeta('personal', 'training.refresher_due_personal')
    if (!meta.enabled || !meta.channels.includes('email')) return 0
    const input = { guardName, moduleTitle: hit.moduleTitle, overdue: hit.tier === RECERT_OVERDUE_TIER, dueDay }
    const res = await sendEmail({
      to: email,
      subject: buildGuardRefresherEmailSubject(input),
      html: buildGuardRefresherEmailHtml(input),
      log: { source: 'personal', kind: 'training.refresher_due_personal', resourceType: 'employees', resourceId: hit.employeeId },
      throttle: { source: 'personal', kind: 'training.refresher_due_personal' },
    })
    return res.ok ? 1 : 0
  } catch (e) {
    console.error('[training-recert-sweep] guard email failed', { employeeId: hit.employeeId, error: e })
    return 0
  }
}

/** Every live completion with its resolved cadence (the sweep and the supervisors' daily summary share this read). */
export async function loadRecertRows(admin: any): Promise<RecertRow[]> {
  // Scan-widening gate: if any cadence overrides exist, a module with a NULL default may still
  // recur for some client/detachment — so we cannot pre-filter to recurring modules in SQL.
  const widen = await hasCadenceOverrides(admin)

  const raw = await fetchAllRows<any>(() => {
    let q = (admin as any)
      .from('training_module_completions')
      .select(
        'id, employee_id, module_id, curriculum_id, completed_at, refresher_notified_tiers, ' +
        'training_modules!inner(title, refresher_interval_value, refresher_interval_unit, ' +
        'training_curricula!inner(retro_enforced)), ' +
        'employees!inner(detachment_id)',
      )
      .is('superseded_at', null)
      .not('completed_at', 'is', null)
    if (!widen) q = q.not('training_modules.refresher_interval_value', 'is', null)
    return q
  })

  const ctx = await loadCadenceContext(
    admin,
    raw.map((r: any) => r.employee_id),
    raw.map((r: any) => r.curriculum_id),
  )

  const rows: RecertRow[] = raw
    .map((r: any) => {
      const cadence = ctx.cadenceFor(r.employee_id, r.curriculum_id, r.module_id, {
        value: r.training_modules?.refresher_interval_value ?? null,
        unit: r.training_modules?.refresher_interval_unit ?? null,
      })
      return {
        completionId: r.id,
        employeeId: r.employee_id,
        moduleId: r.module_id,
        moduleTitle: r.training_modules?.title ?? 'a module',
        detachmentId: r.employees?.detachment_id ?? null,
        completedAt: r.completed_at,
        intervalValue: cadence.value, // may be null → filtered out below
        intervalUnit: cadence.unit,
        notifiedTiers: r.refresher_notified_tiers ?? [],
        retroEnforced: Boolean(r.training_modules?.training_curricula?.retro_enforced),
      }
    })
    .filter((r: RecertRow) => Boolean(r.intervalValue && r.intervalUnit))
  return rows
}

/** IMPURE: run the sweep, fire supervisor + guard notices (fire-then-stamp = at-least-once),
 *  and stamp the per-cycle dedup tier. Per-run cap (settings.recertSweepMaxPerRun) ramps a
 *  cadence-shortening blast; the remainder catches up on the next daily run. */
export async function runTrainingRecertSweep(
  now = new Date(),
): Promise<{ scanned: number; fired: number; errors: number; deferred: number; guardNotified: number }> {
  const admin = createAdminClient()
  const settings = await getTrainingDashboardSettings(admin)
  const cap = settings.recertSweepMaxPerRun

  const rows = await loadRecertRows(admin)

  const allHits = classifyDueRefreshers(rows, now.getTime(), settings.refresherDueSoonDays)
  const hits = allHits.slice(0, cap)
  const deferred = allHits.length - hits.length
  if (deferred > 0) {
    console.warn('[training-recert-sweep] per-run cap reached — refresher notice(s) deferred to next run', { cap, deferred })
  }

  let fired = 0
  let errors = 0
  let guardNotified = 0
  for (const h of hits) {
    try {
      const { data: emp, error: empErr } = await (admin as any)
        // pii-read: service-role — cron-only recert sweep on the service-role client
        .from('employees').select('full_name, user_id, linked_user_ids, email').eq('id', h.employeeId).maybeSingle()
      // A failed read is NOT "a guard with no login/email": fail the hit before any leg runs, so nothing is sent and no marker records the guard leg as done.
      if (empErr) throw new Error('employee read failed')
      const guard = emp?.full_name ?? 'A guard'
      const overdue = h.tier === RECERT_OVERDUE_TIER
      const dueDay = new Date(h.dueAt).toLocaleDateString('en-PH', {
        timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
      })
      const enforced = h.retroEnforced

      // Row's current dedup array; -tier here means a prior run emailed the supervisors but their inbox copy failed, and the others marker means
      // a prior run already sent the guard's refresher nudge while the supervisor copy was not delivered (#2520).
      const prev = rows.find((r) => r.completionId === h.completionId)?.notifiedTiers ?? []
      const emailedAlready = isEmailed(prev, h.tier)
      const othersAlready = isOthersNotified(prev, h.tier)

      // Supervisor fan-out (registry-routed; cron-safe). strictLookup: a failed supervisor/coverage read resolves as NOT delivered and sends
      // nothing to anyone, instead of the smaller audience being served and stamped (#2521). A not-delivered result does NOT skip the guard's
      // notice below: it runs once per tier (others marker) and the supervisor leg retries on its own next run (#2520).
      const supRes = await notifySupervisors({
        allFailed: 'queue',
        inboxVia: 'daily-summary',
        type: 'training.refresher_due',
        priority: overdue || enforced ? 'high' : 'medium',
        detachmentId: h.detachmentId,
        title: (overdue ? 'Training refresher overdue' : 'Training refresher due soon') + (enforced ? ' (enforced)' : ''),
        body: `${guard}'s "${h.moduleTitle}" refresher is ${overdue ? 'overdue' : `due ${dueDay}`}.${enforced ? ' This track is enforced — access may be restricted.' : ''} Please remind them to retake it in the training portal.`,
        payload: { employee_id: h.employeeId, module_id: h.moduleId, tier: h.tier, due_at: h.dueAt, source: 'cron', retro_enforced: enforced },
        restrictChannels: emailedAlready ? ['in_app'] : undefined,
        strictLookup: true,
      })
      // Delivered = no inbox copy expected, or it was written. An accepted email alone is NOT delivered: notifySupervisors emails even after a
      // failed inbox insert, and a supervisor with email off would then get nothing. Like post-inspections/automation.ts (pending_emailed), record
      // "emailed, inbox missing" (-tier) once (never rewritten from a stale snapshot), keep the hit due and retry only the inbox copy.
      const delivered = supervisorNoticeDelivered(supRes)

      // Guard-personal notice (best-effort; never blocks the tier stamp), once per tier whether or not the supervisor leg was delivered. Rides
      // the SAME per-cycle dedup tier as the supervisor notice, so the guard gets at most one nudge per tier per cycle. Channel priority mirrors
      // awol-notify: in-app when the guard has a login (own + linked accounts); else an email fallback when an address is on file and email is
      // enabled; else nothing (login-less + address-less guard).
      let othersRanNow = false
      if (!othersAlready) {
        const userIds = Array.from(
          new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean) as string[]),
        )
        if (userIds.length > 0) {
          guardNotified += await fireGuardRefresherNotice(admin, h, userIds, dueDay)
        } else if (emp?.email && process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true') {
          guardNotified += await emailGuardRefresherNotice(emp.email, guard, h, dueDay)
        }
        othersRanNow = true
      }

      if (!delivered) {
        // ONE write of whatever is new, from the snapshot read this run. A failed marker write only risks a repeat; a lost notice is worse.
        let next = prev
        if (supRes.emailSent && !emailedAlready) next = withEmailed(next, h.tier)
        if (othersRanNow) next = withOthersNotified(next, h.tier)
        if (next !== prev) {
          // Compare-and-set on the snapshot: an overlapping run that already stamped the tier must not be overwritten by this late marker write.
          const { data: marked, error: markErr } = await (admin as any)
            .from('training_module_completions')
            .update({ refresher_notified_tiers: next })
            .eq('id', h.completionId)
            .filter('refresher_notified_tiers', 'eq', pgArrayLiteral(prev))
            .select('id')
          if (markErr) console.error('[training-recert-sweep] progress marker write failed', { completionId: h.completionId, error: markErr })
          else if (((marked ?? []) as unknown[]).length === 0) console.warn('[training-recert-sweep] progress marker skipped: the row changed since this run read it', { completionId: h.completionId })
        }
        throw new Error('supervisor notice not delivered')
      }

      // Stamp the dedup tier (reached only when the supervisor notice was delivered). Drops both pending markers.
      const { error: stampErr } = await (admin as any)
        .from('training_module_completions')
        .update({ refresher_notified_tiers: withDelivered(prev, h.tier) })
        .eq('id', h.completionId)
      if (stampErr) throw new Error('stamp failed')

      fired++
    } catch {
      errors++
      console.error('[training-recert-sweep] hit failed', { completionId: h.completionId })
    }
  }

  return { scanned: rows.length, fired, errors, deferred, guardNotified }
}
