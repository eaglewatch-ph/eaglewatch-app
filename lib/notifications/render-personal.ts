import { UUID_RE } from '@/lib/uuid'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { STATUS_LABELS } from '@/lib/employees'
import { nudgeCardBody } from '@/lib/sa-payroll/nudge-card-body'
import type { EmployeeStatus } from '@/types/master-lists'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatDatePHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { digestStoresFromPayload, dqDigestCopy } from '@/lib/store-shifts/dq-digest-copy'
import { dmcHrefForPeriod, PERIOD_CODE_RE } from '@/lib/dmc/href'
import { isSevenDayNoticeKind, sevenDayNoticeCopy, sevenDayNoticeHref } from '@/lib/seven-day/notice-copy'

export type PersonalRenderJoins = {
  guardRequest?: { request_type: RequestType; start_date: string; end_date: string | null; subjectGuardName?: string | null } | null
  relatedGuardName?: string | null
}

// Compact notification-card copy — deliberately shorter than canonical.
const TYPE_LABEL: Record<RequestType, string> = {
  ...REQUEST_TYPE_LABEL,
  swap_day_off: 'Swap DO',
  consecutive_day_off: 'Consecutive DO',
}

function dateRange(start: string, end: string | null): string {
  if (!end || end === start) return start
  return `${start} → ${end}`
}

/** sa_payroll.unsubmitted_nudge. New rows store title + a compact body; the 70
 *  rows written before 2026-10-05 have only title/period_codes/period_ids, so
 *  the body is rebuilt by the SAME helper the sender uses to store it. */
function renderUnsubmittedNudge(p: Record<string, any>): { title: string; body: string } {
  const codes = Array.isArray(p.period_codes) ? (p.period_codes as unknown[]).map(String) : []
  const ids = Array.isArray(p.period_ids) ? (p.period_ids as unknown[]).map(String) : []
  const count = codes.length || ids.length
  const title = typeof p.title === 'string' && p.title
    ? p.title
    : count === 1 && codes[0]
      ? `Payroll DMC ${codes[0]} not submitted`
      : count > 1
        ? `${count} payroll DMCs not submitted`
        : 'Payroll DMC not submitted'
  const body = typeof p.body === 'string' && p.body
    ? p.body
    : nudgeCardBody({
        codes,
        ids,
        openDuties: p.open_duties && typeof p.open_duties === 'object' ? (p.open_duties as Record<string, unknown>) : null,
      })
  return { title, body }
}

/** sa_payroll.correction_decided. The sender stores title + body (note included) in the payload; a row without them is rebuilt from
 *  decision + note. An unknown decision is a neutral card, never a throw. (Not imported from lib/sa-payroll/corrections/notify.ts:
 *  that module is server-only and this one reaches the browser.) */
function renderCorrectionDecided(p: Record<string, any>): { title: string; body: string } {
  const stored = typeof p.title === 'string' && p.title && typeof p.body === 'string' && p.body ? { title: p.title, body: p.body } : null
  const note = typeof p.note === 'string' && p.note.trim() ? p.note.trim() : null
  if (p.decision === 'approved') {
    return stored ?? { title: 'Correction approved', body: 'A reviewer approved your correction request. Your payroll now counts it.' }
  }
  if (p.decision === 'rejected') {
    return stored ?? { title: 'Correction not approved', body: `A reviewer did not approve your correction request.${note ? ` Reviewer's note: ${note}` : ''} If you still need it fixed, contact your reviewer.` }
  }
  return { title: 'Correction request update', body: 'A reviewer updated your correction request.' }
}

/** doc201.hard_copy_*. The daily promise sweep stores the worded title + body in the payload; a row without them gets the kind's generic line.
 *  Never throws. */
function renderHardCopyNotice(kind: string, p: Record<string, any>): { title: string; body: string } {
  if (typeof p.title === 'string' && p.title && typeof p.body === 'string') return { title: p.title, body: p.body }
  const title = kind === 'doc201.hard_copy_overdue' ? 'A hard copy is past its due date'
    : kind === 'doc201.hard_copy_due' ? 'A hard copy is due today' : 'A hard copy is due tomorrow'
  return { title, body: '' }
}

/** doc201.licence_expiring / doc201.licence_expired. The licence sweep stores the worded title + body in the payload; a row without them gets
 *  the kind's generic line. Never throws. */
function renderLicenceNotice(kind: string, p: Record<string, any>): { title: string; body: string } {
  if (typeof p.title === 'string' && p.title && typeof p.body === 'string') return { title: p.title, body: p.body }
  return { title: kind === 'doc201.licence_expired' ? 'Your security licence has expired' : 'Your security licence is about to expire', body: '' }
}

/** resignation_last_day_sa / _hr (#2607). The nightly SQL run freezes everything in the payload; the text is built from it here, so a notice reads the same
 *  whenever it is opened. The paper line comes from the hard-copy projection at send time. Never throws. */
function renderResignationNotice(p: Record<string, any>): { title: string; body: string } {
  const name = typeof p.employee_name === 'string' && p.employee_name ? p.employee_name : 'A guard'
  const lastDay = typeof p.last_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.last_day) ? formatShortDatePHT(p.last_day) : null
  const left = typeof p.days_left === 'number' ? p.days_left : null
  const paper = p.paper === 'with_hr' ? 'Original letter: with HR.'
    : p.paper === 'collected' ? `Original letter: collected by ${typeof p.paper_by === 'string' && p.paper_by ? p.paper_by : 'a supervisor'}.`
    : p.paper === 'to_bring' ? 'Original letter: guard to bring.'
    : 'Original letter: not yet with HR.'
  const noSa = p.no_sa === true ? ' No supervisor is assigned to the site.' : ''
  if (left !== null && left < 0) {
    // the overdue run names the Resignation movement that is waiting (tier -1 only); a malformed key keeps the old text
    const waiting = typeof p.movement_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.movement_id)
      ? ' A Resignation movement is waiting on Guard Movement for Discipline or Deployment to acknowledge.' : ''
    return { title: 'Resignation: last working day has passed', body: `${name}'s last working day was ${lastDay ?? 'earlier'} and they are still not marked resigned. ${paper}${noSa}${waiting}` }
  }
  const when = left === null ? 'coming up' : left === 0 ? 'today' : left === 1 ? 'in 1 day' : `in ${left} days`
  return { title: `Resignation: last working day ${when}`, body: `${name}'s last working day is ${when}${lastDay ? ` (${lastDay})` : ''} — line up a replacement. ${paper}${noSa}` }
}

