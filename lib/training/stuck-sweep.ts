// lib/training/stuck-sweep.ts
// Daily sweep: identifies guards who have had no training activity for
// stuckThresholdDays days, fires supervisor + admin + GUARD-PERSONAL
// notifications, and stamps stuck_notified_days to deduplicate future runs.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getTrainingDashboardSettings, type TrainingDashboardSettings } from '@/lib/training/settings'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { sendEmail } from '@/lib/notifications/email'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { loadTargetingUniverse } from '@/lib/training/targeting-bulk'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { OPTIONAL_NOTIFICATIONS } from '@/lib/guard-requests/types'
import {
  pgArrayLiteral, isEmailed, withEmailed, isOthersNotified, withOthersNotified, withDelivered,
  isGuardNotified, withGuardNotified, isAdminEmailed, withAdminEmailed, isSupervisorDelivered, withSupervisorDelivered,
} from '@/lib/training/notified-tiers'
import { buildGuardStuckEmailSubject, buildGuardStuckEmailHtml } from '@/lib/training/stuck-guard-email'
import { adminNoticeDelivered, supervisorNoticeDelivered } from '@/lib/notifications/notice-delivered'

export interface StuckRow {
  id: string
  employee_id: string
  curriculum_id: string
  detachment_id: string | null
  enrollment_status: string
  required_complete: boolean
  assigned_at: string
  last_activity_at: string | null
  stuck_notified_days: number[]
}

export interface StuckHit {
  enrollmentId: string
  employeeId: string
  curriculumId: string
  detachmentId: string
  tier: number
  /** No activity at all on this enrollment — they never opened it, as opposed to
   *  starting and stalling. Drives the guard-personal copy, which has to
   *  INTRODUCE a newly-targeted track rather than assume they know about it. */
  neverStarted: boolean
  /** Whole days since last activity, or since assignment when never started. */
  daysStuck: number
}

const days = (from: string, to: Date) =>
  (to.getTime() - new Date(from).getTime()) / 86400_000

/** PURE: which enrollments newly became "stuck" at the threshold tier. */
export function classifyStuckEnrollments(
  rows: StuckRow[],
  s: TrainingDashboardSettings,
  now: Date,
): StuckHit[] {
  const tier = s.stuckThresholdDays
  const hits: StuckHit[] = []
  for (const r of rows) {
    if (r.enrollment_status === 'complete' || r.required_complete) continue
    if (!r.detachment_id) continue
    const inactive = days(r.last_activity_at ?? r.assigned_at, now)
    if (inactive < tier) continue
    if ((r.stuck_notified_days ?? []).includes(tier)) continue
    hits.push({
      enrollmentId: r.id,
      employeeId: r.employee_id,
      curriculumId: r.curriculum_id,
      detachmentId: r.detachment_id,
      tier,
      neverStarted: r.last_activity_at == null,
      daysStuck: Math.max(0, Math.floor(inactive)),
    })
  }
  return hits
}

/** The employee facts the backfill planner needs. Deliberately narrower than
 *  TargetingEmployee so this stays a pure, cheaply-constructed test subject. */
export interface BackfillSubject {
  employeeId: string
  status: string
  /** auth user ids linked to this employee; empty ⇒ unreachable */
  userIds: string[]
}

export interface BackfillRow {
  employeeId: string
  curriculumId: string
}

/** PURE: the (employee, curriculum) pairs that are targeted but have no
 *  enrollment row, restricted to employees a nudge could actually reach.
 *
 *  Reachability is the scoping rule for the whole sweep: an employee with no
 *  linked auth user can never open the portal, so enrolling them would create
 *  a row that only ever ages into a notification nobody can act on. They are
 *  surfaced by the coverage panel and actioned by bulk invite instead.
 *
 *  Sorted so a run's writes (and therefore its logs) are reproducible. */
export function planEnrollmentBackfill(input: {
  subjects: BackfillSubject[]
  targeted: Map<string, string[]>
  enrolled: Map<string, Set<string>>
}): BackfillRow[] {
  const out: BackfillRow[] = []
  for (const s of input.subjects) {
    if (s.userIds.length === 0) continue
    if (isPermanentOutStatus(s.status)) continue
    const have = input.enrolled.get(s.employeeId) ?? new Set<string>()
    for (const curriculumId of input.targeted.get(s.employeeId) ?? []) {
      if (have.has(curriculumId)) continue
      out.push({ employeeId: s.employeeId, curriculumId })
    }
  }
  return out.sort((a, b) =>
    a.employeeId.localeCompare(b.employeeId) || a.curriculumId.localeCompare(b.curriculumId))
}

