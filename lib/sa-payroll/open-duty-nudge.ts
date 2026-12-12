// lib/sa-payroll/open-duty-nudge.ts
// Hourly SA open-duty nudge (SA Payroll PR 3). An SA whose duty Start has no
// matching End (or an orphan End) older than sa_payroll_open_duty_nudge_hours
// gets a personal notification — at most one per open duty per PHT day.
//
// Idempotency: the spec forbids touching sa_soundoffs, so dedup is stateless —
// today's `notifications` rows for the kind are read back and matched by
// payload.soundoff_id. Fire order is insert-then-count (at-least-once): a
// crash between inserts re-fires only the not-yet-inserted targets next run.
// The email channel rides the same in-app dedup anchor — a target that
// produced zero inserts (opt-out / no login) sends no email either, otherwise
// it would repeat every hourly run with nothing to dedup against.
//
// Pairing is NOT reimplemented: buildDutyLedger (the payroll engine) computes
// openDuties, so the cron and the payroll page can never disagree on what an
// open duty is.

import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { buildDutyLedger, phtDateOf, PAIRING_SETTINGS, type SoundoffInput } from './duty-ledger'
import { getOpenDutyNudgeHours } from './settings'
import { readFailed } from './read-failed'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { sendEmail } from '@/lib/notifications/email'
import { buildFooter } from '@/lib/notifications/templates'
import { APP_URL } from './unsubmitted-nudge'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const NUDGE_KIND = 'sa_payroll.open_duty_nudge'
/** How far back to scan for open duties. Old enough to catch a forgotten End
 *  across a long weekend; a duty older than this is a data-cleanup job (grid
 *  red flag + submit block), not a nudge. */
export const NUDGE_LOOKBACK_DAYS = 7

const HOUR_MS = 3_600_000

export type NudgeSoundoffRow = {
  id: string
  sa_id: string
  submitted_at: string
  type: 'start' | 'end'
  status: 'on_duty' | 'day_off'
  shift: 'DS' | 'NS' | null
}

export type NudgeTarget = {
  saId: string
  soundoffId: string
  kind: 'unpaired_start' | 'orphan_end'
  at: string
  workDate: string
}

/** Pure: which open duties deserve a nudge right now. */
export function findNudgeTargets(input: {
  soundoffs: NudgeSoundoffRow[]
  nowIso: string
  thresholdHours: number
  alreadyNudgedSoundoffIds: Set<string>
}): NudgeTarget[] {
  const { soundoffs, nowIso, thresholdHours, alreadyNudgedSoundoffIds } = input
  const nowMs = Date.parse(nowIso)
  const periodEnd = phtDateOf(nowIso)
  const periodStart = addDaysPHT(periodEnd, -NUDGE_LOOKBACK_DAYS)

  const bySa = new Map<string, SoundoffInput[]>()
  for (const r of soundoffs) {
    const list = bySa.get(r.sa_id) ?? []
    list.push({ id: r.id, submittedAt: r.submitted_at, type: r.type, status: r.status, shift: r.shift })
    bySa.set(r.sa_id, list)
  }

  const targets: NudgeTarget[] = []
  for (const [saId, saSoundoffs] of bySa) {
    const summary = buildDutyLedger({
      periodStart, periodEnd, soundoffs: saSoundoffs,
      activities: [], coverups: [], settings: PAIRING_SETTINGS,
    })
    for (const open of summary.openDuties) {
      // id is optional on OpenDuty (hand-built inputs may omit it); rows from
      // the DB always carry one — skipping id-less entries is expected here.
      if (!open.id) continue
      if (alreadyNudgedSoundoffIds.has(open.id)) continue
      if (nowMs - Date.parse(open.at) < thresholdHours * HOUR_MS) continue
      targets.push({ saId, soundoffId: open.id, kind: open.kind, at: open.at, workDate: open.workDate })
    }
  }
  return targets
}