/** resignation_movement_filed (#2607 ruling f): the nightly run filed a pending Resignation movement (state 'filed') or could not, for want of a site
 *  (state 'no_site'). Everything is frozen in the payload; the text is built from it here. Never throws. */
function renderResignationMovementFiled(p: Record<string, any>): { title: string; body: string } {
  const name = typeof p.employee_name === 'string' && p.employee_name ? p.employee_name : 'A guard'
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const ymd = typeof p.last_day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(p.last_day) : null
  const lastDay = ymd && Number(ymd[2]) >= 1 && Number(ymd[2]) <= 12 ? `${Number(ymd[3])} ${MONTHS[Number(ymd[2]) - 1]} ${ymd[1]}` : 'earlier'
  if (p.state === 'no_site') {
    return {
      title: 'Resignation not filed: no site on record',
      body: `${name}'s last working day (${lastDay}) passed, but the guard has no site on record, so it was not filed automatically. File the Resignation by hand.`,
    }
  }
  return {
    title: 'Resignation filed automatically',
    body: `${name}'s last working day (${lastDay}) passed with no Resignation movement. It is waiting on Guard Movement: acknowledge it, or cancel it if the guard is staying.`,
  }
}

/** sa_payroll.day_flagged. The sender stores title + body in the payload; a row without them is rebuilt from the note. Never throws. */
function renderDayFlagged(p: Record<string, any>): { title: string; body: string } {
  if (typeof p.title === 'string' && p.title && typeof p.body === 'string' && p.body) return { title: p.title, body: p.body }
  const note = typeof p.note === 'string' && p.note.trim() ? p.note.trim() : null
  return {
    title: 'A day on your payroll was flagged',
    body: note ? `An admin flagged a day on your payroll: ${note}` : 'An admin flagged a day on your payroll.',
  }
}

const ADDRESS_FLAG_REASON_LABEL: Record<string, string> = {
  wrong_address: 'Wrong address',
  looks_fake: 'Looks fake',
  could_not_explain: "Guard couldn't explain",
  other: 'Other',
}

/** The three address-check notices a guard gets (written by SQL, payload {event_id, outcome, reason, submitted_on}: codes only, no address,
 *  no note). The date is the report's PHT date the SQL stored in `submitted_on`, never the notice's own time. */
function renderAddressCheckNotice(kind: string, p: Record<string, any>): { title: string; body: string } {
  if (kind === 'accessibility_address_flag_withdrawn') {
    return { title: 'The flag on your address update was withdrawn', body: 'Your supervisor withdrew the flag on your address update. No action needed.' }
  }
  if (kind === 'accessibility_address_ruled') {
    return { title: 'HR finished reviewing your address', body: 'HR finished reviewing your address. Open Accessibility to see the address on file.' }
  }
  const on = typeof p.submitted_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.submitted_on) ? ` on ${formatDatePHT(p.submitted_on)}` : ''
  const reason = ADDRESS_FLAG_REASON_LABEL[String(p.reason)] ?? 'Other'
  const effect = p.outcome === 'restored' ? 'Your address on file was put back to the one before.'
    : p.outcome === 'changed_since' ? 'Your address on file was not changed.'
    : 'Your address on file stays as it is.'
  return {
    title: 'Your address update was flagged',
    body: `Your address update${on} was flagged by your supervisor (Reason: ${reason}). ${effect} Please talk to your supervisor or HR.`,
  }
}

/** Pure: derive {title, body} for a personal `notifications` row from its kind +
 *  payload + the two FK joins. Mirrors the old CardCopy switch exactly. */