/** PURE: bound one run's notification fan-out. Returns what to run now plus how
 *  many were held back, so the caller can REPORT the deferral — a silently
 *  truncated sweep reads as "everyone was notified" when it wasn't. A cap of 0
 *  or less means "no cap" rather than "notify nobody", so a mis-set setting
 *  degrades to today's behaviour instead of muting the alert entirely. */
export function capHits<T>(hits: T[], max: number): { run: T[]; deferred: number } {
  if (!Number.isFinite(max) || max <= 0) return { run: hits, deferred: 0 }
  if (hits.length <= max) return { run: hits, deferred: 0 }
  return { run: hits.slice(0, max), deferred: hits.length - max }
}

/** BEST-EFFORT: fan the person's OWN copy of the nudge out to their login(s) (own user_id +
 *  any linked accounts), honoring the optional-notification opt-out.
 *
 *  Why this exists: the supervisor + admin notices above tell OTHER PEOPLE that somebody owes
 *  training. Nobody told the person themselves. That is the 2026-08-17 activation gap — 60 of
 *  the 81 targeted supervisors who have an account had never opened the portal, so a track
 *  they'd been assigned was invisible to them.
 *
 *  Never throws: a personal-notice failure must NOT block the supervisor fan-out's dedup
 *  stamp (that notice is the reliable backbone). Mirrors recert-sweep's fireGuardRefresherNotice.
 *  Returns the number of rows actually inserted. */
async function fireGuardStuckNotice(
  admin: any,
  hit: StuckHit,
  userIds: string[],
  curriculumName: string,
): Promise<number> {
  // Registry-routed (personal, cron-safe) so disabling the kind silences this leg too.
  const dispatch = await resolveDispatch(
    'personal', 'training.guard_stuck_personal',
    { subjectGuardUserIds: userIds, detachmentId: hit.detachmentId ?? null },
    'training',
  )
  if (dispatch.mode === 'skip') return 0
  const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds

  const optional = OPTIONAL_NOTIFICATIONS.has('training.guard_stuck_personal' as any)
  let inserted = 0
  for (const uid of targetIds) {
    try {
      if (optional) {
        const { data: pref } = await admin
          .from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
        if (((pref?.prefs ?? {}) as Record<string, boolean>)['training.guard_stuck_personal'] === false) continue
      }
      const { error } = await admin.from('notifications').insert({
        recipient_id: uid,
        kind: 'training.guard_stuck_personal',
        related_guard_id: hit.employeeId,
        related_detachment_id: hit.detachmentId,
        payload: {
          employee_id: hit.employeeId, curriculum_id: hit.curriculumId,
          curriculum_name: curriculumName, tier: hit.tier,
          days_stuck: hit.daysStuck, never_started: hit.neverStarted, source: 'cron',
        },
      })
      if (error) throw error
      inserted++
    } catch (e) {
      console.error('[training-stuck-sweep] guard notice failed', { employeeId: hit.employeeId, userId: uid, error: e })
    }
  }
  return inserted
}

/** BEST-EFFORT email FALLBACK for someone with NO app login. Gated by the registry `email`
 *  channel + the double email flag inside sendEmail (silent no-op in dev/preview). Never
 *  throws. Mirrors recert-sweep's emailGuardRefresherNotice. */
async function emailGuardStuckNotice(
  email: string, guardName: string, hit: StuckHit, curriculumName: string,
): Promise<number> {
  try {
    const meta = await getNotificationMeta('personal', 'training.guard_stuck_personal')
    if (!meta.enabled || !meta.channels.includes('email')) return 0
    const base = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') ?? null
    const input = {
      guardName, curriculumName,
      daysStuck: hit.daysStuck, neverStarted: hit.neverStarted,
      portalUrl: base ? `${base}/dashboard/training` : null,
    }
    const res = await sendEmail({
      to: email,
      subject: buildGuardStuckEmailSubject(input),
      html: buildGuardStuckEmailHtml(input),
      log: { source: 'personal', kind: 'training.guard_stuck_personal', resourceType: 'employees', resourceId: hit.employeeId },
    })
    return res.ok ? 1 : 0
  } catch (e) {
    console.error('[training-stuck-sweep] guard email failed', { employeeId: hit.employeeId, error: e })
    return 0
  }
}