/** Pure: in-app card copy per target. */
export function nudgeCopy(t: NudgeTarget): { title: string; body: string } {
  const when = formatPhtDateTime(t.at, 'medium')
  if (t.kind === 'orphan_end') {
    return {
      title: '⚠ End of Duty without a Start',
      body: `You filed an End of Duty on ${when} with no matching Start. Fix the sound-off so your payroll hours count.`,
    }
  }
  return {
    title: "⏱ Open duty — don't forget to End",
    body: `You started duty on ${when} and haven't filed End of Duty. Open duties count 0 payroll hours until closed.`,
  }
}

/** Pure: email copy per target (email channel is optional via the registry). */
export function nudgeEmail(t: NudgeTarget, saName: string): { subject: string; html: string } {
  const copy = nudgeCopy(t)
  const href = t.kind === 'orphan_end'
    ? `/dashboard/reports/securityassistant/soundoff/${t.soundoffId}/edit`
    : `/dashboard/reports/securityassistant/soundoff/new?end_for=${t.soundoffId}`
  return {
    subject: `[Eagle Watch] ${copy.title.replace(/^[^\w]+\s*/, '')}`,
    html: [
      `<p>Hi ${saName},</p>`,
      `<p>${copy.body}</p>`,
      `<p><a href="https://ewiapp.eaglewatch.ph${href}">Open the sound-off form</a> to fix it.</p>`,
      `<p style="color:#6b7280;font-size:12px">Automated reminder — sent at most once per open duty per day.</p>`,
    ].join('\n'),
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** IMPURE: the cron body. Fetch → dedup → nudge (in-app per login, + optional
 *  email). Per-target failures are counted, never thrown (a bad employee row
 *  must not starve the rest); top-level query failures throw so withCronHealth
 *  records the run as failed. */
export async function runSaOpenDutyNudge(
  sb: any,
  opts: { now?: Date } = {},
): Promise<Record<string, unknown>> {
  const now = opts.now ?? new Date()
  const nowIso = now.toISOString()

  const [thresholdHours, meta] = await Promise.all([
    getOpenDutyNudgeHours(sb),
    getNotificationMeta('personal', NUDGE_KIND),
  ])
  if (!meta.enabled) {
    return { skipped: 'registry_disabled', thresholdHours }
  }

  const lookbackIso = phtDayBoundsUtc(addDaysPHT(phtDateOf(nowIso), -NUDGE_LOOKBACK_DAYS)).gteUtc
  const { data: soundoffRows, error: soErr } = await sb
    .from('sa_soundoffs')
    .select('id, sa_id, submitted_at, type, status, shift')
    .gte('submitted_at', lookbackIso)
    .is('deleted_at', null)
    .order('submitted_at', { ascending: true })
  if (soErr) throw new Error(`sa_soundoffs fetch failed: ${soErr.message}`)

  // Today's already-sent nudges (PHT day) → dedup set by payload.soundoff_id.
  // Derived from the injected clock (opts.now), same as the targets — mixing
  // in the real wall clock here would skew the dedup window in tests/backfills.
  const { gteUtc } = phtDayBoundsUtc(phtDateOf(nowIso))
  const { data: sentRows, error: sentErr } = await sb
    .from('notifications')
    .select('payload')
    .eq('kind', NUDGE_KIND)
    .gte('created_at', gteUtc)
  if (sentErr) throw new Error(`notifications dedup fetch failed: ${sentErr.message}`)
  const alreadyNudgedSoundoffIds = new Set<string>(
    ((sentRows ?? []) as Array<{ payload: Record<string, unknown> | null }>)
      .map((r) => (r.payload?.soundoff_id as string | undefined) ?? '')
      .filter(Boolean),
  )

  const targets = findNudgeTargets({
    soundoffs: (soundoffRows ?? []) as NudgeSoundoffRow[],
    nowIso,
    thresholdHours,
    alreadyNudgedSoundoffIds,
  })

  let notified = 0
  let emailed = 0
  let errors = 0
  for (const t of targets) {
    try {
      const { data: emp, error: empErr, status: empStatus } = await sb
        // pii-read: service-role — cron-only; sb is the service-role client built by withCronHealth
        .from('employees')
        .select('full_name, user_id, linked_user_ids, email')
        .eq('id', t.saId)
        .maybeSingle()
      // A failed read is not "this SA has no login": count the target as failed (below), do not skip it quietly.
      if (readFailed({ error: empErr, status: empStatus })) throw empErr ?? new Error('employee read never reached the server')
      const userIds = Array.from(
        new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean) as string[]),
      )
      // Registry-routed per target (personal). meta.enabled was already checked
      // upfront for the whole run — this is the per-target backstop that also
      // lets an enabled+routed registry audience override the legacy userIds.
      const dispatch = await resolveDispatch(
        'personal', NUDGE_KIND, { subjectGuardUserIds: userIds }, 'sa-payroll',
      )
      // 'skip' is a dispatch-contract backstop: the run-level meta.enabled
      // check above already owns "disabled" (same cached meta read).
      if (dispatch.mode === 'skip') continue
      const targetIds = dispatch.mode === 'registry' ? dispatch.recipientIds : userIds

      const copy = nudgeCopy(t)
      let insertedForTarget = 0
      // The email goes to the SA's one address: any login of THEIRS that opted out of this kind blocks it, and the
      // one-click footer is signed for their first own login that got the in-app row. Other routed recipients (an admin)
      // get the in-app row only: they never block the email or sign its footer.
      let kindOff = false
      let footerUserId: string | null = null
      const ownLogins = new Set(userIds)
      for (const uid of targetIds) {
        const own = ownLogins.has(uid)
        // Registry mandatory=false → honor the per-user opt-out.
        const { data: pref, error: prefErr, status: prefStatus } = await sb
          .from('user_notification_preferences').select('prefs').eq('user_id', uid).maybeSingle()
        // Unknown opt-out is not "has not opted out": do not send.
        if (readFailed({ error: prefErr, status: prefStatus })) throw prefErr ?? new Error('preference read never reached the server')
        if (((pref?.prefs ?? {}) as Record<string, boolean>)[NUDGE_KIND] === false) { if (own) kindOff = true; continue }
        const { error } = await sb.from('notifications').insert({
          recipient_id: uid,
          kind: NUDGE_KIND,
          related_guard_id: t.saId,
          payload: {
            soundoff_id: t.soundoffId, duty_kind: t.kind, at: t.at,
            work_date: t.workDate, title: copy.title, source: 'cron',
          },
        })
        if (error) throw error
        insertedForTarget++
        if (own) footerUserId ??= uid
        notified++
      }
      // Optional email copy — registry channel toggle + global env gate.
      // Email rides the in-app dedup anchor — no insert (opt-out / no login)
      // means no email, otherwise it would repeat hourly.
      if (
        insertedForTarget > 0 &&
        !kindOff &&
        meta.channels.includes('email') &&
        process.env.EMAIL_NOTIFICATIONS_ENABLED === 'true' &&
        emp?.email
      ) {
        const mail = nudgeEmail(t, emp.full_name ?? 'there')
        const res = await sendEmail({
          to: emp.email,
          subject: mail.subject,
          html: mail.html + buildFooter(NUDGE_KIND, footerUserId, APP_URL),
          log: { source: 'personal', kind: NUDGE_KIND, resourceType: 'sa_soundoffs', resourceId: t.soundoffId },
          throttle: { source: 'personal', kind: NUDGE_KIND },
        })
        if (res.ok) emailed++
      }
    } catch (e) {
      errors++
      console.error('[sa-open-duty-nudge] target failed', { saId: t.saId, soundoffId: t.soundoffId, error: e })
    }
  }

  return { scanned: (soundoffRows ?? []).length, targets: targets.length, notified, emailed, errors, thresholdHours }
}