export function renderPersonalNotif(
  kind: string,
  payload: Record<string, unknown> | null,
  joins: PersonalRenderJoins,
): { title: string; body: string } {
  const p = (payload ?? {}) as Record<string, any>
  if (isSevenDayNoticeKind(kind)) return sevenDayNoticeCopy(kind, p)
  const req = joins.guardRequest ?? null
  const guardName = req?.subjectGuardName ?? 'a guard'
  const type = req ? TYPE_LABEL[req.request_type] : 'request'
  const range = req ? dateRange(req.start_date, req.end_date) : ''
  switch (kind) {
    case 'vote_needed': return { title: 'Co-guard agreement requested', body: `${guardName}${range ? ` · ${range}` : ''}` }
    case 'vote_cast': return { title: 'A co-guard agreed', body: `${type} for ${guardName}` }
    case 'vote_cast_disagree': return { title: 'A co-guard disagreed', body: `${type} for ${guardName}` }
    case 'request_new_in_queue': return { title: `New ${type} request in queue`, body: `For ${guardName}${range ? ` · ${range}` : ''}` }
    case 'request_approved': return { title: `${type} request approved`, body: range }
    case 'request_flagged': { const reason = typeof p.reason === 'string' ? p.reason : null; return { title: `${type} request flagged for revision`, body: reason ?? 'See admin remarks' } }
    case 'request_cancelled': return { title: `${type} request cancelled`, body: range }
    case 'request_resubmitted': return { title: 'Flagged request resubmitted', body: `${type} for ${guardName}` }
    case 'request_materialized': return { title: `${type} starts today`, body: range }
    case 'request_auto_returned': return { title: 'Your status returned to On Duty', body: `${type}${range ? ` · ${range}` : ''}` }
    case 'request_materialization_blocked': {
      // Written by cron_materialize_due_requests when the subject guard's record
      // went permanently out between approval and start_date. The request stays
      // approved but can never fire, so the copy has to say what to DO about it.
      // 3b-1 B8: a transfer whose target store closed (block_reason 'store_closed', set by the cron route, which reads the store from the
      // request). The guard's record is fine; the destination is gone, and the request has no re-point path, so cancel and re-file.
      if (p.block_reason === 'store_closed') {
        const store = typeof p.store_name === 'string' && p.store_name ? p.store_name : 'the target store'
        const when = typeof p.end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.end_date) ? `which closed on ${formatDatePHT(p.end_date)}` : 'which has closed'
        return {
          title: `${type} request could not start`,
          body: `${guardName} was to move to ${store}, ${when}, so nothing was filed. Cancel this request and file a new transfer to an open store.`,
        }
      }
      // Expired-licence duty block (plan 2026-11-17-licence-duty-block): the nightly run refused to post a transfer for a guard whose security
      // licence is expired / has no date ('licence'), or could not return a guard from a day-off ('licence_return', rev 5 F5: they would
      // otherwise sit on a day-off status unseen). The request stays approved; HR fixes the licence date or a Deployment editor completes it.
      if (p.block_reason === 'licence') {
        return {
          title: `${type} request could not start`,
          body: `${guardName}'s security licence is expired or has no expiry date, so the transfer was not applied. Renew or enter the licence date, or ask a Deployment editor to approve it with a reason.`,
        }
      }
      if (p.block_reason === 'licence_return') {
        return {
          title: 'Returned from day off, but the security licence is expired',
          body: `${guardName} was due back on duty after a day off, but the security licence is expired or has no date: check where the guard is posted.`,
        }
      }
      // A transfer the nightly run could not apply on several nights in a row (the cron route's stuck-transfer notice): the guard and the
      // stores are fine, a record was busy or the request changed under the run. It keeps retrying; the supervisor can ask an admin or cancel.
      if (p.block_reason === 'still_busy') {
        const nights = typeof p.nights === 'number' && Number.isFinite(p.nights) ? p.nights : 7
        const since = typeof p.first_night === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.first_night) ? ` since ${formatDatePHT(p.first_night)}` : ''
        return {
          title: `${type} request has not started yet`,
          body: `${guardName}'s ${type.toLowerCase()} was not applied on ${nights} nightly runs${since} (a guard or store record was busy, or the request changed). It keeps retrying; ask an admin to check, or cancel the request.`,
        }
      }
      const raw = typeof p.guard_status === 'string' ? p.guard_status : null
      const status = raw ? (STATUS_LABELS[raw as EmployeeStatus] ?? raw) : 'permanently out'
      return {
        title: `${type} request could not start`,
        body: `${guardName}'s record is ${status}, so nothing was filed${range ? ` for ${range}` : ''}. Cancel the request — a returning guard is re-enrolled with a new guard code.`,
      }
    }
    case 'dar.idof_shortfall': return { title: `DAR IDOF shortfall · ${p.work_date ?? 'date'}`, body: `DS: ${p.ds_rendered ?? '?'}/${p.ds_authorized ?? '?'} · NS: ${p.ns_rendered ?? '?'}/${p.ns_authorized ?? '?'}` }
    case 'dar.idof_review_requested': return { title: `IDOF review requested · ${p.work_date ?? ''}`, body: 'Admin flagged an IDOF mismatch needing review.' }
    case 'dar.empty_pool_blocked': return { title: `Empty pool blocked DAR · ${p.work_date ?? ''}`, body: 'IDOF authorizes coverage but no posts are configured. Build the pool to enable DAR.' }
    case 'movement_discipline_case_filed': { const actor = (p.actor_full_name as string | null) ?? 'A supervisor'; const vc = (p.violation_count as number | null) ?? null; const g = joins.relatedGuardName ?? 'a guard'; return { title: `⚠ Discipline-case RBTD filed by ${actor}`, body: `${g}${vc !== null ? ` · ${vc} of 4 violation${vc === 1 ? '' : 's'}` : ''}` } }
    case 'movement_acknowledged': { const who = (p.actor_full_name as string | null) ?? 'An admin'; const g = joins.relatedGuardName ?? 'a guard'; return { title: 'Movement acknowledged', body: `${who} acknowledged the movement you filed for ${g}.` } }
    case 'movement_flagged': { const who = (p.actor_full_name as string | null) ?? 'An admin'; const g = joins.relatedGuardName ?? 'a guard'; const reason = typeof p.reason === 'string' ? p.reason : null; return { title: '⚠ Movement flagged', body: `${who} flagged the movement you filed for ${g}.${reason ? ` Reason: ${reason}` : ' Review needed.'}` } }
    case 'movement_approved_back_to_duty': { const who = (p.actor_full_name as string | null) ?? 'An admin'; const g = joins.relatedGuardName ?? 'a guard'; return { title: 'Back-to-duty approved', body: `${who} approved the back-to-duty return you filed for ${g}. Assignment Order still pending.` } }
    case 'movement_back_to_duty': { const g = joins.relatedGuardName ?? 'a guard'; return { title: 'Guard back to duty', body: `${g}, whose return you filed, is back on duty (Assignment Order filed).` } }
    case 'arrival_soundoff_overdue': { const g = joins.relatedGuardName ?? (p.guard_full_name as string | null) ?? 'A guard'; const det = (p.detachment_name as string | null) ?? 'their new post'; const shift = (p.shift as string | null) ?? null; return { title: '⏱ Arrival overdue', body: `${g} has not sounded off arrival at ${det}${shift ? ` (${shift})` : ''}. Follow up to confirm the guard reported to post.` } }
    case 'arrival_soundoff_officer_escalation': { const g = joins.relatedGuardName ?? (p.guard_full_name as string | null) ?? 'A guard'; const det = (p.detachment_name as string | null) ?? 'their new post'; const shift = (p.shift as string | null) ?? null; return { title: '⚠ Still overdue — escalated', body: `${g} is STILL not sounded off at ${det}${shift ? ` (${shift})` : ''}. Escalated to deployment officers — dispatch a reliever or follow up now.` } }
    case 'arrival_soundoff_manager_escalation': { const g = joins.relatedGuardName ?? (p.guard_full_name as string | null) ?? 'A guard'; const det = (p.detachment_name as string | null) ?? 'their new post'; const shift = (p.shift as string | null) ?? null; return { title: '⚠ Still overdue — escalated to manager', body: `${g} is STILL not sounded off at ${det}${shift ? ` (${shift})` : ''}. Still unresolved — escalated to the deployment manager. Immediate action needed.` } }
    case 'arrival_soundoff_reminder': { const det = (p.detachment_name as string | null) ?? 'your new post'; return { title: 'Confirm your arrival', body: `Please confirm you've arrived at ${det}. Tap to sound off.` } }
    case 'dmc.signed_scan_by_sa': {
      // the sender stores the worded title + body in the payload; a row without them gets the generic line
      if (typeof p.title === 'string' && p.title && typeof p.body === 'string') return { title: p.title, body: p.body }
      return { title: 'Signed DMC copy attached by the SA', body: 'Open the DMC to check it.' }
    }
    case 'dmc.signed_overdue_sa':
    case 'dmc.signed_overdue_admin_count': {
      // the cron stores the worded title + body in the payload; a row without them gets the generic line
      if (typeof p.title === 'string' && p.title && typeof p.body === 'string') return { title: p.title, body: p.body }
      return kind === 'dmc.signed_overdue_sa'
        ? { title: 'Signed DMC overdue', body: 'The store manager\'s signed DMC is past its due date. Attach the signed copy on the DMC page.' }
        : { title: 'Stores are overdue for a signed DMC', body: 'Open the Unsigned DMC tab to see which.' }
    }
    case 'website.lead_assigned': {
      const leadKind = (p.leadKind as string | null) === 'application' ? 'Application' : 'Inquiry'
      const label = (p.leadLabel as string | null) ?? ''
      return { title: 'A website lead was assigned to you', body: `${leadKind}${label ? `: ${label}` : ''}` }
    }
    case 'critical_incident.assigned': {
      const ref = (p.ref as string | null) ?? 'A critical incident'
      const site = (p.site as string | null) ?? null
      const type = (p.type as string | null) ?? null
      const detail = [type, site].filter(Boolean).join(' · ')
      return { title: `${ref} was assigned to you`, body: detail ? `${detail}. Open the case to review it, chase the CCTV hand-over and resolve it.` : 'Open the case to review it and resolve it.' }
    }
    case 'critical_incident.nudge': {
      const ref = (p.ref as string | null) ?? 'A critical incident'
      const actor = (p.actor_full_name as string | null) ?? 'An admin'
      const detail = [(p.type as string | null) ?? null, (p.site as string | null) ?? null].filter(Boolean).join(' · ')
      return { title: `${ref} still needs your attention`, body: `${actor} reminded you that this critical incident is still unresolved${detail ? ` (${detail})` : ''}. Open the case to review it and resolve it.` }
    }
    case 'critical_incident.owner_digest': return { title: 'Your critical incident cases need attention', body: (p.summary as string | null) ?? 'Cases past target or CCTV hand-overs outstanding.' }
    case 'training.guard_stuck_personal': {
      const track = (p.curriculum_name as string | null) ?? 'a training track'
      const days = typeof p.days_stuck === 'number' ? p.days_stuck : null
      // "Never started" is the common case for a newly-targeted track, where the
      // person may not know it was assigned at all — so that copy INTRODUCES the
      // course rather than scolding them for stalling on it.
      if (p.never_started) {
        return {
          title: 'You have training waiting',
          body: `${track} has been assigned to you and you haven't started it yet. Tap to begin — you can do it from your phone.`,
        }
      }
      return {
        title: 'Continue your training',
        body: `You haven't made progress on ${track}${days ? ` in ${days} days` : ''}. Tap to pick up where you left off.`,
      }
    }
    case 'training.refresher_due_personal': {
      const mod = (p.module_title as string | null) ?? 'a training module'
      const overdue = Boolean(p.overdue)
      const dueDay = (p.due_day as string | null) ?? null
      return {
        title: overdue ? '⏰ Your training refresher is overdue' : 'Your training refresher is due soon',
        body: overdue
          ? `Your "${mod}" refresher is overdue. Please retake it in the training portal to stay certified.`
          : `Your "${mod}" refresher is due${dueDay ? ` ${dueDay}` : ' soon'}. Retake it in the training portal to stay certified.`,
      }
    }
    case 'training.onboarding_completed_personal': {
      const curriculum = (p.curriculum_name as string | null) ?? 'your onboarding training'
      // Backfilled rows (guards who finished BEFORE this notice existed) get a
      // record-toned copy — "you just finished" would read as a glitch to
      // someone who completed months ago.
      if (p.backfill) {
        return {
          title: '🎓 Training complete on your record',
          body: `Your training record shows you've completed ${curriculum}. Your certificate is issued by the office — ask HR if you need a copy.`,
        }
      }
      return {
        title: '🎓 You completed your training',
        body: `You've finished ${curriculum}. Your certificate is issued by the office — ask HR if you need a copy.`,
      }
    }
    case 'training.retro_warning': {
      const curriculum = (p.curriculum_name as string | null) ?? 'an enforced training'
      const reason = p.reason === 'overdue' ? 'an overdue refresher' : 'incomplete training'
      return {
        title: 'Action needed: training access restriction coming',
        body: `${curriculum} has ${reason}. Complete it before the grace period ends to keep full access.`,
      }
    }
    case 'discipline.stalled_case_nudge': {
      const actor = (p.actor_full_name as string | null) ?? 'An admin'
      const g = joins.relatedGuardName ?? (p.guard_name as string | null) ?? 'a guard'
      return {
        title: '⏱ Stalled IAS case — action needed',
        body: `${actor} flagged the IAS case for ${g} as stalled (no action recorded for over 2 days). Please review and record an action.`,
      }
    }
    case 'discipline.stalled_case_escalation': {
      const g = joins.relatedGuardName ?? (p.guard_name as string | null) ?? 'a guard'
      const blotter = (p.blotter as string | null) ?? null
      return {
        title: '⚠ Stalled IAS case escalated — manager action needed',
        body: `The IAS case for ${g}${blotter ? ` (${blotter})` : ''} was auto-nudged and still has no action. Escalated to the department manager.`,
      }
    }
    case 'sa_payroll.open_duty_nudge': {
      const at = (p.at as string | null) ?? null
      const when = at
        ? formatPhtDateTime(new Date(at), 'medium')
        : null
      if ((p.duty_kind as string | null) === 'orphan_end') {
        return {
          title: '⚠ End of Duty without a Start',
          body: `You filed an End of Duty${when ? ` on ${when}` : ''} with no matching Start. Fix the sound-off so your payroll hours count.`,
        }
      }
      return {
        title: "⏱ Open duty — don't forget to End",
        body: `You started duty${when ? ` on ${when}` : ''} and haven't filed End of Duty. Open duties count 0 payroll hours until closed.`,
      }
    }
    case 'store_shifts.dq_confirm_post': {
      // Admin-clicked "Notify SA" from the store-shifts Data-quality Fix dialog
      // (lib/store-shifts/dq-notify-sa.ts). The sender stores the exact message in
      // payload.note; the fallback only covers a hand-built or older row without it.
      // A bulk "Ask SAs" sends ONE digest card per SA (payload.digest + payload.stores, no top-level store / shift /
      // note): it lists every store with its shift, built from the stores list (lib/store-shifts/dq-digest-copy.ts).
      const digest = digestStoresFromPayload(p)
      if (digest) return dqDigestCopy(digest)
      const store = (p.store as string | null) ?? null
      const shiftWord = p.shift === 'night' ? 'night' : 'day'
      return {
        title: store ? `Please confirm a store post · ${store}` : 'Please confirm a store post',
        body: (typeof p.note === 'string' && p.note.length > 0 ? p.note : null)
          ?? `Is the ${shiftWord} post${store ? ` at ${store}` : ''} still active, and what are its hours?`,
      }
    }
    case 'augmentation_reviewed': {
      const approved = Boolean(p.approved)
      const reason = typeof p.reason === 'string' ? p.reason : null
      return {
        title: approved ? 'Your augmentation report was approved' : 'Your augmentation report was rejected',
        body: approved ? 'It is now an authorized manhour entry.' : `Reason: ${reason ?? '—'}`,
      }
    }
    case 'accessibility_overdue_nudge': {
      const days = typeof p.days_overdue === 'number' ? p.days_overdue : null
      return {
        title: 'Your accessibility report is overdue',
        body: days !== null
          ? `Your 15-day accessibility profile confirmation is ${days} day${days === 1 ? '' : 's'} overdue. Please re-confirm your details.`
          : 'You have never submitted your accessibility profile confirmation. Please confirm your details.',
      }
    }
    case 'doc201_renewal.self_decided': {
      const doc = (p.doc_label as string | null) ?? 'Document'
      const outcome = p.outcome as string | null
      if (outcome === 'approved') {
        // `submitted_expiry` is present ONLY when an admin corrected the date
        // the guard typed — naming both dates is what stops the same mistake
        // next cycle.
        const submitted = typeof p.submitted_expiry === 'string' ? p.submitted_expiry : null
        if (submitted && p.new_expiry) {
          return {
            title: `${doc} renewal approved ✓`,
            body: `Your record now shows ${p.new_expiry}. You submitted ${submitted}, so the date was corrected from your document — please read the expiry carefully next time. (Iniba ang petsa base sa dokumento — tingnan mabuti ang expiry sa susunod.)`,
          }
        }
        return { title: `${doc} renewal approved ✓`, body: p.new_expiry ? `Your record now shows ${p.new_expiry}.` : 'Your record has been updated.' }
      }
      if (outcome === 'rejected') { const reason = typeof p.reason === 'string' ? p.reason : null; return { title: `${doc} renewal rejected`, body: `${reason ? `Reason: ${reason}. ` : ''}Please resubmit from My Documents. (Hindi tinanggap — ayusin at i-submit ulit sa My Documents.)` } }
      const wReason = typeof p.reason === 'string' ? p.reason : null
      return { title: `${doc} renewal withdrawn`, body: `Your submission was withdrawn by a supervisor or admin${wReason ? `: ${wReason}` : ''}. You can resubmit from My Documents.` }
    }
    case 'doc201_renewal.reopened': {
      const doc = (p.doc_label as string | null) ?? 'Document'
      return {
        title: `${doc} renewal reopened for review`,
        body: 'The earlier rejection was undone — we still have your photo on file, so there is no need to resubmit. It now shows Pending verification again. (Ibinalik sa pagsusuri — hindi na kailangan mag-submit ulit.)',
      }
    }
    case 'doc201_renewal.expiry_nudge': {
      const expired = (p.expired_count as number | null) ?? 0
      const expiring = (p.expiring_count as number | null) ?? 0
      const total = expired + expiring
      const labels = Array.isArray(p.doc_labels) ? (p.doc_labels as string[]).slice(0, 3).join(', ') : null
      return {
        title: expired > 0 ? `⚠ ${total} document${total === 1 ? '' : 's'} need${total === 1 ? 's' : ''} renewal` : `${total} document${total === 1 ? '' : 's'} expiring soon`,
        body: `${labels ?? 'See My Documents'}${labels && total > 3 ? '…' : ''} — renew now to keep your duty requirements complete. (May dokumento kang kailangang i-renew — buksan ang My Documents para mag-submit.)`,
      }
    }
    case 'sa_payroll.unsubmitted_nudge': return renderUnsubmittedNudge(p)
    case 'sa_payroll.correction_decided': return renderCorrectionDecided(p)
    case 'sa_payroll.day_flagged': return renderDayFlagged(p)
    case 'doc201.hard_copy_due_soon':
    case 'doc201.hard_copy_due':
    case 'doc201.hard_copy_overdue': return renderHardCopyNotice(kind, p)
    case 'doc201.licence_expiring':
    case 'doc201.licence_expired': return renderLicenceNotice(kind, p)
    case 'resignation_last_day_sa':
    case 'resignation_last_day_hr': return renderResignationNotice(p)
    case 'dar.claim_clash_decided': {
      // Frozen by the claims SQL (and the closed-pay hold resolver). One kind, one wording per outcome. site_name: count_at_attempt = the site that keeps the hours until the
      // reader files; counts_elsewhere = where the guard counts.
      const g = typeof p.guard_name === 'string' && p.guard_name ? p.guard_name : 'the guard'
      const mine = typeof p.attempt_detachment_name === 'string' && p.attempt_detachment_name ? p.attempt_detachment_name : 'your site'
      const other = typeof p.site_name === 'string' && p.site_name ? p.site_name : 'another site'
      const when = typeof p.work_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.work_date) ? formatDatePHT(p.work_date) : 'that day'
      if (p.outcome === 'count_at_attempt') {
        return {
          title: `${g} will count at ${mine}`,
          body: `The office decided ${g} counts at ${mine} on ${when}. Submit your report with ${g} on it; ${other} keeps the hours until you do.`,
        }
      }
      if (p.outcome === 'counts_elsewhere') {
        return {
          title: `${g} counts at ${other}`,
          body: `The office decided ${g} counts at ${other} on ${when}. Take ${g} off your report.`,
        }
      }
      // #2968 PR 1b (closed-pay hold): the office decided a hold. site_name = the site that keeps the guard (hold_kept) / the reader's own site (hold_counted).
      if (p.outcome === 'hold_kept') {
        return {
          title: `${g} counts at ${other}`,
          body: `The office kept ${g}'s hours at ${other} on ${when}. ${g} is marked Borrowed on your report.`,
        }
      }
      if (p.outcome === 'hold_counted') {
        return {
          title: `${g} counts at ${mine}`,
          body: `The office counted ${g} at ${mine} on ${when}.`,
        }
      }
      return {
        title: `No site counts ${g} now`,
        body: `No site counts ${g} on ${when} now. You can file ${g} on your report.`,
      }
    }
    case 'resignation_movement_filed': return renderResignationMovementFiled(p)
    case 'accessibility_address_flagged':
    case 'accessibility_address_flag_withdrawn':
    case 'accessibility_address_ruled': return renderAddressCheckNotice(kind, p)
    default: return { title: kind, body: '' }
  }
}