/** Every enrollment as the classifier reads it (the sweep and the supervisors' daily summary share this read). */
export async function loadStuckRows(admin: any): Promise<StuckRow[]> {
  // Load view rows (employee_id, detachment, status, activity timestamps).
  // curriculum_id is needed to disambiguate the enrollment when an employee is
  // enrolled in more than one curriculum (training_enrollments is UNIQUE on
  // (employee_id, curriculum_id); keying by employee_id alone would collide).
  // v_training_required_complete is a VIEW with no `id` — one row per
  // enrollment, so (employee_id, curriculum_id) is its natural key.
  const view = await fetchAllRows<any>(
    () =>
      (admin as any)
        .from('v_training_required_complete')
        .select(
          'employee_id, curriculum_id, detachment_id, enrollment_status, required_complete, assigned_at, last_activity_at',
        ),
    1000,
    { tiebreak: ['employee_id', 'curriculum_id'] },
  )

  // Load enrollment rows for id + stuck_notified_days, keyed by
  // employee_id:curriculum_id so the dedup stamp lands on the right enrollment.
  const enr = await fetchAllRows<any>(() =>
    (admin as any)
      .from('training_enrollments')
      .select('id, employee_id, curriculum_id, stuck_notified_days'),
  )
  const enrByKey = new Map(
    enr.map((e: any) => [`${e.employee_id}:${e.curriculum_id}`, e]),
  )

  // Merge view + enrollment data into StuckRow[]
  const rows: StuckRow[] = view
    .map((v: any) => {
      const e = enrByKey.get(`${v.employee_id}:${v.curriculum_id}`)
      if (!e) return null
      return {
        id: e.id,
        employee_id: v.employee_id,
        curriculum_id: v.curriculum_id,
        detachment_id: v.detachment_id ?? null,
        enrollment_status: v.enrollment_status,
        required_complete: v.required_complete,
        assigned_at: v.assigned_at,
        last_activity_at: v.last_activity_at ?? null,
        stuck_notified_days: e.stuck_notified_days ?? [],
      } satisfies StuckRow
    })
    .filter((r: StuckRow | null): r is StuckRow => r !== null)
  return rows
}

/** IMPURE: run the sweep, fire notifications, stamp dedup (fire-then-stamp).
 *
 * Each hit's fan-out (supervisors + admins) and its stuck_notified_days stamp
 * happen inside a per-hit try/catch so a mid-run throw bounds re-fired
 * duplicates to a single record. Fire THEN stamp (at-least-once): if a stamp
 * fails the next run re-fires that record — acceptable for an alert. */