/** Pure: the personal-notification deep-link (extracted from CardCopy.viewHref).
 *  Viewer role decides where request / movement notifications land:
 *   - admin      → the admin detail page (richest)
 *   - supervisor → the supervisors-portal Movements & Requests tab (request:
 *                  ?req=<id> highlight/page-jump; movement: the bare tab, no
 *                  movement detail page exists)
 *   - guard      → null (guards have no request/movement management view) */
export function personalNotifHref(
  kind: string,
  payload: Record<string, unknown> | null,
  relatedMovementId: string | null,
  relatedRequestId: string | null,
  isAdmin: boolean,
  isSupervisor = false,
): string | null {
  const p = (payload ?? {}) as Record<string, any>
  if (isSevenDayNoticeKind(kind)) return sevenDayNoticeHref(kind, p)
  if (kind.startsWith('dar.')) {
    if (kind === 'dar.claim_clash_decided') {
      // the notice stores the blocked site and the date; the link is built here from ids (never a stored URL). Only a uuid / ISO date is trusted.
      const det = typeof p.attempt_detachment_id === 'string' && /^[0-9a-f-]{36}$/i.test(p.attempt_detachment_id) ? p.attempt_detachment_id : null
      const day = typeof p.work_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.work_date) ? p.work_date : null
      if (!det || !day) return null
      return isSupervisor ? `/dashboard/supervisors-portal/daily-reports/${day}/dar?det=${det}` : `/dashboard/admin/manhour/dar/${det}/${day}`
    }
    if (kind === 'dar.idof_review_requested') return p.idof_url ?? null
    return p.dar_url ?? p.posts_url ?? null
  }
  if (kind === 'augmentation_reviewed') return '/dashboard/supervisors-portal/daily-reports'
  if (kind === 'arrival_soundoff_overdue') return '/dashboard/admin/deployment/arrival-soundoffs'
  if (kind === 'arrival_soundoff_officer_escalation' || kind === 'arrival_soundoff_manager_escalation') return '/dashboard/admin/deployment/arrival-soundoffs?status=overdue'
  if (kind === 'arrival_soundoff_reminder') return '/dashboard/reports/guard/arrival'
  if (kind === 'training.refresher_due_personal') return '/dashboard/training'
  if (kind === 'training.guard_stuck_personal') return '/dashboard/training'
  if (kind === 'training.onboarding_completed_personal') return '/dashboard/training/records'
  if (kind === 'accessibility_overdue_nudge') return '/accessibility/new'
  if (kind === 'accessibility_address_flagged' || kind === 'accessibility_address_flag_withdrawn' || kind === 'accessibility_address_ruled') return '/accessibility/new'
  if (kind === 'training.retro_warning') return '/dashboard/training'
  if (kind === 'sa_payroll.open_duty_nudge') {
    const sid = (p.soundoff_id as string | null) ?? null
    if ((p.duty_kind as string | null) === 'orphan_end' && sid) {
      return `/dashboard/reports/securityassistant/soundoff/${sid}/edit`
    }
    return sid
      ? `/dashboard/reports/securityassistant/soundoff/new?end_for=${sid}`
      : '/dashboard/reports/securityassistant/soundoff/new'
  }
  if (kind === 'sa_payroll.unsubmitted_nudge') {
    // period_ids are oldest-first → land on the oldest owed period.
    const ids = Array.isArray(p.period_ids) ? (p.period_ids as unknown[]) : []
    const first = typeof ids[0] === 'string' && ids[0] ? ids[0] : null
    return first
      ? `/dashboard/reports/securityassistant/payroll?period=${encodeURIComponent(first)}`
      : '/dashboard/reports/securityassistant/payroll'
  }
  if (kind === 'sa_payroll.day_flagged') {
    // the SA's own payroll page for the flagged period (the grid shows the flag and its note)
    const periodId = typeof p.period_id === 'string' && p.period_id ? p.period_id : null
    return periodId
      ? `/dashboard/reports/securityassistant/payroll?period=${encodeURIComponent(periodId)}`
      : '/dashboard/reports/securityassistant/payroll'
  }
  if (kind === 'doc201.hard_copy_due_soon' || kind === 'doc201.hard_copy_due' || kind === 'doc201.hard_copy_overdue') {
    // The sweep stores the target in the payload (a guard: their own Documents page); only a local path is trusted.
    const href = typeof p.href === 'string' && /^\/[^/]/.test(p.href) ? p.href : null
    return href ?? '/dashboard/documents'
  }
  if (kind === 'doc201.licence_expiring' || kind === 'doc201.licence_expired') {
    // Same rule: the sweep stores the target (the guard's Documents page); only a local path is trusted.
    const href = typeof p.href === 'string' && /^\/[^/]/.test(p.href) ? p.href : null
    return href ?? '/dashboard/documents'
  }
  if (kind === 'resignation_last_day_sa' || kind === 'resignation_last_day_hr') {
    // the notice stores the guard's id; only a uuid is trusted. SA: the site-scoped guard page the supervisor guard allows; HR: the Documents tab.
    const id = typeof p.employee_id === 'string' && /^[0-9a-f-]{36}$/i.test(p.employee_id) ? p.employee_id : null
    if (!id) return null
    // the supervisor portal sends anyone who is neither a supervisor nor an admin to the dashboard: an SA-only recipient gets no link
    if (kind === 'resignation_last_day_sa' && !isSupervisor && !isAdmin) return null
    return kind === 'resignation_last_day_sa'
      ? `/dashboard/supervisors-portal/guards/${id}`
      : `/dashboard/admin/human-resources/employees/${id}?tab=documents`
  }
  if (kind === 'resignation_movement_filed') {
    // filed: the movement's detail page (only a uuid is trusted); no_site: the queue, where the Resignation is filed by hand
    if (p.state === 'no_site') return '/dashboard/admin/deployment/guard-movement'
    const id = typeof p.movement_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.movement_id) ? p.movement_id : null
    return id ? `/dashboard/admin/deployment/guard-movement/${id}` : null
  }
  if (kind === 'sa_payroll.correction_decided') {
    // the SA's own payroll page; the period (when the sender knew one) is selected
    const periodId = typeof p.period_id === 'string' && p.period_id ? p.period_id : null
    return periodId
      ? `/dashboard/reports/securityassistant/payroll?period=${encodeURIComponent(periodId)}`
      : '/dashboard/reports/securityassistant/payroll'
  }
  // store_shifts.dq_confirm_post is deliberately NOT linked: it asks the SA a question
  // ("is this post still active, and what are its hours?") and no SA-facing page answers
  // it. The only SA-reachable page that mentions the store is the store-shifts report
  // (requireSaOrAdmin), but there it is read-only analytics — the SA cannot reply or fix
  // anything — and the payload does not carry which client's report (McDo vs Planet
  // Sports) the store belongs to. The SA replies to the office directly instead.
  if (kind === 'store_shifts.dq_confirm_post') return null
  if (kind === 'discipline.stalled_case_nudge') {
    const iasId = (p.ias_record_id as string | null) ?? null
    if (isAdmin) return iasId ? `/dashboard/admin/discipline-cases?case=${iasId}` : '/dashboard/admin/discipline-cases'
    return null
  }
  if (kind === 'discipline.stalled_case_escalation') {
    const iasId = (p.ias_record_id as string | null) ?? null
    if (isAdmin) return iasId ? `/dashboard/admin/discipline-cases?case=${iasId}` : '/dashboard/admin/discipline-cases'
    return null
  }

  if (kind === 'dmc.signed_scan_by_sa') {
    // The DMC of that store and period is what the admin checks; ids are validated, never put in a URL raw.
    const code = typeof p.period_code === 'string' && PERIOD_CODE_RE.test(p.period_code) ? p.period_code : null
    return typeof p.detachment_id === 'string' && UUID_RE.test(p.detachment_id) && code
      ? `/dashboard/admin/manhour/dmc/${p.detachment_id}/${code}`
      : '/dashboard/admin/manhour/dmc'
  }
  if (kind === 'dmc.signed_overdue_admin_count') return '/dashboard/admin/manhour/dmc/unsigned'
  if (kind === 'dmc.signed_overdue_sa') {
    // The SA DMC page of the store's client, on the overdue period; the ids and dates are validated, never put in a URL raw. No page for the
    // client (or a malformed payload) falls back to the SA reports home.
    const ymd = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null)
    const det = typeof p.detachment_id === 'string' && UUID_RE.test(p.detachment_id) ? p.detachment_id : null
    const start = ymd(p.period_start)
    const end = ymd(p.period_end)
    return (det && start && end && typeof p.client_name === 'string'
      ? dmcHrefForPeriod({ clientName: p.client_name, detachmentId: det, periodStart: start, periodEnd: end })
      : null) ?? '/dashboard/reports/securityassistant'
  }
  if (kind === 'website.lead_assigned') {
    const tab = p.leadKind === 'application' ? 'applications' : 'inquiries'
    return `/dashboard/admin/website-leads?tab=${tab}&row=${p.leadId ?? ''}`
  }
  if (kind === 'critical_incident.assigned') {
    return p.ciId ? `/dashboard/reports/securityassistant/critical-incident/${p.ciId}` : '/dashboard/reports/securityassistant/critical-incident'
  }
  if (kind === 'critical_incident.nudge') {
    return p.ciId ? `/dashboard/reports/securityassistant/critical-incident/${p.ciId}` : '/dashboard/reports/securityassistant/critical-incident'
  }
  if (kind === 'critical_incident.owner_digest') return '/dashboard/reports/securityassistant/critical-incident/stats?view=board&owner=me'
  if (kind === 'doc201_renewal.self_decided' || kind === 'doc201_renewal.expiry_nudge' || kind === 'doc201_renewal.reopened') {
    return '/dashboard/documents'
  }

  if (relatedMovementId) {
    if (isAdmin) return `/dashboard/admin/deployment/guard-movement/${relatedMovementId}`
    if (isSupervisor) return '/dashboard/supervisors-portal/movements-requests'
    return null
  }
  if (!relatedRequestId) return null
  if (isAdmin) return `/dashboard/admin/deployment/guard-request/${relatedRequestId}`
  if (isSupervisor) return `/dashboard/supervisors-portal/movements-requests?req=${relatedRequestId}`
  return null
}