export async function runTrainingStuckSweep(
  now = new Date(),
): Promise<{ scanned: number; fired: number; errors: number; backfilled: number; deferred: number; personalNotified: number; personalEmailed: number }> {
  const admin = createAdminClient()
  const settings = await getTrainingDashboardSettings(admin)

  // ── Phase A: backfill enrollments for targeted-but-unenrolled employees ────
  // Enrollment used to resolve ONLY when someone opened /dashboard/training, so
  // an employee newly targeted by a curriculum (e.g. the supervisor track, which
  // targets roster POSITIONS) stayed invisible to this sweep forever — no
  // enrollment row means no row in v_training_required_complete means nothing to
  // classify. Resolving targeting here makes the sweep self-healing for every
  // future track, not just the one that exposed the gap.
  //
  // Scoped to reachable employees (>=1 linked auth user) — see planEnrollmentBackfill.
  let backfilled = 0
  try {
    // Enrollment backfill deliberately covers guards AND office staff.
    const universe = await loadTargetingUniverse(admin, { audience: null })
    const plan = planEnrollmentBackfill({
      subjects: universe.employees,
      targeted: universe.targeted,
      enrolled: universe.enrolled,
    })
    if (plan.length > 0) {
      // ignoreDuplicates mirrors ensureEnrollments: concurrent portal loads may
      // have inserted the same pair between the read above and this write.
      const { error } = await (admin as any).from('training_enrollments').upsert(
        plan.map((p) => ({ employee_id: p.employeeId, curriculum_id: p.curriculumId })),
        { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true },
      )
      if (error) throw new Error(error.message)
      backfilled = plan.length
      console.info('[training-stuck-sweep] backfilled enrollments', backfilled)
    }
  } catch (e) {
    // A backfill failure must NOT abort the sweep — the stuck alerting below is
    // the cron's primary job and works fine off yesterday's enrollment set.
    console.error('[training-stuck-sweep] backfill failed', { error: e })
  }

  const rows = await loadStuckRows(admin)

  const allHits = classifyStuckEnrollments(rows, settings, now)
  // Bound one run's fan-out. The first run after a backfill can surface a large
  // cohort at once (the 2026-08-17 supervisor-track rollout would have queued
  // ~118); un-notified hits are NOT lost — stuck_notified_days is only stamped
  // for the ones that fired, so the remainder are picked up by the next run.
  const { run: hits, deferred } = capHits(allHits, settings.stuckSweepMaxPerRun)
  if (deferred > 0) {
    console.warn('[training-stuck-sweep] fan-out capped', { cap: settings.stuckSweepMaxPerRun, deferred })
  }
  let fired = 0
  let errors = 0
  // Reported separately from  so a run that chased supervisors but reached
  // nobody personally is visible in the cron log rather than looking successful.
  let personalNotified = 0
  let personalEmailed = 0

  for (const h of hits) {
    try {
      // Resolve guard name for notification copy, plus the login(s)/email the
      // personal notice below needs and the track name it names.
      const [{ data: emp, error: empErr }, { data: curr }] = await Promise.all([
        // pii-read: service-role — cron-only stuck sweep on the service-role client
        (admin as any).from('employees')
          .select('full_name, email, user_id, linked_user_ids')
          .eq('id', h.employeeId).maybeSingle(),
        (admin as any).from('training_curricula')
          .select('name').eq('id', h.curriculumId).maybeSingle(),
      ])
      // A failed read is NOT "a guard with no login/email": fail the hit before any leg runs, so nothing is sent and no marker records the other legs as done.
      if (empErr) throw new Error('employee read failed')
      const guard = emp?.full_name ?? 'A guard'
      const curriculumName: string = curr?.name ?? 'a training track'

      // Row's current dedup array. Negative markers record per-leg progress of an earlier run (see notified-tiers.ts): -tier = supervisors emailed but
      // their inbox copy failed; supervisor-delivered = the supervisor leg is done; others = admin broadcast + the guard's own notice are done (#2520);
      // guard = the guard's own notice is done; admin-emailed = admins emailed but the admin inbox copy failed (#3046).
      const prev = rows.find((r) => r.id === h.enrollmentId)?.stuck_notified_days ?? []
      const emailedAlready = isEmailed(prev, h.tier)
      const othersAlready = isOthersNotified(prev, h.tier)
      const supDone = isSupervisorDelivered(prev, h.tier)
      const guardDone = isGuardNotified(prev, h.tier)
      const adminEmailedAlready = isAdminEmailed(prev, h.tier)

      // Supervisor notification (detachment-routed), skipped once an earlier run delivered it. strictLookup: a failed supervisor/coverage read resolves as NOT
      // delivered and sends nothing to anyone, instead of the smaller audience being served and stamped (#2521). A not-delivered result does NOT skip the
      // admin and guard legs below: those run once per tier (markers) and the supervisor leg retries on its own next run (#2520).
      const supRes = supDone ? null : await notifySupervisors({
        allFailed: 'queue',
        inboxVia: 'daily-summary',
        type: 'training.guard_stuck',
        priority: 'high',
        detachmentId: h.detachmentId,
        title: 'Guard stuck in onboarding training',
        body: `${guard} has had no training activity for ${h.tier}+ days. Please follow up.`,
        payload: { employee_id: h.employeeId, tier: h.tier, source: 'cron' },
        restrictChannels: emailedAlready ? ['in_app'] : undefined,
        strictLookup: true,
      })
      // Delivered = no inbox copy expected, or it was written. An accepted email alone is NOT delivered: notifySupervisors emails even after a
      // failed inbox insert, and a supervisor with email off would then get nothing. Like post-inspections/automation.ts (pending_emailed), record
      // "emailed, inbox missing" (-tier) once (never rewritten from a stale snapshot), keep the hit due and retry only the inbox copy.
      const delivered = supRes === null || supervisorNoticeDelivered(supRes)

      // The other legs, once per tier whether or not the supervisor leg was delivered. A throw from either is held until the markers below are
      // written, so an accepted supervisor email is not forgotten.
      let adminDelivered = false
      let adminEmailedNow = false
      let guardRanNow = false
      let heldErr: unknown = null
      if (!othersAlready) {
        try {
          // Admin broadcast notification. Like the supervisor leg, notifyAdmins RESOLVES with inAppExpected && no row id when the inbox insert
          // fails (it may still have emailed), so that is NOT delivered; the retry then asks for the inbox copy only (#3046, #2235).
          const adminRes = await notifyAdmins({
            allFailed: 'queue',
            type: 'training.guard_stuck',
            priority: 'high',
            resourceType: 'employees',
            resourceId: h.employeeId,
            title: 'Guard stuck in onboarding training',
            body: `${guard} has had no training activity for ${h.tier}+ days.`,
            payload: { employee_id: h.employeeId, tier: h.tier },
            restrictChannels: adminEmailedAlready ? ['in_app'] : undefined,
          })
          adminDelivered = adminNoticeDelivered(adminRes)
          adminEmailedNow = adminRes.emailSent && !adminDelivered && !adminEmailedAlready
        } catch (e) {
          heldErr = e
        }

        // ── The person themselves ────────────────────────────────────────────
        // The notices above go to OTHER PEOPLE. This is the leg that tells the
        // person who actually owes the training. Best-effort on purpose: it must
        // not be able to block the supervisor backbone's dedup stamp, so it
        // swallows its own errors (same contract as recert-sweep's guard notice).
        // Independent of the admin result, and sent once (guard marker).
        if (!guardDone) {
          try {
            const userIds = [
              ...(emp?.user_id ? [emp.user_id as string] : []),
              ...((emp?.linked_user_ids ?? []) as string[]),
            ].filter((v, i, a) => a.indexOf(v) === i)
            if (userIds.length > 0) {
              personalNotified += await fireGuardStuckNotice(admin, h, userIds, curriculumName)
            } else if (emp?.email) {
              // No login at all — email is the only way to reach them. The invite drive
              // is the real fix for these people; this is a best-effort nudge meanwhile.
              personalEmailed += await emailGuardStuckNotice(emp.email as string, guard, h, curriculumName)
            }
            guardRanNow = true
          } catch (e) {
            heldErr = heldErr ?? e
          }
        }
      }
      const othersDoneNow = !othersAlready && adminDelivered && (guardRanNow || guardDone)

      if (!delivered || !(othersAlready || othersDoneNow) || heldErr) {
        // ONE write of whatever is new, from the snapshot read this run. A failed marker write only risks a repeat; a lost notice is worse.
        let next = prev
        if (!delivered && supRes?.emailSent && !emailedAlready) next = withEmailed(next, h.tier)
        if (delivered && !supDone) next = withSupervisorDelivered(next, h.tier)
        if (adminEmailedNow) next = withAdminEmailed(next, h.tier)
        if (guardRanNow) next = withGuardNotified(next, h.tier)
        if (othersDoneNow) next = withOthersNotified(next, h.tier)
        if (next !== prev) {
          // Compare-and-set on the snapshot: an overlapping run that already stamped the tier must not be overwritten by this late marker write.
          const { data: marked, error: markErr } = await (admin as any)
            .from('training_enrollments')
            .update({ stuck_notified_days: next })
            .eq('id', h.enrollmentId)
            .filter('stuck_notified_days', 'eq', pgArrayLiteral(prev))
            .select('id')
          if (markErr) console.error('[training-stuck-sweep] progress marker write failed', { enrollmentId: h.enrollmentId, error: markErr })
          else if (((marked ?? []) as unknown[]).length === 0) console.warn('[training-stuck-sweep] progress marker skipped: the row changed since this run read it', { enrollmentId: h.enrollmentId })
        }
        if (!delivered) throw new Error('supervisor notice not delivered')
        throw heldErr ?? new Error('admin broadcast not delivered')
      }

      // Stamp dedup tier (fire-then-stamp: at-least-once delivery). Reached only
      // when the supervisor notice was delivered and the admin broadcast resolved
      // delivered; anything else throws above and skips the stamp → retry. The
      // personal leg is deliberately outside that contract — it can't fail the
      // run. Drops every pending marker.
      const { error: stampErr } = await (admin as any)
        .from('training_enrollments')
        .update({ stuck_notified_days: withDelivered(prev, h.tier) })
        .eq('id', h.enrollmentId)
      if (stampErr) throw new Error('stamp failed')

      fired++
    } catch {
      errors++
      console.error('[training-stuck-sweep] hit failed', { enrollmentId: h.enrollmentId })
    }
  }

  return { scanned: rows.length, fired, errors, backfilled, deferred, personalNotified, personalEmailed }
}
