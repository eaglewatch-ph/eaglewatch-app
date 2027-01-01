'use server'

import { photoAlreadyUsed } from '@/lib/storage/media-duplicates'
import { safeExtension } from '@/lib/storage/safe-extension'
import { redirect } from 'next/navigation'
import { throwSignedOut, isSignedOut } from '@/lib/auth/signed-out'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { aliasMatchOr } from '@/lib/auth-link'
import {
  requireSAScope,
  periodLockMessage,
  type PeriodLockState,
  REASON_CODES,
  type ReasonCode,
} from '@/lib/dtr-scope'
import { AUDIT_ACTIONS, logAuditEvent, resolveAuditContext } from '@/lib/audit-log'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'
import { withDeadlockRetry } from '@/lib/dar/db-error'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { ONE_DAY_OFF_MESSAGE, isOneDayOffViolation } from '@/lib/soundoff/day-off-rule'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc, isNoonPhtAnchor, formatPhtTimeIso, formatDatePHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  anyAnchoredOn, resolveAnchor, editCellsToLock, lockStateForOperation, loadGuardStartEndRows, anchorFromSnapshot, simulateRows,
  backfillEndStamp, endStampForStart, NEIGHBOURHOOD_DAYS, type StartEndRow,
} from '@/lib/soundoff/edit-lock'
import { classifyDivergence } from '@/lib/soundoff/prescribed'
import { parseEndReportForm } from '@/lib/soundoff/end-report-form'
import { readEndEditStatus } from '@/lib/soundoff/end-edit-gate'
import type { EndEditStatus } from '@/lib/soundoff/end-edit-window'
import { isSoundoffHoursInRange, SOUNDOFF_HOURS_ERROR, isCorrectionHoursInRange, CORRECTION_HOURS_ERROR } from '@/lib/soundoff/hours-range'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { decideSoundoffDetachment, type SoundoffType } from '@/lib/soundoff/resolve-detachment'
import { isMicroShiftEnd, minutesSinceStart } from '@/lib/soundoff/micro-shift'
import { isUuid } from '@/lib/uuid'
import {
  getOwnSiteDetachmentIds, isSoundoffPeriodClosedError, isSoundoffGuardChangeRefused, SOUNDOFF_GUARD_CHANGE_REFUSED_MESSAGE,
  isSoundoffFilingTimeRefused, isSoundoffSelfBackfillRefused, SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE,
} from '@/lib/soundoff/own-site-scope'
import { neighboursStillServed, detachmentNotServedOn, loadWriteIdentity } from '@/lib/soundoff/delete-passes'
import {
  trashGuardSoundoffLocked, editGuardSoundoffLocked, editJudgement, retryOnConflict, readLiveRow, WRITE_ROW_COLUMNS, LOCKED_WRITE_BUSY,
  LOCKED_WRITE_STALE_FORM, OWN_RECORD_LOCKED_MESSAGE, stillAsLoaded, type LiveRow, type LoadedValues,
} from '@/lib/soundoff/locked-write'
import { isAdminRole } from '@/lib/roles'
import { activeRoles } from '@/lib/auth'
import {
  soundoffWriteRight, directWriteRight, actionWriteDeps, SOUNDOFF_CHANGE_REFUSED, SOUNDOFF_DELETE_OTHER_SITE,
} from '@/lib/soundoff/staff-write-access'
import { employeeReadFailed } from '@/lib/auth/employee-link'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { checkOneStorePerDay, isOneStoreViolation, oneStoreDbMessage } from '@/lib/soundoff/one-store-per-day'
import { closedStoreRefusalForSa } from '@/lib/detachments/served-on'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { SOUNDOFF_EMPLOYEE_TYPES, pickSoundoffEmployee } from '@/lib/soundoff/employee-types'
import { mediaPath } from '@/lib/storage/media-ref'

const OWN_END_LOOKUP_ERROR = "Could not check whose hours these are — try again."

// #2695 (owner 2026-11-28, "Cap own Ends at 24"): the 0.5-24 filing range follows WHOSE hours an End carries, not who filed it. Staff correcting
// someone else's End keep 0-48 (the callers check that first); an End on one of the caller's OWN employee records (user_id or linked_user_ids,
// the same test as guard_soundoffs_derive_filed_on_behalf and guard_soundoffs_hours_bound) stays inside the filing range on every staff path.
// The read happens only for hours outside 0.5-24, and fails closed (an unreadable set is "try again", never "not yours").
async function ownEndHoursRefusal(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any, userId: string, guardId: string, hours: number,
): Promise<string | null> {
  if (isSoundoffHoursInRange(hours)) return null
  const own = await loadOwnEmployeeIds(admin, userId)
  if (!own.ok) return OWN_END_LOOKUP_ERROR
  return own.ids.has(guardId) ? SOUNDOFF_HOURS_ERROR : null
}

// Submission result allows the form to render a "duplicate" prompt with a
// link back to the existing record. The submitter then jumps straight to the
// edit page rather than creating a second row for the same shift.
//
// `open_session` is returned when the guard tries to file a new Start of Duty
// while a previous Start has no matching End. Day-off submissions bypass.
type SubmitResult = {
  // A "could not verify" result (failed employees read): the offline replay handler keeps the item queued on it (#2096).
  retryAfter?: number
  // Set when the sound-off was saved. The form then performs a *client-side*
  // hard navigation to the confirmation page. We deliberately do NOT
  // `redirect()` from the server here: a server redirect makes the client
  // follow it with an RSC (`?_rsc=`) fetch, which the service worker serves
  // NetworkOnly with NO offline fallback — so a network drop right after a
  // successful write surfaces as an uncaught `TypeError: network error`
  // (Sentry EWIAPP-H) even though the row was already saved. A client
  // `window.location.assign` is a *document* navigation, which the SW serves
  // with the `/offline` fallback — failures degrade gracefully instead of
  // throwing.
  ok?: true
  error?: string
  duplicate?: { id: string; type: string; shift: string | null; submitted_at: string }
  open_session?: {
    id: string
    submitted_at: string
    shift: string | null
    detachment_id: string | null
    detachment_name: string | null
  }
  // Set when an End of Duty is filed within MICRO_SHIFT_CONFIRM_MINUTES of its
  // matching open Start — almost always a mis-tap, not a genuine short shift
  // (PR B item 3, 2026-07-02 soundoff-dayoff-followups design). The form
  // shows a confirm panel; resubmitting with `confirm_micro_shift=1` bypasses
  // this check once.
  micro_shift?: { id: string; submitted_at: string; minutes: number }
  // #3554: the guard's own Start on a work date that already has their own End inside its 30-minute window (no report): the form shows the first duty
  // and asks before it is erased; resubmitting with `confirm_replace_day=<token>` (the End id, plus the id of the Start it closes: 'end-id[,start-id]') replaces it. `error` is always set too, so a queued
  // replay (which has nobody to ask) falls through to a permanent fixed-copy failure and never confirms for the guard.
  replace_day?: { token: string; start_at: string | null; end_at: string; hours: number | null }
}

// Duplicate detection. Two windows depending on type:
//
// - Start / End: same detachment + same shift + same type within the last
//   6 HOURS. The earlier "same calendar date" rule blocked legitimate
//   consecutive Night Shift starts that straddle midnight (e.g. an NS Start
//   filed at 1:47 AM Manila for the previous evening's shift, then a fresh
//   NS Start filed at 5:59 PM the same Manila date for the next evening's
//   shift — both fall on the same calendar date but are real, distinct
//   shifts). 6h is tight enough to still catch double-taps and within-shift
//   refiles, loose enough to allow the next-shift case.
//
// - Day-off: same calendar date in Asia/Manila. There can only be one
//   day-off per day; this isn't shift-bound.
async function findDuplicateGuardSoundoff(
  supabase: any,
  guardId: string,
  detachmentId: string | null,
  type: string,
  shift: string | null,
): Promise<{ id: string; type: string; shift: string | null; submitted_at: string } | null> {
  let q = supabase
    .from('guard_soundoffs')
    .select('id, type, shift, submitted_at')
    .eq('guard_id', guardId)
    .eq('type', type)
    .is('deleted_at', null)
  if (type === 'day_off') {
    const { gteUtc, lteUtc } = phtDayBoundsUtc(getRequestTodayPHT())
    q = q.gte('submitted_at', gteUtc).lte('submitted_at', lteUtc)
  } else {
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
    q = q.gte('submitted_at', sixHoursAgo)
    if (detachmentId) q = q.eq('detachment_id', detachmentId)
    if (shift) q = q.eq('shift', shift)
  }
  const { data } = await q.order('submitted_at', { ascending: false }).limit(1).maybeSingle()
  if (data && type === 'start') {
    // A Start is only a duplicate FILING while its duty is still open: a live End of the guard after it means a closed duty, and a new Start at the same post is the second duty of a work date,
    // which the database judges (guard_soundoffs_replace_day: confirm or refuse), never a double tap. A failed read keeps the old reading (duplicate).
    const { data: closedBy, error: closedErr } = await supabase
      .from('guard_soundoffs')
      .select('id')
      .eq('guard_id', guardId)
      .eq('type', 'end')
      .is('deleted_at', null)
      .gt('submitted_at', data.submitted_at)
      .limit(1)
      .maybeSingle()
    if (!closedErr && closedBy) return null
  }
  return data ?? null
}

// Shown when a guard tries to file / re-save a sound-off against a detachment
// whose status is 'terminated'. The picker already hides terminated
// detachments, but the guard's own assignment can still BE a terminated one
// (it is pre-selected on the form and used as the server-side fallback), so an
// offline / stale client could still submit it. This is the authoritative
// block — a terminated detachment must not receive new duty records (they
// vanish from the DMC grid as "unmatched"). The admin anomaly + SA-home card
// surface these guards for reassignment.
//
// The hard block (detachmentIsTerminated) is the GUARD SELF-FILE rule, "today". An SA / admin correction is about a past
// work date, and a store that auto-closed is still served up to its last day, so the correction writers use
// detachmentNotServedOn(id, workDate) instead: they refuse only a date the store was NOT served.
const TERMINATED_DETACHMENT_ERROR =
  'This detachment has been terminated and can no longer receive sound-offs. Ask your admin to reassign you to your current detachment.'

// Fails CLOSED like its twin detachmentNotServedOn (issue #1950): a failed read is 'unreadable', never "not terminated".
async function detachmentIsTerminated(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string | null,
): Promise<'terminated' | 'active' | 'unreadable'> {
  if (!detachmentId) return 'active'
  const { data, error } = await supabase
    .from('detachments')
    .select('status')
    .eq('id', detachmentId)
    .maybeSingle()
  if (error) return 'unreadable'
  return data?.status === 'terminated' ? 'terminated' : 'active'
}

const REPORT_LINKED_MESSAGE = "This sound-off has a linked extension or undertime claim, so its post can't be changed. Tell your admin if the post is wrong."
// An admin is the one the guard / SA are told to ask, so for them the sentence stops before "Tell your admin".
const REPORT_LINKED_ADMIN_MESSAGE = "This sound-off has a linked extension or undertime claim, so its post can't be changed."
// The sound-off is saved but its extension / undertime claim was not (the claim insert failed after the End was written): the guard must not think the claim went through.
const REPORT_NOT_SAVED_MESSAGE = "Your sound-off was saved, but the extension or undertime claim was not. Tell your supervisor so the claim can be filed."
// A lock wait, statement timeout or deadlock (57014 / 55P03 / 40P01) while saving: nothing was written, and replaying the same client_submission_id is idempotent.
// #3310: an End whose hours need an extension / undertime report arrived with no reason (a stale or offline form that never asked). Fixed, non-retryable: nothing was written.
const REPORT_REASON_MISSING_MESSAGE = "Your hours need a duty extension or undertime report, but this End of Duty form did not ask for one (it may be out of date). Your End of Duty was not saved. Please reopen the End of Duty form and file it again."
// R1-F1: the form DID ask (a reason field was posted) but it holds only spaces: a plain ask to write it, not "reopen the form" (reopening would show the same form).
const REPORT_REASON_BLANK_MESSAGE = "Please write the reason for your duty extension or undertime."
// R1-B1: the database could not file the extension / undertime report that goes with the End, so it refused the whole End: fixed copy, never the raw error; not retryable by itself.
const REPORT_NOT_FILED_MESSAGE = "Your End of Duty was not saved because its duty extension or undertime report could not be filed. Please try again, and tell your supervisor if it keeps failing."
// R2-B3: a reason over the cap is refused before anything is written, so no guard is told "saved" about an explanation that lost its end. Fixed, non-retryable.
const REPORT_REASON_TOO_LONG_MESSAGE = "Your reason is too long. Please keep it under 1000 characters."
const reportRefusalMessage = (r: 'missing' | 'blank' | 'too_long') =>
  r === 'missing' ? REPORT_REASON_MISSING_MESSAGE : r === 'blank' ? REPORT_REASON_BLANK_MESSAGE : REPORT_REASON_TOO_LONG_MESSAGE
// #3342: the own End window and the staff rules (edit_guard_soundoff_locked / trash_guard_soundoff_locked answer these; fixed copy, never the raw error)
const END_LOCKED_MESSAGE = "This End of Duty can no longer be changed here. Ask your SA to correct it."
const DAY_ALREADY_ENDED_MESSAGE = "You already ended duty today. Ask your SA to file this Start for you."
const END_REPLACE_DAY_CONFIRM_MESSAGE = "You already ended duty today. Confirm to replace your first duty."
const END_REPORT_LINKED_MESSAGE = "This End of Duty already has a report. Ask your SA to correct it."
const END_STORE_REQUIRED_MESSAGE = "Choose a store for this End of Duty."
const REASON_REQUIRED_MESSAGE = "Choose a reason for this correction."
const END_REPORT_PENDING_MESSAGE = "Review the guard's pending report first, then correct the hours."
const START_HAS_END_MESSAGE = "This Start of Duty has an End of Duty after it, so it can't be deleted here. Ask your SA."
const END_REPORT_NEEDED_MESSAGE = "These hours need a duty extension or undertime report. Reload the page and try again."
const END_REPORT_NEEDED_ON_EDIT_PAGE_MESSAGE = "These hours need a duty extension or undertime report. Change them from Edit on this End of Duty in Sound-off History, where the report questions are asked."
/** The fixed copy of an End edit status the database (or the app-side belt, lib/soundoff/end-edit-gate) refused with; null for ok. */
const endEditStatusMessage = (st: EndEditStatus | 'unreadable'): string | null => {
  switch (st) {
    case 'ok': return null
    case 'unreadable': return LOCKED_WRITE_BUSY
    case 'own_record_locked': return OWN_RECORD_LOCKED_MESSAGE
    case 'end_locked': return END_LOCKED_MESSAGE
    case 'end_report_linked': return END_REPORT_LINKED_MESSAGE
    case 'end_store_required': return END_STORE_REQUIRED_MESSAGE
    case 'reason_required': return REASON_REQUIRED_MESSAGE
    case 'end_report_pending': return END_REPORT_PENDING_MESSAGE
  }
}
const SOUNDOFF_BUSY_RETRY = "The system was busy and your sound-off was not saved. Please try again."
const BUSY_SQLSTATES = new Set(['57014', '55P03', '40P01'])
/** SQLSTATE EWS02 / message open_start_exists: guard_soundoffs_open_start_check refused a guard's own Start while an earlier Start of theirs has no End. */
const isOpenStartViolation = (e: unknown) => (e as { code?: string } | null)?.code === 'EWS02'
/**
 * SQLSTATE EWS03 (#3241): guard_soundoffs_open_start_check refused a guard's own End. message no_open_start = the guard has no live open Start (its Start was trashed after the app read it, or never
 * existed); message open_start_changed = the open Start is not the one the End was judged against (the x-ew-expected-start header); message end_not_after_start = the End is stamped at or before the open
 * Start (a queued Start + End pair replayed seconds apart: the retry takes a fresh stamp); message later_start_by_staff = a Start filed for the guard by staff sits after the guard's own open Start and
 * before this End, so the DTR would pair the End with that one.
 */
const isNoOpenStartViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS03' && (e as { message?: string }).message === 'no_open_start'
const isOpenStartChangedViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS03' && (e as { message?: string }).message === 'open_start_changed'
/** SQLSTATE EWR03 (20270126110100, guard_soundoffs_end_report): message end_report_missing = a due End carried no usable reason; end_report_failed = the report row the database writes with the End could not be written. Nothing was saved either way. */
const isEndReportMissingViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWR03' && (e as { message?: string }).message === 'end_report_missing'
const isEndReportFailedViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWR03' && (e as { message?: string }).message === 'end_report_failed'
const isEndNotAfterStartViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS03' && (e as { message?: string }).message === 'end_not_after_start'
const isLaterStartByStaffViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS03' && (e as { message?: string }).message === 'later_start_by_staff'
// the confirmation token the database issues and checks: 'end-id[,start-id]@version' (version = md5 hex of the End's hours and last edit time: a correction after the dialog opened makes it stale)
const REPLACE_DAY_TOKEN = /^([0-9a-f-]{36})(?:,([0-9a-f-]{36}))?@[0-9a-f]{32}$/
const parseReplaceDayToken = (raw: string): { endId: string; startId: string | null; token: string } | null => {
  const token = raw.trim().toLowerCase()
  const m = REPLACE_DAY_TOKEN.exec(token)
  if (!m || !isUuid(m[1]) || (m[2] !== undefined && !isUuid(m[2]))) return null
  return { endId: m[1], startId: m[2] ?? null, token }
}
/**
 * SQLSTATE EWS04 (#3554, guard_soundoffs_replace_day): the guard's own Start on a work date that already has an End. message end_replace_day_confirm = the first stint is the guard's own End,
 * inside its 30-minute window with no report (details = the confirmation token, see parseReplaceDayToken): the Start goes through only with the x-ew-replace-day header carrying it; message day_already_ended = anything else (window passed, a report, staff-filed).
 */
const isEndReplaceDayViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS04' && (e as { message?: string }).message === 'end_replace_day_confirm'
const isDayAlreadyEndedViolation = (e: unknown) => (e as { code?: string; message?: string } | null)?.code === 'EWS04' && (e as { message?: string }).message === 'day_already_ended'
/** The answer for an End with no open Start to close (the first checks, the re-check before a repeat and the database's own refusal all give this one sentence). */
const NO_OPEN_START_MESSAGE = 'No open Start of Duty to close. File a Start of Duty first.'
/**
 * The open Start changed between the first checks and the insert (another Start took its place). NOT retryable: a queued End replayed onto the replacement Start would carry the first Start's hours and
 * photo, so the guard re-files (the offline handler treats a result without retryAfter as permanent).
 */
const OPEN_START_CHANGED_MESSAGE = 'Your open Start of Duty changed while this End of Duty was being sent, so it was not saved. Please check your shift and file your End of Duty again.'
/** A Start filed for the guard by staff sits after the guard's own open Start: the End would close that one, so nothing is saved until staff fix the shift. Not retryable. */
const LATER_START_BY_STAFF_MESSAGE = 'A later Start of Duty was filed for you by staff, so this End of Duty was not saved. Ask your SA or supervisor to fix your shift before you file your End of Duty.'
/** The staff backfill writer's answer to the same refusal (its own row over an open Start of the caller's own): fixed copy, never the raw trigger text. */
const OPEN_START_STAFF_MESSAGE = 'You already have an open Start of Duty of your own. File its End first.'
const STORE_CHECK_UNAVAILABLE = "Couldn't check the store right now. Please try again."

// The store a sound-off carries is set by the database from the POST it is filed at (guard_soundoffs_store_from_post_trg), never sent from here:
// the app used to look it up first, and a store relinked in between left a row whose store disagreed with its post. A no-post Day-Off takes the guard's HOME store
// (employees.store_id) instead (#2669), so the site SA / supervisor store read arm can match it.
// T-1951 neighbour refusal: shown when the write itself is fine but would push ANOTHER sound-off onto a day the store was closed.
const NEIGHBOUR_NOT_SERVED_ERROR = 'This change would move another sound-off of this guard onto a day its store was closed. Fix or move that entry first.'

// The one-store-per-day read (lib/soundoff/one-store-per-day) must see every row of
// the guard, SA-filed ones included, which a guard's session cannot (guard_soundoffs
// SELECT RLS). Service role when configured, pinned there to the one guard id the
// caller resolved server-side; the session client otherwise.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function oneStoreReadClient(session: any): any {
  return hasAdminClient() ? createAdminClient() : session
}

const SERVED_CHECK_UNAVAILABLE = "Couldn't check whether this detachment was in service on that date — try again."

// authz-ok: self-scoped — the guard row is resolved via aliasMatchOr(user.id),
// never from a client-supplied id.
export async function submitGuardSoundoff(
  _prevState: SubmitResult,
  formData: FormData,
): Promise<SubmitResult> {
  // Wrap everything except the final redirect in a try/catch so unexpected
  // exceptions (network blips, DB constraint violations, oversized photo
  // payloads) surface as readable errors in the form instead of bubbling
  // up as React's generic "An unexpected response was received from the
  // server" message.
  try {
    return await submitGuardSoundoffImpl(formData)
  } catch (e) {
    // Re-throw Next.js redirect signals so the redirect actually happens.
    if (e && typeof e === 'object' && 'digest' in e && typeof (e as { digest?: string }).digest === 'string'
      && (e as { digest: string }).digest.startsWith('NEXT_REDIRECT')) {
      throw e
    }
    // Signed out is not a submission failure: let it reach the client, which keeps the form and the queue (#2034).
    if (isSignedOut(e)) throw e
    const msg = e instanceof Error ? e.message : 'Could not submit. Please try again.'
    return { error: `Submission failed: ${msg}` }
  }
}

const PHOTO_REUSE_WINDOW_DAYS = 8
const PHOTO_REUSED_MESSAGE = 'This photo was already used for an earlier sound-off — take a new photo.'

type OpenStart = { id: string; submitted_at: string; shift: string | null; detachment_id: string | null }

/** Returned by readOpenStart when either lookup failed: the answer is unknown, which is neither "no open Start" nor "open". */
const OPEN_START_UNREADABLE = Symbol('open-start-unreadable')

/**
 * The guard's open Start, whichever of the guard's logins filed it, or null: one my_open_start() call (#3240). The rule lives in the database (guard_soundoffs__own_open_start): the latest live Start
 * the guard filed themselves (a Start staff filed on their behalf does not count), open while no live End dated after it and not in the future exists. It is read there, not under RLS, because a plain
 * guard's session sees only the rows its own login filed, so a linked login was blind to the other login's open Start. Shared by the first checks and the re-check before a retried insert.
 * Fails CLOSED: a failed lookup is OPEN_START_UNREADABLE (the caller answers with the retryable busy result), never null ("no open Start":
 * an End would tell the guard to file a Start while one is open).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readOpenStart(supabase: any, guardId: string): Promise<OpenStart | null | typeof OPEN_START_UNREADABLE> {
  const { data, error } = await supabase.rpc('my_open_start', { p_guard: guardId })
  if (error) return OPEN_START_UNREADABLE
  return ((data as OpenStart[] | null) ?? [])[0] ?? null
}

/** The answer for a Start filed while an earlier Start is still open: the open session, with its detachment's name. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function openSessionResult(supabase: any, openStart: OpenStart): Promise<SubmitResult> {
  let detName: string | null = null
  if (openStart.detachment_id) {
    const { data: d } = await supabase.from('detachments').select('name').eq('id', openStart.detachment_id).maybeSingle()
    detName = d?.name ?? null
  }
  return {
    open_session: {
      id: openStart.id,
      submitted_at: openStart.submitted_at,
      shift: openStart.shift,
      detachment_id: openStart.detachment_id,
      detachment_name: detName,
    },
  }
}

/**
 * #3554: the first stint a confirmed second Start would erase, for the confirm dialog: the guard's own End and the live Start the database says it closes (the token 'end-id[,start-id]' of the EWS04
 * detail, each read by id and pinned to the guard). Read with the service role. Fails closed: a token that is not uuids, a failed read or an End / Start that is no longer there answers fixed copy and no
 * dialog (nothing is ever confirmed blind). The token goes back to the database as the confirmation, so it names exactly what the dialog shows.
 */
async function replaceDayResult(guardId: string, tokenRaw: string | undefined | null): Promise<SubmitResult> {
  const parsed = parseReplaceDayToken(tokenRaw ?? '')
  if (!parsed || !hasAdminClient()) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
  const { endId, startId } = parsed
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: end, error: endErr } = await (admin as any)
    .from('guard_soundoffs')
    .select('id, submitted_at, hours_rendered')
    .eq('id', endId)
    .eq('guard_id', guardId)
    .eq('type', 'end')
    .is('deleted_at', null)
    .maybeSingle()
  if (endErr || !end) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
  let startAt: string | null = null
  if (startId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: start, error: startErr } = await (admin as any)
      .from('guard_soundoffs')
      .select('submitted_at')
      .eq('id', startId)
      .eq('guard_id', guardId)
      .eq('type', 'start')
      .is('deleted_at', null)
      .maybeSingle()
    if (startErr || !start) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    startAt = start.submitted_at as string
  }
  const hours = end.hours_rendered === null || end.hours_rendered === undefined ? null : Number(end.hours_rendered)
  return {
    error: END_REPLACE_DAY_CONFIRM_MESSAGE,
    replace_day: {
      token: parsed.token,
      start_at: startAt,
      end_at: end.submitted_at as string,
      hours: hours !== null && Number.isFinite(hours) ? hours : null,
    },
  }
}

/**
 * #205: the duty that blocks a guard's own Start (day_already_ended carries no ids): the guard's newest live End filed today (Manila) and the live Start it closes (the latest live own Start before it with no
 * other live own End in between, the rule of soundoff_work_date), used only when that Start is also on today's Manila date. Read with the service role, every read pinned to the guard. Anything missing, ambiguous
 * or unreadable answers the fixed copy: this only adds detail to a refusal, it never throws and never retries.
 */
async function dayAlreadyEndedResult(guardId: string, today: string): Promise<SubmitResult> {
  const fixed: SubmitResult = { error: DAY_ALREADY_ENDED_MESSAGE }
  if (!hasAdminClient()) return fixed
  const admin = createAdminClient()
  const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: ends, error: endsErr } = await (admin as any)
    .from('guard_soundoffs')
    .select('id, submitted_at, filed_on_behalf')
    .eq('guard_id', guardId)
    .eq('type', 'end')
    .is('deleted_at', null)
    .gte('submitted_at', gteUtc)
    .lte('submitted_at', lteUtc)
    .order('submitted_at', { ascending: false })
    .limit(3)
  const end = !endsErr && Array.isArray(ends) ? (ends[0] as { id: string; submitted_at: string; filed_on_behalf: boolean | null } | undefined) : undefined
  // a staff-filed row (filed_on_behalf; older ones only by their noon PHT stamp) carries a time nobody recorded: never shown as a duty time
  if (!end || end.filed_on_behalf || isNoonPhtAnchor(end.submitted_at)) return fixed
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: start, error: startErr } = await (admin as any)
    .from('guard_soundoffs')
    .select('id, submitted_at, filed_on_behalf')
    .eq('guard_id', guardId)
    .eq('type', 'start')
    .is('deleted_at', null)
    .lt('submitted_at', end.submitted_at)
    .order('submitted_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (startErr || !start || start.filed_on_behalf || isNoonPhtAnchor(start.submitted_at as string) || phtDateOf(start.submitted_at as string) !== today) return fixed
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: between, error: betweenErr } = await (admin as any)
    .from('guard_soundoffs')
    .select('id')
    .eq('guard_id', guardId)
    .eq('type', 'end')
    .is('deleted_at', null)
    .gt('submitted_at', start.submitted_at)
    .lt('submitted_at', end.submitted_at)
    .limit(1)
  if (betweenErr || !Array.isArray(between) || between.length > 0) return fixed
  return { error: `You already had a duty today, ${formatPhtTimeIso(start.submitted_at as string)} to ${formatPhtTimeIso(end.submitted_at)}. Ask your SA to file this Start for you.` }
}

async function submitGuardSoundoffImpl(formData: FormData): Promise<SubmitResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) throwSignedOut() // never redirect: Next would navigate away and unmount the form (#2034)

  // Idempotency guard (PWA PR3c): a queued/replayed submit carries a
  // client-minted UUID. If the row already exists we return { ok: true } so
  // the form/runner treats it as success — the client-side assign or queue
  // drain completes normally. Checked BEFORE rate-limit and dedup so a replay
  // is always a no-op, even if the guard has since hit the rate limit.
  const clientSubmissionId = (formData.get('client_submission_id') as string) || null
  if (clientSubmissionId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: existing } = await (supabase as any)
      .from('guard_soundoffs')
      .select('id')
      .eq('client_submission_id', clientSubmissionId)
      .maybeSingle()
    if (existing) return { ok: true }
  }

  // Rate limit: 75/hr per guard. Gate before photo upload (downstream) so
  // rejected submits don't waste storage.
  const limit = await gate('soundoff_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return rateLimitError(limit, 'soundoff_submit')

  // Find this user's duty record. SAs (small detachments) and supervisors (Detachment Commanders who stand
  // post) can also file guard sound-offs, so accept any SOUNDOFF_EMPLOYEE_TYPES. All matching rows are read and
  // pickSoundoffEmployee chooses like offline identity: the login's own (user_id) row, else a lone alias row; an alias on 2+ rows is ambiguous.
  const { data: guardRows, error: guardErr, status: guardStatus } = await supabase
    .from('employees')
    .select('id, detachment_id, user_id, employee_type')
    .or(aliasMatchOr(user.id))
    .in('employee_type', [...SOUNDOFF_EMPLOYEE_TYPES])
    .order('employee_type', { ascending: true })

  // A failed read is "could not verify" (retryAfter: the replay handler keeps it queued), never "no record" (#2096).
  if (employeeReadFailed({ error: guardErr, status: guardStatus })) return { ...ROLE_CHECK_RETRY }
  const guard = pickSoundoffEmployee(guardRows, user.id)
  if (!guard && guardRows?.length) {
    return { error: 'More than one employee record linked to your account. Ask an admin to fix the duplicate links.' }
  }
  if (!guard) {
    return { error: 'No employee record linked to your account. Ask an admin to link your account.' }
  }

  const type  = formData.get('type') as string
  const lat   = formData.get('latitude') as string
  const lng   = formData.get('longitude') as string
  const file  = formData.get('photo') as File | null

  // Guard picks the detachment on the form for ALL types now (Day-Off included),
  // so a guard whose home detachment is terminated/wrong can pick the active
  // detachment they actually cover. Fall back to the employee's home detachment
  // when nothing is picked.
  const formDetachmentId = (formData.get('detachment_id') as string | null)?.trim() || null
  const candidateDetachmentId = formDetachmentId ?? guard.detachment_id

  // The terminated check is the only async input to the pure guardrail; skip
  // the round-trip when there's no candidate at all.
  const terminatedState = candidateDetachmentId
    ? await detachmentIsTerminated(supabase, candidateDetachmentId)
    : 'active'
  if (terminatedState === 'unreadable') return { error: STORE_CHECK_UNAVAILABLE, retryAfter: 30 }
  const candidateIsTerminated = terminatedState === 'terminated'
  // An End at a closed store is judged against the guard's own open Start, so that read comes first for this case only (reused below, never repeated).
  let earlyRead: Awaited<ReturnType<typeof readOpenStart>> | undefined
  if (type === 'end' && candidateIsTerminated) {
    earlyRead = await readOpenStart(supabase, guard.id)
    if (earlyRead === OPEN_START_UNREADABLE) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
  }
  const decision = decideSoundoffDetachment({
    type: type as SoundoffType,
    candidateDetachmentId,
    candidateIsTerminated,
    startDetachmentId: earlyRead && typeof earlyRead === 'object' ? earlyRead.detachment_id : null,
  })
  if (decision.kind === 'missing') {
    return { error: 'Please pick a detachment before submitting.' }
  }
  if (decision.kind === 'block') {
    return { error: TERMINATED_DETACHMENT_ERROR }
  }
  const detachmentId = decision.detachmentId

  const shift = type !== 'day_off' ? ((formData.get('shift') as string) || null) : null

  // Open-session enforcement: a guard cannot start a new duty while an
  // earlier Start has no matching End. Day-off bypasses. End submission also
  // requires an open Start (otherwise nothing to close).
  //
  // Declared out here because the extension / undertime insert below needs it:
  // an End's work_date anchors to the Start it closes, exactly as the SQL
  // soundoff_work_date() does for the DTR cell (defect D4).
  let openStart: OpenStart | null = null
  // The Start the guard's End form was rendered against (a hidden field of the form, kept in the offline queue payload, so a replay carries the ORIGINAL id): an End is never saved onto another Start.
  // Absent (an older cached form) = judged against the open Start read here, as before.
  const expectedStartId = type === 'end' ? ((formData.get('expected_start_id') as string | null) ?? '').trim().toLowerCase() || null : null
  const replaceDayRaw = type === 'start' ? ((formData.get('confirm_replace_day') as string | null) ?? '').trim().toLowerCase() : ''
  // 'end-id[,start-id]@version' as the database issued it; anything else is "not confirmed"
  const replaceDayToken = parseReplaceDayToken(replaceDayRaw)?.token ?? null
  if (type === 'start' || type === 'end') {
    const firstRead = earlyRead !== undefined ? earlyRead : await readOpenStart(supabase, guard.id)
    if (firstRead === OPEN_START_UNREADABLE) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    openStart = firstRead
    if (type === 'start' && openStart) return await openSessionResult(supabase, openStart)
    if (type === 'end' && !openStart) {
      return { error: NO_OPEN_START_MESSAGE }
    }
    // The open Start is not the one the form was rendered against (staff trashed it, another took its place): re-file, never retried onto the replacement.
    if (type === 'end' && openStart && expectedStartId && openStart.id.toLowerCase() !== expectedStartId) return { error: OPEN_START_CHANGED_MESSAGE }
    // Micro-shift confirm: an End filed minutes after its own Start is almost
    // always a mis-tap (see lib/soundoff/micro-shift.ts). Ask once — the form
    // resubmits with confirm_micro_shift=1 to bypass.
    // One clock read for both the gate and the reported minutes, so the
    // displayed "N minutes" can never disagree with the threshold it was gated on.
    const nowMs = Date.now()
    if (
      type === 'end' && openStart &&
      formData.get('confirm_micro_shift') !== '1' &&
      // An SA-backfilled Start is anchored to noon PHT, not a real filing time,
      // so elapsed-since-Start is meaningless — skip the check (else a real End
      // filed within 15 min of noon would spuriously prompt "confirm short shift").
      !isNoonPhtAnchor(openStart.submitted_at) &&
      isMicroShiftEnd(openStart.submitted_at, nowMs)
    ) {
      return {
        micro_shift: {
          id: openStart.id,
          submitted_at: openStart.submitted_at,
          minutes: minutesSinceStart(openStart.submitted_at, nowMs),
        },
      }
    }
  }

  // Day-off cannot coexist with a worked shift on the same PHT day. Mirror the
  // DB trigger's real no-op condition (soundoff_work_date): a Day-Off is dropped
  // when ANY worked sound-off — a Start OR an End, including an SA-backfilled
  // orphan End — anchors to today. Checking only Starts here let an orphan-End
  // day slip past the block and silently no-op at the DB (fake success).
  //
  // Fetch a 7-day window: an End filed today can close a Start from several days
  // ago (a guard who forgot to end for a while), and that End anchors to the
  // Start's OLD date — not today — so today's Day-Off is legitimate. Too narrow
  // a window would mis-read such an End as an orphan (anchored to today) and
  // wrongly refuse the Day-Off. 7 days covers realistic forgot-to-end horizons;
  // the DB trigger (unbounded) remains the backstop for the rare longer case.
  const dayOffWorkedState = async (todayStr: string): Promise<'worked' | 'clear' | 'unreadable'> => {
    const { gteUtc } = phtDayBoundsUtc(addDaysPHT(todayStr, -7))
    const { lteUtc } = phtDayBoundsUtc(todayStr)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: workedRows, error: workedErr } = await (supabase as any)
      .from('guard_soundoffs')
      .select('type, submitted_at')
      .eq('guard_id', guard.id)
      .in('type', ['start', 'end'])
      .is('deleted_at', null)
      .gte('submitted_at', gteUtc)
      .lte('submitted_at', lteUtc)
      .order('submitted_at', { ascending: true })
    if (workedErr) return 'unreadable'
    const worked = (workedRows ?? []) as { type: string; submitted_at: string }[]
    return anyAnchoredOn(worked, todayStr) ? 'worked' : 'clear'
  }
  const DAY_OFF_WORKED_MESSAGE =
    'You already filed a Start or End of Duty for today, so a Day-Off cannot be filed for the same day. If today is really your day off, delete your Start/End of Duty first.'
  if (type === 'day_off') {
    const todayStr = getRequestTodayPHT()
    // the first check keeps its old reading of a failed lookup (judged by the insert's own refusals); only the repeat is strict
    if ((await dayOffWorkedState(todayStr)) === 'worked') {
      // PR B item 2: make the refusal frequency measurable.
      void logAuditEvent({
        action: AUDIT_ACTIONS.soundoff.day_off_blocked,
        resourceType: 'guard_soundoffs',
        metadata: { guard_id: guard.id, detachment_id: detachmentId, work_date: todayStr, reason: 'worked_soundoff_same_day' },
      })
      return { error: DAY_OFF_WORKED_MESSAGE }
    }
  }

  // Duplicate detection: same guard + detachment + type + shift, within the
  // last 6h (or same calendar date for day_off). DS+NS in one day is fine —
  // they're different `shift` values.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dupe = await findDuplicateGuardSoundoff(
    supabase as any, guard.id, detachmentId, type, shift,
  )
  if (dupe) return { duplicate: dupe }

  // One store per day (owner ruling 2026-10-19): refuse before the photo upload so a
  // refused submit wastes no storage.
  const oneStore = await checkOneStorePerDay(oneStoreReadClient(supabase), {
    guardId: guard.id, type, detachmentId, submittedAt: new Date().toISOString(), subject: 'self',
  })
  if (oneStore) return oneStore

  // Manila-date string for downstream inserts (extensions / undertime). The
  // duplicate check no longer needs this, but extension/undertime reports
  // are still keyed on the calendar work_date.
  const today = getRequestTodayPHT()

  // hours_rendered only applies to end-of-duty, and an End always carries it: a missing or empty value is NaN here, so it is refused
  // below like "abc" (Number, not parseFloat: "12oops" must not read as 12).
  const hoursRenderedRaw = ((formData.get('hours_rendered') as string | null) ?? '').trim()
  const hoursRendered = type === 'end' ? (hoursRenderedRaw === '' ? NaN : Number(hoursRenderedRaw)) : null
  // The form caps this at 0.5-24; refuse anything else here (a hand-posted 99999 overflowed numeric(5,2), "abc" filed an End with no hours).
  if (hoursRendered !== null && !isSoundoffHoursInRange(hoursRendered)) return { error: SOUNDOFF_HOURS_ERROR }

  // Duty extension / undertime report: judged BEFORE the End is written, so an End whose hours need a report is never saved without one (#3310).
  // Both numbers are recomputed on the SERVER from the detachment the guard actually picked — the posted prescribed_hours is compared, never
  // trusted (defect D3, and a tamper hole: the field is client-supplied). work_date anchors to the open Start the same way soundoff_work_date
  // does, so this row and its DTR cell agree (D4).
  const prescribedRaw = formData.get('prescribed_hours') as string | null
  let anchoredWorkDate: string | null = null
  let prescribed: number | null = null
  let kind: ReturnType<typeof classifyDivergence> = 'none'
  let reportReason: string | null = null
  let reportRelief: string | null = null
  if (type === 'end' && hoursRendered !== null && !isNaN(hoursRendered)) {
    anchoredWorkDate = openStart ? phtDateOf(openStart.submitted_at) : today

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prescribedRpc, error: prescribedErr } = await (supabase as any).rpc('prescribed_hours_for_shift', {
      p_detachment_id: detachmentId,
      p_work_date:     anchoredWorkDate,
      p_shift:         shift,
    })
    // Fail closed: without the prescribed hours nobody can tell whether a report is due, and an End filed blind is the #3310 hole.
    if (prescribedErr) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    prescribed = prescribedRpc === null || prescribedRpc === undefined
      ? null
      : Number(prescribedRpc)

    kind = classifyDivergence(hoursRendered, prescribed)
    // A stale form can prompt for the wrong one (the guard changed store after typing): file what the SERVER's arithmetic says and carry across
    // whichever reason the guard actually gave, rather than dropping their explanation.
    const parsed = parseEndReportForm(formData, kind)
    if (!parsed.ok) return { error: reportRefusalMessage(parsed.refusal) }
    reportReason = parsed.reason
    reportRelief = parsed.relief
  }

  // Photo: prefer the browser-direct upload result (one network hop, much
  // faster on mobile); fall back to the legacy server-side upload path so
  // any caller still shipping the file via FormData keeps working. Required
  // for start/end, skipped for day_off.
  let photoUrl: string | null = (formData.get('photo_url') as string)?.trim() || null
  if (!photoUrl) {
    if (file && file.size > 0) {
      const ext  = safeExtension(file, 'jpg')
      const path = `guard-soundoffs/${user.id}/${Date.now()}.${ext}`
      const { error: uploadError } = await supabase.storage
        .from('photos')
        .upload(path, file, { contentType: file.type })
      if (uploadError) return { error: `Photo upload failed: ${uploadError.message}` }
      photoUrl = mediaPath({ bucket: 'photos', key: path })
    } else if (type !== 'day_off') {
      return { error: 'Please take a photo before submitting.' }
    }
  }

  // A photo is proof of THIS sound-off. The same photo on an earlier live sound-off of this
  // guard (30 End -> next-Start reuses in 90 days: the form page came back after a Back
  // gesture with the photo still attached) is refused. Runs after the replay check at the top,
  // so a retried identical submission is still a success no-op.
  if ((type === 'start' || type === 'end') && photoUrl) {
    const since = new Date(Date.now() - PHOTO_REUSE_WINDOW_DAYS * 86_400_000).toISOString()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reused = await photoAlreadyUsed(photoUrl, (pattern, from, to) => (supabase as any)
      .from('guard_soundoffs')
      .select('id, photo_url')
      .eq('guard_id', guard.id)
      .like('photo_url', pattern)
      .is('deleted_at', null)
      .gt('submitted_at', since)
      .order('id', { ascending: true })
      .range(from, to))
    if (reused) return { error: PHOTO_REUSED_MESSAGE }
  }

  const photoSourceRaw = formData.get('photo_source') as string | null
  const photoSource = photoUrl
    ? (photoSourceRaw === 'picker' ? 'picker' : 'camera')
    : null

  // Insert soundoff
  // One request: a deadlock (40P01) rolls it back whole, and client_submission_id makes a repeat idempotent. The online form calls this
  // action directly (only a queued submit is replayed with the busy answer below), so the retry has to happen here.
  // The checks above judged the request as it was READ, and the insert takes its time from the database clock (submitted_at default now()), so a repeat
  // first re-establishes what the first try relied on: still the same Manila date, no Start opened meanwhile, no duplicate filed meanwhile.
  // Any of those ends the repeat with the answer the first checks would have given (the busy copy for a date that rolled over).
  let tries = 0
  let retryRefusal: SubmitResult | null = null
  const recheckBeforeRepeat = async (): Promise<SubmitResult | null> => {
    if (clientSubmissionId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: landed } = await (supabase as any).from('guard_soundoffs').select('id').eq('client_submission_id', clientSubmissionId).maybeSingle()
      if (landed) return { ok: true }
    }
    if (phtDateOf(new Date().toISOString()) !== today) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    if (type === 'start' || type === 'end') {
      const open = await readOpenStart(supabase, guard.id)
      if (open === OPEN_START_UNREADABLE) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
      if (type === 'start' && open) return await openSessionResult(supabase, open)
      if (type === 'end') {
        // The Start this End closes was trashed (or another one took its place) while the first try waited: filing it now would close nothing, or the wrong shift.
        if (!open) return { error: NO_OPEN_START_MESSAGE }
        if (openStart && open.id !== openStart.id) return { error: OPEN_START_CHANGED_MESSAGE }
      }
    }
    if (type === 'day_off') {
      // A worked Start / End may have landed during the backoff; the one-Day-Off index does not see it, so the first check is run again.
      const state = await dayOffWorkedState(today)
      if (state === 'unreadable') return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
      if (state === 'worked') return { error: DAY_OFF_WORKED_MESSAGE }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const again = await findDuplicateGuardSoundoff(supabase as any, guard.id, detachmentId, type, shift)
    return again ? { duplicate: again } : null
  }
  const { data: soundoff, error: insertErr } = await withDeadlockRetry(async () => {
    if (tries++ > 0) {
      retryRefusal = await recheckBeforeRepeat()
      // A non-deadlock code, so the retry loop stops here and nothing is written.
      if (retryRefusal) return { data: null, error: { code: 'EW_RETRY_REFUSED', message: null } }
    }
    // The filing time is stamped HERE, not by the database clock in a later transaction: the Manila date every check above judged is then the date it is filed on,
    // even when midnight passes between the last read and the insert (a stamp on a new date is the busy answer, nothing written).
    const filedAt = new Date().toISOString()
    if (phtDateOf(filedAt) !== today) {
      retryRefusal = { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
      return { data: null, error: { code: 'EW_RETRY_REFUSED', message: null } }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let insertQuery = (supabase as any)
      .from('guard_soundoffs')
      .insert({
        guard_id:              guard.id,
        submitted_by:          user.id,
        detachment_id:         detachmentId,
        shift,
        type,
        photo_url:             photoUrl,
        photo_source:          photoSource,
        latitude:              lat ? Number(lat) : null,
        longitude:             lng ? Number(lng) : null,
        hours_rendered:        hoursRendered && !isNaN(hoursRendered) ? hoursRendered : null,
        client_submission_id:  clientSubmissionId,
        submitted_at:          filedAt,
      })
    // #3241: the End names the Start every check above judged it against; the database (guard_soundoffs_open_start_check, under the guard lock) refuses it when the open Start is no longer that one.
    if (type === 'end' && openStart) insertQuery = insertQuery.setHeader('x-ew-expected-start', expectedStartId ?? openStart.id)
    // #3554: the guard confirmed erasing their first duty today; the database (guard_soundoffs_replace_day) accepts it only for that exact End and the Start it closes. Only uuids are sent: anything else is "not confirmed".
    if (type === 'start' && replaceDayToken) insertQuery = insertQuery.setHeader('x-ew-replace-day', replaceDayToken)
    // R1-B1 / R1-B2 / R1-B3: the report travels WITH the End; guard_soundoffs_end_report re-judges the hours in the End's own transaction and files the report in the same statement
    // (an End that needs one and carries none is refused EWR03). base64 because an HTTP header is ASCII and a reason is not.
    if (type === 'end' && kind !== 'none' && prescribed !== null && reportReason?.trim()) {
      const payload = { reason: reportReason.trim(), relief: reportRelief === 'yes' ? 'yes' : 'no' }
      insertQuery = insertQuery.setHeader('x-ew-end-report', Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'))
    }
    // '*' on purpose: PostgREST builds it as a SQL star, so the row also carries end_report_by_db (20270126110100) when the column exists and PostgREST's cache has not seen it yet; naming the column would fail the insert on a database without the file.
    return await insertQuery.select('*').single()
  }, { label: 'soundoff-guard-submit', deadlockOnly: true })
  if (retryRefusal) return retryRefusal

  if (insertErr) {
    // Only the client_submission_id index means "this submission already
    // landed" (a replay) — lib/supabase/idempotency.ts. Any other 23505 used to
    // be swallowed as success too.
    if (isDuplicateClientSubmission(insertErr)) return { ok: true }
    // A second day-off for this Manila day that slipped past the check above
    // (two taps landing together): show the same "already filed" prompt.
    if (isOneDayOffViolation(insertErr)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existing = await findDuplicateGuardSoundoff(supabase as any, guard.id, detachmentId, type, shift)
      return existing ? { duplicate: existing } : { error: ONE_DAY_OFF_MESSAGE }
    }
    // The database's one-open-Start judgment under the guard lock (a second Start committed between the checks above and this insert): answer with the open session.
    if (isOpenStartViolation(insertErr)) {
      const open = await readOpenStart(supabase, guard.id)
      if (open && open !== OPEN_START_UNREADABLE) return await openSessionResult(supabase, open)
      return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    }
    // The database's open-Start judgment of an End under the guard lock (#3241): the Start was trashed after the checks above (nothing to close), or another Start is open now (the End was judged against the old one). Fixed copy, never the raw trigger text.
    if (isNoOpenStartViolation(insertErr)) return { error: NO_OPEN_START_MESSAGE }
    if (isOpenStartChangedViolation(insertErr)) return { error: OPEN_START_CHANGED_MESSAGE }
    // An End stamped at or before the open Start: nothing was written, and the retry takes a fresh server stamp (a queued Start + End pair replays seconds apart).
    if (isEndReportMissingViolation(insertErr)) return { error: REPORT_REASON_MISSING_MESSAGE }
    if (isEndReportFailedViolation(insertErr)) return { error: REPORT_NOT_FILED_MESSAGE }
    if (isEndNotAfterStartViolation(insertErr)) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    // #3554: a second own Start on a work date that already has an End (guard_soundoffs_replace_day). Fixed copy, never the raw trigger text.
    if (isDayAlreadyEndedViolation(insertErr)) return await dayAlreadyEndedResult(guard.id, today)
    if (isEndReplaceDayViolation(insertErr)) return await replaceDayResult(guard.id, (insertErr as { details?: string }).details)
    if (isLaterStartByStaffViolation(insertErr)) return { error: LATER_START_BY_STAFF_MESSAGE }
    // The database's one-store judgment under the guard lock (#2573): the guard's own refusal sentence, never the raw trigger text.
    if (isOneStoreViolation(insertErr)) return { error: oneStoreDbMessage(insertErr, true) }
    // #3224: the stamp above was older than the database's minute (a request that stalled in the network or a pool): nothing was written; the retry takes a fresh stamp.
    if (isSoundoffFilingTimeRefused(insertErr)) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    // A store row lock waited past the statement timeout (guard_soundoffs_store_from_post_trg reads the stores FOR SHARE): retryable, never a permanent failure for the offline replay.
    if (BUSY_SQLSTATES.has((insertErr as { code?: string }).code ?? '')) return { error: SOUNDOFF_BUSY_RETRY, retryAfter: 30 }
    return { error: insertErr.message }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.create,
    resourceType: 'guard_soundoffs',
    resourceId: soundoff?.id as string | undefined,
    metadata: { type, shift, detachment_id: detachmentId },
  }).catch(() => {})

  if (type === 'end' && hoursRendered !== null && !isNaN(hoursRendered) && anchoredWorkDate) {
    // Form drift is worth knowing about: it means a guard was prompted against
    // a threshold the server disagrees with.
    const posted = prescribedRaw ? parseFloat(prescribedRaw) : null
    if (posted !== null && !isNaN(posted) && posted !== prescribed) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.soundoff.create,
        resourceType: 'guard_soundoffs',
        resourceId: soundoff?.id as string | undefined,
        metadata: {
          note: 'prescribed_hours_mismatch',
          posted, server: prescribed, detachment_id: detachmentId, shift,
          work_date: anchoredWorkDate,
        },
      }).catch(() => {})
    }

    // The database files the report with the End once 20270126110100 is live. The End's own row says so: end_report_by_db = true (the column default, committed in the same transaction as the trigger) means the trigger judged THIS End,
    // so the database filed the report or judged none due: write nothing. Anything else (column absent, or null on an End from before the file) means no trigger judged it: the action is the only writer and files the claim, and a
    // failure reaches the guard below. No row lookup: an empty report table cannot tell "judged, none due" from "never judged". Remove this once the file is live everywhere.
    const fileReportHere = (soundoff as { end_report_by_db?: boolean | null } | null)?.end_report_by_db !== true
    if (fileReportHere && kind !== 'none' && reportReason && reportReason.trim() && prescribed !== null) {
      const common = {
        guard_id:         guard.id,
        submitted_by:     user.id,
        detachment_id:    detachmentId,
        soundoff_id:      soundoff?.id ?? null,
        work_date:        anchoredWorkDate,
        prescribed_hours: prescribed,
        actual_hours:     hoursRendered,
        reason:           reportReason.trim(),
        relief_arrived:   reportRelief === 'yes',
      }
      // The report's store comes from its sound-off (guard_report_follows_soundoff_post_trg); a report at a post the sound-off has left is refused (EWR01).
      const reportTable = kind === 'extension' ? 'duty_extensions' : 'undertime_reports'
      const { error: reportErr } = kind === 'extension'
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ? await (supabase as any).from('duty_extensions').insert({
            ...common,
            extension_hours: parseFloat((hoursRendered - prescribed).toFixed(2)),
          })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        : await (supabase as any).from('undertime_reports').insert({
            ...common,
            shortage_hours: parseFloat((prescribed - hoursRendered).toFixed(2)),
          })
      if (reportErr) {
        console.error('[soundoff-submit] report insert failed', { id: soundoff?.id, table: reportTable, code: reportErr.code })
        return { error: REPORT_NOT_SAVED_MESSAGE }
      }
    }
  }

  // Revalidate so the list shows this fresh row. Near-redundant before the
  // client's hard navigation (a full document load re-renders fresh anyway),
  // kept as insurance in case the nav ever reverts to a soft push.
  revalidatePath('/dashboard/reports/guard/soundoff')
  return { ok: true }
}

// Editable fields: type, shift, hours_rendered, detachment_id. Locked:
// submitted_at, photo, lat/lng, guard_id, submitted_by — these all carry
// provenance / field-captured data.
// authz-ok: self-scoped — checks admin tier || own report (submitted_by === user.id AND NOT
// filed_on_behalf) before the write. Staff changing a row at their site use editGuardSoundoffWithReason.
//
// The write goes through edit_guard_soundoff_locked (SERVICE ROLE, under the guard's lock): this is the only edit that can change a
// row's type / store, and a type change re-anchors the guard's neighbouring Ends, so it must be judged and committed against the
// same snapshot as a delete (lib/soundoff/locked-write). RLS no longer backs the write, so the RPC re-checks the right under the lock
// (admin tier, or still the row's own not-on-behalf reporter). A non-admin's own-report edit now also clears the payroll-period lock
// (invariant 8), like the own-report Delete.
export async function updateGuardSoundoff(
  _prevState: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const id = formData.get('id') as string
  if (!id) return { error: 'Missing sound-off id.' }
  if (!hasAdminClient()) return { error: 'Service role not configured.' }
  const admin = createAdminClient()

  const { data: profile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .single<{ roles: string[]; status: string }>()
  // activeRoles: an inactive profile has no right at all. Tier, not the literal role: the backing RLS policy admits the tier too.
  const actorRoles = activeRoles(profile)

  const type = (formData.get('type') as string) || ''
  if (!['start', 'end', 'day_off'].includes(type)) {
    return { error: 'Invalid type.' }
  }
  const shift = type === 'day_off' ? null : ((formData.get('shift') as string) || null)
  // Day-Off now carries a detachment too — a guard on a terminated/wrong
  // detachment can attribute the day-off to the active one they cover. Read it
  // from the form for every type and run the same guardrail as the create path.
  const candidateDetachmentId = (formData.get('detachment_id') as string | null)?.trim() || null
  // An End carries a complete numeric hours value (Number, not parseFloat: "8oops" must not read as 8); a hand-posted 99999 overflowed numeric(5,2).
  const hoursRaw = ((formData.get('hours_rendered') as string | null) ?? '').trim()
  const hoursRendered = type === 'end' ? (hoursRaw === '' ? NaN : Number(hoursRaw)) : null
  // What the form showed when it loaded (hidden fields): the write is refused when the row no longer has them (R6-B2, R7-B3). A request that
  // omits any of them has no baseline and is refused as stale (R7-B2).
  const loadedHours = parseFloat((formData.get('expected_hours') as string) || '')
  const loaded: LoadedValues | null =
    ['expected_shift', 'expected_hours', 'expected_detachment_id', 'expected_type'].every((k) => formData.has(k))
      ? {
          shift: (formData.get('expected_shift') as string) || null,
          hours: Number.isNaN(loadedHours) ? null : loadedHours,
          detachmentId: (formData.get('expected_detachment_id') as string) || null,
          type: formData.get('expected_type') as string,
        }
      : null

  // One full judgment from fresh reads: the row, the right, the served / neighbour / one-store / period checks on ONE snapshot of the
  // guard's start/end rows, then the locked write. A `conflict` (the guard's rows changed under the judgment) judges again, once.
  const attempt = async (): Promise<{ status: 'ok' | 'conflict' | 'error'; error?: string; report?: 'filed' | 'none'; changed?: string[] }> => {
    const { data: record } = await supabase
      .from('guard_soundoffs')
      .select('id, submitted_by, filed_on_behalf, type, guard_id, detachment_id, submitted_at, shift, hours_rendered')
      .eq('id', id)
      .single<{ id: string; submitted_by: string; filed_on_behalf: boolean | null; type: string; guard_id: string; detachment_id: string | null; submitted_at: string; shift: string | null; hours_rendered: number | null }>()
    if (!record) return { status: 'error', error: 'Sound-off not found.' }

    const direct = directWriteRight(
      { userId: user.id, active: profile?.status === 'active', roles: actorRoles, ownSiteIds: [] },
      record,
    )
    // Admin tier or the caller's own (not on-behalf) report ONLY: a staff member's row filed for a guard, and any site-derived
    // right, go through the reason form (editGuardSoundoffWithReason).
    if (!direct) return { status: 'error', error: 'You do not have permission to edit this sound-off.' }
    const isAdmin = direct === 'admin'
    // The admin tier corrects within 0-48 (like the staff edit and the SA backfill); the row's own reporter stays inside the 0.5-24 filing
    // range, so a self-edit cannot undo the filing cap, and so does anyone editing an End on their OWN employee record (#2695).
    if (hoursRendered !== null) {
      if (direct === 'own-report') {
        if (!isSoundoffHoursInRange(hoursRendered)) return { status: 'error', error: SOUNDOFF_HOURS_ERROR }
      } else if (!isCorrectionHoursInRange(hoursRendered)) return { status: 'error', error: CORRECTION_HOURS_ERROR }
      else {
        const refusal = await ownEndHoursRefusal(admin, user.id, record.guard_id, hoursRendered)
        if (refusal) return { status: 'error', error: refusal }
      }
    }
    // The reports-guard section gate narrows which ADMIN may write (it passes everyone else through), as the reason edit and both deletes do.
    if (isAdmin) {
      const rbacGate = await requireSectionEdit('reports-guard')
      if (!rbacGate.ok) return { status: 'error', error: rbacGate.error }
    }
    // Another correction landed since the form loaded: refuse rather than write the form's stale shift / hours over it.
    if (!stillAsLoaded(record, loaded)) return { status: 'error', error: LOCKED_WRITE_STALE_FORM }

    // Non-admins can fix shift/detachment/hours but cannot flip the category
    // (day_off ↔ start/end). A day_off-edited-to-start carries the original
    // submitted_at so it appears as "started shift X days ago, never ended" —
    // which makes today's open-session check block the guard from filing
    // anything new. To switch category, delete & refile.
    if (!isAdmin && type !== record.type) {
      return { status: 'error', error: 'Type cannot be changed. Delete this entry and file a new one to switch between Day-Off and Start/End of Duty.' }
    }

    // The guard's neighbourhood, loaded ONCE: the served / neighbour / one-store / period judgments below and the RPC's pin all use it.
    const rows = await loadGuardStartEndRows(admin, record.guard_id, record.submitted_at)
    if (!rows) return { status: 'error', error: isAdmin ? SERVED_CHECK_UNAVAILABLE : periodLockMessage('unknown')! }

    // Date-aware: an auto-closed store still takes corrections for the dates it was served, so the target is judged on the
    // record's anchored work date (an End follows its Start's day); a change of detachment must land on a store served that date.
    // The date is the one the row will have AFTER this save, so an admin's type change is resolved with the submitted type, from the
    // judged snapshot. An unreadable anchor refuses the write.
    const asSaved: LiveRow = { ...record, type, detachment_id: candidateDetachmentId }
    const recordWorkDate = async () => {
      const after = simulateRows(rows, record, asSaved)
      const anchor = anchorFromSnapshot(after, asSaved)
      return anchor ? anchor.workDate : null
    }
    const refused: { endDate: string | null } = { endDate: null }
    const served = candidateDetachmentId
      ? await detachmentNotServedOn(supabase, candidateDetachmentId, recordWorkDate, refused)
      : 'served'
    if (served === 'unreadable') return { status: 'error', error: SERVED_CHECK_UNAVAILABLE }
    const candidateIsTerminated = served === 'not-served'
    // A saved End that keeps its store may stay at the store of the Start it closes, even closed. The End's own store is blanked in the
    // copy judged here, so an End that closes no Start answers null instead of its own store.
    let startDetachmentId: string | null = null
    if (candidateIsTerminated && record.type === 'end' && type === 'end' && candidateDetachmentId === record.detachment_id) {
      const blanked = { ...record, detachment_id: null }
      startDetachmentId = anchorFromSnapshot(simulateRows(rows, record, blanked), blanked)?.anchorDetachmentId ?? null
    }
    const decision = decideSoundoffDetachment({
      type: type as SoundoffType,
      candidateDetachmentId,
      candidateIsTerminated,
      startDetachmentId,
    })
    // The edit form doesn't force a detachment, so 'missing' (Start/End with none)
    // is tolerated as null here; only a terminated Start/End target is blocked.
    if (decision.kind === 'block') {
      // An SA / admin gets wording that says what they CAN do; the guard keeps "ask your admin to reassign you".
      const actorIsGuard = !isAdmin && actorRoles.includes('guard')
      return { status: 'error', error: actorIsGuard ? TERMINATED_DETACHMENT_ERROR : closedStoreRefusalForSa(refused.endDate) }
    }
    // T-1951: an admin's type change re-anchors the guard's neighbouring Ends; each must still land on a served day.
    // Judged AFTER the candidate store above: the simulated row sits at that store, so a closed pick must be refused with the closed-store wording, not blamed on a neighbour.
    if (isAdmin && type !== record.type) {
      const around = await neighboursStillServed(supabase, record, { type, detachmentId: candidateDetachmentId }, rows)
      if (around === 'unreadable') return { status: 'error', error: SERVED_CHECK_UNAVAILABLE }
      if (around === 'not-served') return { status: 'error', error: NEIGHBOUR_NOT_SERVED_ERROR }
    }
    const detachmentId = decision.kind === 'ok' ? decision.detachmentId : candidateDetachmentId

    // One store per day (owner ruling 2026-10-19): the edit may move the row to another
    // store or flip its type. The row itself is excluded, so moving the guard's only
    // sound-off of the day works, and only a conflict the edit CREATES is refused: a day that
    // already held two stores before the rule still lets a shift / hours correction through.
    // The start/end rows are the pinned snapshot; the day-off rows it also reads stay outside the pin (stated boundary).
    const oneStore = await checkOneStorePerDay(oneStoreReadClient(supabase), {
      guardId: record.guard_id, type, detachmentId, submittedAt: record.submitted_at,
      excludeId: id, typeChanged: type !== record.type, subject: 'guard',
      startEnd: rows,
      // An admin sees every store; the guard sees their own sound-offs; anyone else (an SA
      // who filed it) only the stores in their scope.
      visibleDetachmentIds: async () => {
        if (isAdmin) return null
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: own } = await (supabase as any)
          .from('employees')
          .select('id')
          .eq('id', record.guard_id)
          .or(aliasMatchOr(user.id))
          .maybeSingle()
        return own ? null : getOwnSiteDetachmentIds(supabase, false)
      },
    })
    if (oneStore) return { status: 'error', error: oneStore.error }

    // Period lock (non-admins; the RPC derives it again from the right): the cells of the row as it is AND as it will be, plus the
    // Ends a type change re-anchors, plus the existing DTR cells of every date involved. The own-report edit was never locked before.
    let cells: Awaited<ReturnType<typeof editJudgement>> = null
    if (!isAdmin) {
      cells = await editJudgement(admin, rows, record, { type, detachmentId })
      const lockMessage = periodLockMessage(await lockStateForOperation(admin, cells && cells.cells))
      if (lockMessage) return { status: 'error', error: lockMessage }
    }

    // #3342: is this a material change to an End (hours / shift / store / type of a row that is, or becomes, an End)? Judged on the row as read; the database re-judges it under the lock.
    const round2 = (n: number | null) => (n === null || Number.isNaN(n) ? null : Math.round(Number(n) * 100) / 100)
    const endChanged = (record.type === 'end' || type === 'end')
      && (type !== record.type || shift !== record.shift || detachmentId !== record.detachment_id || round2(hoursRendered) !== round2(record.hours_rendered === null ? null : Number(record.hours_rendered)))
    // A privileged (admin) material End change carries a reason from the form's reason fields: the database requires one, and a made-up code would put a false reason in the audit trail.
    const reasonCode = isAdmin && endChanged ? ((formData.get('edit_reason_code') as string | null) ?? '').trim() : ''
    const reasonCodeValid = (REASON_CODES as readonly string[]).includes(reasonCode)
    // The app-side belt (same precedence as the database): a refusal the RPC would give comes back as fixed copy before the call, from fresh reads. An unreadable answer fails closed.
    if (endChanged) {
      const refusal = endEditStatusMessage(await readEndEditStatus(admin, {
        actorId: user.id, right: direct, soundoffId: id, guardId: record.guard_id, submittedAt: record.submitted_at, storeId: detachmentId, hasReason: !isAdmin || reasonCodeValid,
      }))
      if (refusal) return { status: 'error', error: refusal }
    }
    let editReason: { code: ReasonCode; detail: string | null } | null = null
    if (isAdmin && endChanged) {
      const detail = ((formData.get('edit_reason_detail') as string | null) ?? '').trim()
      if (reasonCode === 'other' && !detail) return { status: 'error', error: 'Please describe the reason.' }
      editReason = { code: reasonCode as ReasonCode, detail: detail || null }
    }
    // An own in-window End edit whose new hours owe a duty extension / undertime report carries the guard's reason (the same form fields as the filing form); the database files the report.
    let endReport: { reason: string; relief: string } | null = null
    if (direct === 'own-report' && endChanged && type === 'end' && hoursRendered !== null && !Number.isNaN(hoursRendered) && detachmentId) {
      const anchored = await recordWorkDate()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: prescribedRpc, error: prescribedErr } = await (supabase as any).rpc('prescribed_hours_for_shift', { p_detachment_id: detachmentId, p_work_date: anchored, p_shift: shift })
      if (prescribedErr || !anchored) return { status: 'error', error: SOUNDOFF_BUSY_RETRY }
      const kind = classifyDivergence(hoursRendered, prescribedRpc === null || prescribedRpc === undefined ? null : Number(prescribedRpc))
      if (kind !== 'none') {
        const parsed = parseEndReportForm(formData, kind)
        if (!parsed.ok) return { status: 'error', error: reportRefusalMessage(parsed.refusal) }
        endReport = { reason: parsed.reason ?? '', relief: parsed.relief ?? 'no' }
      }
    }
    // The field names this save really changed (the audit event records those, never the values).
    const changed = [
      ...(isAdmin && type !== record.type ? ['type'] : []),
      ...(shift !== record.shift ? ['shift'] : []),
      ...(detachmentId !== record.detachment_id ? ['detachment_id'] : []),
      ...(round2(hoursRendered) !== round2(record.hours_rendered === null ? null : Number(record.hours_rendered)) ? ['hours_rendered'] : []),
    ]
    const patch: Record<string, unknown> = {
      shift,
      detachment_id: detachmentId,
      hours_rendered: hoursRendered,
      // `type` is an admin-only key of the RPC; a non-admin's type is unchanged (refused above), so it is left out.
      ...(isAdmin ? { type } : {}),
      // #3342: a privileged (non-own-report) End change carries its reason at the database boundary
      ...(editReason ? { edit_reason_code: editReason.code, edit_reason_detail: editReason.detail } : {}),
      ...(endReport ? { end_report: endReport } : {}),
    }
    const res = await editGuardSoundoffLocked(admin, {
      actorId: user.id, right: direct, row: record, patch, rows,
      cells: cells?.cells ?? [], dates: cells?.dates ?? [], unconfirmDate: null, loaded,
    })
    switch (res.status) {
      case 'ok': return { status: 'ok', report: res.report, changed }
      case 'conflict': return { status: 'conflict' }
      case 'busy': return { status: 'error', error: LOCKED_WRITE_BUSY }
      case 'period_closed': return { status: 'error', error: periodLockMessage('closed')! }
      case 'report_linked': return { status: 'error', error: isAdmin ? REPORT_LINKED_ADMIN_MESSAGE : REPORT_LINKED_MESSAGE }
      case 'end_locked': return { status: 'error', error: END_LOCKED_MESSAGE }
      case 'own_record_locked': return { status: 'error', error: OWN_RECORD_LOCKED_MESSAGE }
      case 'end_report_linked': return { status: 'error', error: END_REPORT_LINKED_MESSAGE }
      case 'end_store_required': return { status: 'error', error: END_STORE_REQUIRED_MESSAGE }
      case 'report_reason_missing': return { status: 'error', error: END_REPORT_NEEDED_MESSAGE }
      case 'reason_required': return { status: 'error', error: REASON_REQUIRED_MESSAGE }
      case 'end_report_pending': return { status: 'error', error: END_REPORT_PENDING_MESSAGE }
      case 'unknown': return { status: 'error', error: periodLockMessage('unknown')! }
      case 'refused': return { status: 'error', error: 'You do not have permission to edit this sound-off.' }
      case 'gone': return { status: 'error', error: "This sound-off wasn't saved — it may have just been deleted, or you can no longer change it. Refresh and try again." }
      case 'one-day-off': return { status: 'error', error: ONE_DAY_OFF_MESSAGE }
      case 'one-store': return { status: 'error', error: oneStoreDbMessage(res.error) }
      default:
        if (isSoundoffGuardChangeRefused(res.error)) return { status: 'error', error: SOUNDOFF_GUARD_CHANGE_REFUSED_MESSAGE }
        return { status: 'error', error: userFacingDbError(res.error, 'Could not save the edit. Try again.') }
    }
  }
  const result = await retryOnConflict(attempt, { status: 'error' as const, error: LOCKED_WRITE_BUSY })
  if (result.status !== 'ok') return { error: result.error }

  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.edit,
    resourceType: 'guard_soundoffs',
    resourceId: id,
    metadata: { changed: result.changed ?? [], report: result.report ?? 'none' },
  }).catch(() => {})

  revalidatePath('/dashboard/reports/guard/soundoff')
  redirect(`/dashboard/reports/guard/soundoff?flash=saved`)
}

const SHIFT_ERROR = 'Shift must be DS or NS.'
const isShift = (v: unknown): v is 'DS' | 'NS' => v === 'DS' || v === 'NS'

const LIST_URL = '/dashboard/reports/guard/soundoff'
const TRASH_FAILED = "Couldn't move this sound-off to Trash. Try again."

// Lock refusal of the void self-delete: a thrown server-action error is redacted in
// production, so the guard would never see it. Redirect with a FlashToast error key
// (components/FlashToast.tsx) instead, back to where the delete was started.
/** The actor role label and request hints for the audit row trash_guard_soundoff_locked writes in its own transaction. */
async function trashAuditHint() {
  const ctx = await resolveAuditContext()
  return { role: ctx.actor.role ?? null, ip: ctx.ip, userAgent: ctx.userAgent }
}

function flashRefusalUrl(flash: string, redirectTo: string | undefined): string {
  const url = new URL(redirectTo ?? LIST_URL, 'http://local')
  url.searchParams.set('flash', flash)
  return `${url.pathname}${url.search}`
}
function lockRefusalUrl(state: PeriodLockState, redirectTo: string | undefined): string {
  return flashRefusalUrl(state === 'closed' ? 'soundoff_period_closed' : 'soundoff_period_unknown', redirectTo)
}

const WARN_TAIL = 'Edit the DTR cell to change pay.'
// A DAR-owned day refuses a direct DTR-cell edit (dtr_entries_dar_owned_guard_trg), so
// pointing there would send the SA to a dead end: the DAR is where the hours change.
// Same advice the DMC grid gives on a DAR-owned cell (DtrPivotTable).
const DAR_TAIL = 'Ask the site supervisor to change them in the DAR.'

// After a saved sound-off edit: does the DTR cell it anchors to still follow the
// sound-off? A hand-edited cell, a leave/absent cell and a DAR-owned day all keep
// their own hours, so the edit is saved but pay does not move — say so instead of
// letting the SA believe it did. Any read error => no warning (never fails the save).
async function dtrCellIgnoresSoundoffWarning(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readClient: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rpcClient: any,
  guardId: string,
  detachmentId: string | null,
  workDate: string,
): Promise<string | null> {
  try {
    const { data: cell, error } = await readClient
      .from('dtr_entries')
      .select('manually_edited_at, status, detachment_id')
      .eq('guard_id', guardId)
      .eq('work_date', workDate)
      .maybeSingle()
    if (!error && cell) {
      if (cell.manually_edited_at) {
        return `The sound-off was saved, but this day's DTR hours did not change because the DTR cell was hand-edited. ${WARN_TAIL}`
      }
      if (cell.status === 'leave' || cell.status === 'absent') {
        return `The sound-off was saved, but this day's DTR hours did not change because the DTR cell is marked leave or absent. ${WARN_TAIL}`
      }
    }
    // The DAR owns the day under the detachment the DTR cell carries (whichever row
    // last wrote it), which need not be this sound-off's own detachment.
    const darDetachmentId = cell?.detachment_id ?? detachmentId
    if (darDetachmentId) {
      // dar_owns_hours is defined by PR #1392's migration
      // supabase/migrations/20261008190000_dar_source_of_truth.sql (applied on prod,
      // not yet on main). Until #1392 merges, a database built from main lacks it and
      // this warning is silently skipped (rpc error => no warning), so this PR must
      // merge after #1392.
      const { data: owns, error: rpcErr } = await rpcClient.rpc('dar_owns_hours', {
        p_detachment_id: darDetachmentId,
        p_work_date: workDate,
      })
      if (!rpcErr && owns === true) {
        return `The sound-off was saved, but this day's DTR hours did not change because this day's hours come from the DAR. ${DAR_TAIL}`
      }
    }
  } catch {
    // a failed read must never turn a successful save into an error
  }
  return null
}

// SA-side cell edit from the DMC card. Distinct from updateGuardSoundoff
// (which serves the guard's own /soundoff/[id]/edit form): captures a
// reason + detail so the audit trail explains *why* the SA changed the
// guard's submission. Mutates `guard_soundoffs` directly; the existing
// upsert_dtr_from_soundoff() trigger propagates the change to dtr_entries
// so DMC stays consistent without a manual override row.
//
// The write goes through the SERVICE ROLE: the UPDATE RLS policy on
// guard_soundoffs admits only the admin tier and a row's own (not on-behalf)
// reporter, so a session-client UPDATE by an SA (or supervisor) matches 0 rows,
// returns no error, and used to be reported as success. Authorization is therefore
// decided here, positively, before the write (lib/soundoff/staff-write-access):
// admin tier, the caller's own report, an active SA / supervisor at the row's own
// sites, or a supervisor covering the row's site on its anchored work date.
// `warning` is set when the edit saved but the DTR cell it anchors to will not
// follow it (hand-edited / leave / absent / DAR-owned).
export async function editGuardSoundoffWithReason(input: {
  soundoffId: string
  hoursRendered: number | null
  shift: 'DS' | 'NS' | null
  reasonCode: ReasonCode
  reasonDetail: string | null
  /** The shift / hours the form showed when it loaded; the edit is refused when the row no longer has them (R6-B2). */
  expected?: LoadedValues
}, path: string): Promise<{ ok?: true; error?: string; warning?: string }> {
  const { error: scopeError, supabase, user, isAdmin, roles } = await requireSAScope()
  if (scopeError) return { error: scopeError }
  if (!user) return { error: 'Not authenticated' }

  // Rate limit: 750/hr per user (dtr_edit bucket — DTR cell edits via the
  // underlying guard_soundoff).
  const rlLimit = await gate('dtr_edit', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'guard_soundoff',
    resourceId: input.soundoffId,
  })
  if (!rlLimit.allowed) return rateLimitError(rlLimit, 'dtr_edit')

  // RBAC v2: classification gate for reports-guard. SAs bypass (rbacGate is
  // admin-only); admins with a reports-guard-write restriction are blocked.
  const rbacGate = await requireSectionEdit('reports-guard')
  if (!rbacGate.ok) return { error: rbacGate.error }

  if (!REASON_CODES.includes(input.reasonCode)) {
    return { error: 'Invalid reason code' }
  }
  if (input.reasonCode === 'other' && !input.reasonDetail?.trim()) {
    return { error: 'Please describe the reason.' }
  }

  // The row and the right are read through the SERVICE ROLE: the session client only sees what RLS admits (a coverer's
  // rows are admitted by submitted_at, the cover right by the ANCHORED date), and a refusal must not tell "no such
  // row" from "not yours" (one fixed message below).
  if (!hasAdminClient()) return { error: 'Service role not configured.' }
  const admin = createAdminClient()
  const identity = await loadWriteIdentity(supabase, user.id, true, roles)

  // One full judgment from fresh reads, then the write under the guard's lock (edit_guard_soundoff_locked). A `conflict` (the guard's
  // rows changed between the judgment and the lock) judges again, once.
  type Attempt = { status: 'ok' | 'conflict' | 'error'; error?: string; workDate?: string; existing?: LiveRow }
  const attempt = async (): Promise<Attempt> => {
    const found = await readLiveRow(admin, input.soundoffId)
    if (found.kind === 'error') return { status: 'error', error: 'Could not load the sound-off. Try again.' }
    if (found.kind === 'gone') return { status: 'error', error: SOUNDOFF_CHANGE_REFUSED }
    const existing = found.row

    // The neighbourhood is loaded ONCE: the right (an own-site anchor), the anchor, the lock cells and the RPC's pin all read it.
    const rows = await loadGuardStartEndRows(admin, existing.guard_id, existing.submitted_at)
    // Permission (positive, one rule: lib/soundoff/staff-write-access): admin tier, the caller's own report, an active
    // SA / supervisor at the row's site (the anchoring row's site too), or a covering supervisor inside the cover
    // window. A NULL-detachment row is editable only by an admin or its own reporter.
    const deps = actionWriteDeps(supabase, admin, { preloaded: rows })
    const right = await soundoffWriteRight(identity, existing, deps, 'edit')
    if (!right) return { status: 'error', error: SOUNDOFF_CHANGE_REFUSED }
    // Only AFTER the right check (R7-B1): an out-of-scope caller gets the same fixed refusal as a missing row, never the stale-form text. A request with no
    // baseline is stale too (R7-B2).
    if (!stillAsLoaded(existing, input.expected)) return { status: 'error', error: LOCKED_WRITE_STALE_FORM }

    // A Start/End carries a real shift; a server action takes whatever the client posts.
    if (existing.type !== 'day_off' && !isShift(input.shift)) return { status: 'error', error: SHIFT_ERROR }
    // An End carries a finite 0-48 hours value (a hand-posted 99999 overflowed numeric(5,2), 500 was billed, NULL fed a raw-gap credit).
    // The filing range (0.5-24) follows WHOSE hours the End carries, not who filed it (#2695): the own report, and an End on the caller's OWN
    // employee record whatever the right ('own-site' on a row a colleague or a linked login filed), stay inside it, as updateGuardSoundoff holds
    // them; staff correcting someone else's End keep 0-48.
    if (existing.type === 'end') {
      if (!isCorrectionHoursInRange(input.hoursRendered)) return { status: 'error', error: CORRECTION_HOURS_ERROR }
      if (right === 'own-report' && !isSoundoffHoursInRange(input.hoursRendered)) return { status: 'error', error: SOUNDOFF_HOURS_ERROR }
      const refusal = await ownEndHoursRefusal(admin, user.id, existing.guard_id, input.hoursRendered)
      if (refusal) return { status: 'error', error: refusal }
    }

    // The DTR cell this row lands on, resolved exactly like SQL soundoff_work_date from the judged snapshot
    // (an End anchors to the PHT date of the Start it closes, however old).
    const anchor = await deps.anchorOf(existing)
    // Period lock on the anchored work date, under the edited row's detachment, the anchoring row's, every other row feeding that
    // cell and the existing DTR cell's (the old row; the edit keeps type and store, so the new row is the same). No detachment
    // anywhere => no payroll batch => open. An admin judges no lock, so the RPC's cell pin has nothing to compare.
    let cells: Awaited<ReturnType<typeof editJudgement>> = null
    if (right !== 'admin') {
      cells = rows && anchor ? await editJudgement(admin, rows, existing) : null
      const lockMessage = periodLockMessage(await lockStateForOperation(admin, cells && cells.cells))
      if (lockMessage) return { status: 'error', error: lockMessage }
    }
    // Without the neighbourhood there is nothing to pin the write to: fail closed (an admin too).
    if (!rows) return { status: 'error', error: periodLockMessage('unknown')! }
    // The anchored cell (an unresolved anchor already refused a non-admin above; an admin
    // falls back to the best guess for the un-confirm).
    const workDate = anchor ? anchor.workDate : phtDateOf(existing.submitted_at)

    // Hours_rendered only meaningful on End of Duty; ignore otherwise.
    const hours = existing.type === 'end' ? input.hoursRendered : null
    // Shift only meaningful on Start/End; null for day_off.
    const shift = existing.type === 'day_off' ? null : input.shift

    // #3342 app-side belt, same precedence as the database: a material End change (hours or shift; the store and type stay) is refused here with fixed copy before the RPC.
    const round2Hours = (n: number | null | undefined) => (n === null || n === undefined || Number.isNaN(Number(n)) ? null : Math.round(Number(n) * 100) / 100)
    if (existing.type === 'end' && (shift !== (existing.shift ?? null) || round2Hours(hours) !== round2Hours(existing.hours_rendered))) {
      const refusal = endEditStatusMessage(await readEndEditStatus(admin, {
        actorId: user.id, right, soundoffId: input.soundoffId, guardId: existing.guard_id, submittedAt: existing.submitted_at, storeId: existing.detachment_id, hasReason: true,
      }))
      if (refusal) return { status: 'error', error: refusal }
    }

    // A data-changing edit (hours/shift/type/detachment) re-derives the affected dtr cell via trg_rederive_dtr_after_update, which
    // also clears confirmed_by/confirmed_at. A reason-only edit doesn't trip that trigger's WHEN clause, so the RPC also un-confirms
    // the ANCHORED cell (p_unconfirm_date) in the SAME transaction, to force DMC re-review on every edit EXCEPT of a record whose
    // hours staff typed: those do not change with the edit, so the confirmation stays (#703).
    const res = await editGuardSoundoffLocked(admin, {
      actorId: user.id, right, row: existing,
      patch: {
        hours_rendered: hours,
        shift,
        edit_reason_code: input.reasonCode,
        edit_reason_detail: input.reasonDetail?.trim() || null,
      },
      rows, cells: cells?.cells ?? [], dates: cells?.dates ?? [], unconfirmDate: workDate, loaded: input.expected,
    })
    switch (res.status) {
      case 'ok': return { status: 'ok', workDate, existing }
      case 'conflict': return { status: 'conflict' }
      case 'busy': return { status: 'error', error: LOCKED_WRITE_BUSY }
      case 'period_closed': return { status: 'error', error: periodLockMessage('closed')! }
      case 'unknown': return { status: 'error', error: periodLockMessage('unknown')! }
      case 'refused': return { status: 'error', error: SOUNDOFF_CHANGE_REFUSED }
      case 'own_record_locked': return { status: 'error', error: OWN_RECORD_LOCKED_MESSAGE }
      case 'end_locked': return { status: 'error', error: END_LOCKED_MESSAGE }
      case 'end_report_linked': return { status: 'error', error: END_REPORT_LINKED_MESSAGE }
      case 'end_report_pending': return { status: 'error', error: END_REPORT_PENDING_MESSAGE }
      case 'end_store_required': return { status: 'error', error: END_STORE_REQUIRED_MESSAGE }
      // this card has no report fields (an own End edit inside its 30 minutes can reach it): a reload can never satisfy the database, so point at the End's own edit page
      case 'report_reason_missing': return { status: 'error', error: END_REPORT_NEEDED_ON_EDIT_PAGE_MESSAGE }
      case 'reason_required': return { status: 'error', error: REASON_REQUIRED_MESSAGE }
      case 'gone': return { status: 'error', error: "This sound-off wasn't saved — it may have just been deleted. Refresh and try again." }
      case 'one-day-off': return { status: 'error', error: ONE_DAY_OFF_MESSAGE }
      case 'one-store': return { status: 'error', error: oneStoreDbMessage(res.error) }
      default: return { status: 'error', error: userFacingDbError(res.error, 'Could not save the edit. Try again.') }
    }
  }
  const result = await retryOnConflict(attempt, { status: 'error' as const, error: LOCKED_WRITE_BUSY } as Attempt)
  if (result.status !== 'ok' || !result.existing || !result.workDate) return { error: result.error }
  const { existing, workDate } = result

  const warning = await dtrCellIgnoresSoundoffWarning(
    admin, supabase, existing.guard_id, existing.detachment_id, workDate,
  )

  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.edit,
    resourceType: 'guard_soundoffs',
    resourceId: input.soundoffId,
    metadata: { reason_code: input.reasonCode, work_date: workDate, detachment_id: existing.detachment_id },
  }).catch(() => {})

  revalidatePath(path)
  return warning ? { ok: true, warning } : { ok: true }
}

// authz-ok: self-scoped — admin tier, the caller's own report (submitted_by === user.id AND NOT
// filed_on_behalf), or an active SA / supervisor at the row's own sites (soundoffWriteRight 'delete';
// that path also needs requireSAScope + requireSectionEdit('reports-guard') + the dtr_edit rate limit).
export async function deleteGuardSoundoff(id: string, redirectTo?: string): Promise<void> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // The row is read through the service role (the guard's session cannot see SA-filed rows, and RLS would turn a
  // right the row does not show into "not found"); the role lookup is independent — run them in parallel.
  if (!hasAdminClient()) throw new Error('Service role not configured.')
  const admin = createAdminClient()
  const [recordRes, profileRes] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('guard_soundoffs')
      .select(WRITE_ROW_COLUMNS)
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle(),
    supabase
      .from('profiles')
      .select('roles, status')
      .eq('id', user.id)
      .single<{ roles: string[]; status: string }>(),
  ])
  const record = recordRes.data as LiveRow | null
  const active = profileRes.data?.status === 'active'
  const actorRoles = activeRoles(profileRes.data)
  const isAdmin = active && isAdminRole(actorRoles)
  // The reports-guard section gate narrows which ADMIN may act (it passes everyone else through), as in deleteGuardSoundoffSilent: it
  // would otherwise be reached only by the own-site right below, never by an admin. A denial throws, like the other gates.
  if (isAdmin) {
    const rbacGate = await requireSectionEdit('reports-guard')
    if (!rbacGate.ok) throw new Error(rbacGate.error)
  }
  // An admin deleting a row that is already gone lands on the list; anyone else gets the ONE fixed refusal for "not
  // found" and "no right" so existence is not an oracle.
  if (!record) {
    if (isAdmin) redirect('/dashboard/reports/guard/soundoff')
    throw new Error(SOUNDOFF_CHANGE_REFUSED)
  }
  const identity = await loadWriteIdentity(supabase, user.id, active, actorRoles)
  // Right, period lock and neighbour check are judged from ONE read of the guard's neighbourhood and committed under the guard's lock
  // (trash_guard_soundoff_locked): two concurrent deletes of the same guard's rows can no longer both pass on a stale neighbourhood.
  const outcome = await trashGuardSoundoffLocked({
    supabase, admin, identity, row: record, audit: await trashAuditHint(),
    // A site-derived right carries the same gates as deleteGuardSoundoffSilent, its twin.
    authorize: async () => {
      const scope = await requireSAScope()
      if (scope.error || !scope.user) throw new Error(SOUNDOFF_CHANGE_REFUSED)
      const rbacGate = await requireSectionEdit('reports-guard')
      if (!rbacGate.ok) throw new Error(rbacGate.error)
      const rlLimit = await gate('dtr_edit', `user:${user.id}`, { userId: user.id, resourceType: 'guard_soundoff', resourceId: id })
      if (!rlLimit.allowed) throw new Error(rateLimitError(rlLimit, 'dtr_edit').error)
    },
  })
  // Refusals redirect with FlashToast keys (wording in components/FlashToast.tsx), not thrown: a thrown error is redacted in
  // production, so the guard would only see the generic error screen. No right / not found keeps the one fixed throw (R1-F2).
  if (outcome.kind === 'refused') {
    switch (outcome.reason) {
      case 'other-site': redirect(flashRefusalUrl('soundoff_delete_other_site', redirectTo))
      case 'locked': redirect(lockRefusalUrl('closed', redirectTo))
      case 'lock-unknown': redirect(lockRefusalUrl('unknown', redirectTo))
      case 'busy': redirect(flashRefusalUrl('soundoff_write_busy', redirectTo))
      case 'not-served': redirect(flashRefusalUrl('soundoff_neighbour_not_served', redirectTo))
      case 'end-locked': redirect(flashRefusalUrl('soundoff_end_locked', redirectTo))
      case 'start-has-end': redirect(flashRefusalUrl('soundoff_start_has_end', redirectTo))
      case 'report-pending': redirect(flashRefusalUrl('soundoff_report_pending', redirectTo))
      case 'served-unavailable': redirect(flashRefusalUrl('soundoff_served_check_unavailable', redirectTo))
      // Matched nothing: another delete already moved it to Trash. Not a success of ours, so no audit entry; same landing as a row
      // that is no longer there.
      case 'gone': redirect(LIST_URL)
      default: throw new Error(SOUNDOFF_CHANGE_REFUSED)
    }
  }
  // A failed write that the re-read found committed is a success; anything else is the fixed failure (never the exception text).
  if (outcome.kind === 'failed' && outcome.moved !== true) throw new Error(TRASH_FAILED)

  // The soft_delete audit row was written by the RPC, in the delete's own transaction (R1-B9): none here.

  revalidatePath('/dashboard/reports/guard/soundoff')
  // Allow the caller (e.g. the duplicate-prompt on /new) to bounce back to its
  // own page so the user can immediately refile, rather than landing on the
  // list and having to re-navigate to + New.
  redirect(redirectTo ?? '/dashboard/reports/guard/soundoff?flash=deleted')
}

// Modal-friendly delete used by the DMC Sound-off Cell Card. Same permissions
// as deleteGuardSoundoff plus the SA-of-detachment branch (so an SA assigned
// to the store can delete a guard's bad submission), but returns a result
// instead of redirect()-ing the browser away from the modal.
export async function deleteGuardSoundoffSilent(
  soundoffId: string,
  path: string,
): Promise<{ ok?: true; error?: string }> {
  const { error: scopeError, supabase, user, roles } = await requireSAScope()
  if (scopeError) return { error: scopeError }
  if (!user) return { error: 'Not authenticated' }

  // RBAC v2: classification gate for reports-guard (same pairing as
  // editGuardSoundoffWithReason above). requireSAScope proves the role/scope;
  // requireSectionEdit narrows which ADMIN may act here — SAs pass through
  // requireSectionEdit untouched, so this constrains admins only.
  const rbacGate = await requireSectionEdit('reports-guard')
  if (!rbacGate.ok) return { error: rbacGate.error }

  // Row and right through the service role, one fixed refusal for "not found" and "no right" (see editGuardSoundoffWithReason).
  if (!hasAdminClient()) return { error: 'Service role not configured.' }
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: existing } = await (admin as any)
    .from('guard_soundoffs')
    .select(WRITE_ROW_COLUMNS)
    .eq('id', soundoffId)
    .is('deleted_at', null)
    .maybeSingle()
  if (!existing) return { error: SOUNDOFF_CHANGE_REFUSED }

  // Permission: admin tier, the caller's own report, or an active SA / supervisor at the row's own sites (anchoring
  // site and every re-anchored neighbour too). A covering supervisor has NO delete (owner 2026-11-16). Judged, period-locked
  // (non-admins) and neighbour-checked from one neighbourhood read, then moved to Trash under the guard's lock
  // (trash_guard_soundoff_locked; the re-derivation trigger heals the DTR cell in the same transaction, the photo stays for
  // restore / purge).
  const identity = await loadWriteIdentity(supabase, user.id, true, roles)
  const outcome = await trashGuardSoundoffLocked({ supabase, admin, identity, row: existing as LiveRow, audit: await trashAuditHint() })
  if (outcome.kind === 'refused') {
    switch (outcome.reason) {
      case 'other-site': return { error: SOUNDOFF_DELETE_OTHER_SITE }
      case 'locked': return { error: periodLockMessage('closed')! }
      case 'lock-unknown': return { error: periodLockMessage('unknown')! }
      case 'busy': return { error: LOCKED_WRITE_BUSY }
      case 'not-served': return { error: NEIGHBOUR_NOT_SERVED_ERROR }
      case 'end-locked': return { error: END_LOCKED_MESSAGE }
      case 'start-has-end': return { error: START_HAS_END_MESSAGE }
      case 'report-pending': return { error: END_REPORT_PENDING_MESSAGE }
      case 'served-unavailable': return { error: SERVED_CHECK_UNAVAILABLE }
      // Moved to Trash between the read and the write. Not our success.
      case 'gone': return { error: 'This sound-off is already in Trash or no longer exists.' }
      default: return { error: SOUNDOFF_CHANGE_REFUSED }
    }
  }
  if (outcome.kind === 'failed' && outcome.moved !== true) return { error: TRASH_FAILED }

  // The soft_delete audit row was written by the RPC, in the delete's own transaction (R1-B9): none here.

  revalidatePath(path)
  return { ok: true }
}

const FILE_END_REFUSED = 'This End cannot be filed for that Start: the Start was changed or removed, or the guard has another Start or End at or after it. Reload the page and check. If that Start is still open, file its End from the DTR page.'

/** The time of a File End for one Start (createGuardSoundoffAsSA, after its permission and scope checks). The Start must be live, of
 *  this guard at this store, and have nothing of the guard after it. Read with the service role, as the other End backfill. */
async function endStampForOneStart(
  guardId: string, detachmentId: string, startId: string, hours: number,
): Promise<{ submittedAt: string; workDate: string } | { error: string }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = () => (createAdminClient() as any)
    .from('guard_soundoffs')
    .select('id, type, submitted_at, detachment_id')
    .eq('guard_id', guardId)
    .is('deleted_at', null)
  const { data: start, error } = await rows().eq('id', startId).eq('detachment_id', detachmentId).eq('type', 'start').maybeSingle()
  if (error) return { error: SOUNDOFF_BUSY_RETRY }
  if (!start) return { error: FILE_END_REFUSED }
  // Two rows are enough: with any other one, at least one of the two is not the Start itself.
  const { data: since, error: sinceError } = await rows().in('type', ['start', 'end']).gte('submitted_at', start.submitted_at).limit(2)
  if (sinceError || !Array.isArray(since)) return { error: SOUNDOFF_BUSY_RETRY }
  const submittedAt = endStampForStart(start as StartEndRow, since as StartEndRow[], hours, Date.now())
  return submittedAt ? { submittedAt, workDate: phtDateOf(start.submitted_at) } : { error: FILE_END_REFUSED }
}

/** A staff Start for a guard who already has one (#821), judged after the caller's scope and one-store checks; null = allowed.
 *  Refused: any live Start of that date and shift, or the guard's OWN Start of the other shift, at or before the new stamp, with no
 *  End after it (the database would then refuse the guard's End as `later_start_by_staff`). Read with the service role. */
async function existingStartRefusal(
  guardId: string, workDate: string, shift: 'DS' | 'NS', submittedAt: string,
): Promise<string | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (type: 'start' | 'end', columns: string) => (createAdminClient() as any)
    .from('guard_soundoffs')
    .select(columns)
    .eq('guard_id', guardId)
    .eq('type', type)
    .is('deleted_at', null)
  const { gteUtc, lteUtc } = phtDayBoundsUtc(workDate)
  const { data: starts, error } = await rows('start', 'shift, submitted_at, filed_on_behalf')
    .gte('submitted_at', gteUtc).lte('submitted_at', lteUtc)
  if (error || !Array.isArray(starts)) return SOUNDOFF_BUSY_RETRY
  const day = starts as { shift: string | null; submitted_at: string; filed_on_behalf: boolean }[]
  if (day.some((s) => s.shift === shift)) {
    return `This guard already has a Start of Duty for this shift on ${formatDatePHT(workDate)}. Refresh the page to see it.`
  }
  const own = day.filter((s) => !s.filed_on_behalf && Date.parse(s.submitted_at) <= Date.parse(submittedAt))
  if (own.length === 0) return null
  // An End after the latest of them is after all of them.
  const latest = own.reduce((a, b) => (Date.parse(b.submitted_at) > Date.parse(a.submitted_at) ? b : a))
  const { data: ends, error: endError } = await rows('end', 'id').gt('submitted_at', latest.submitted_at).limit(1)
  if (endError || !Array.isArray(ends)) return SOUNDOFF_BUSY_RETRY
  return ends.length > 0 ? null : `This guard has an open Start of Duty on ${formatDatePHT(workDate)}. File its End first.`
}

// Admin/SA-side manual backfill: create a Start or End of Duty sound-off
// on behalf of a guard who couldn't file (phone died, missed it, etc.).
// Skips the photo + GPS requirements that submitGuardSoundoff enforces for
// the guard's own self-service flow. The existing upsert_dtr_from_soundoff()
// trigger propagates to dtr_entries automatically — don't write there too.
export async function createGuardSoundoffAsSA(input: {
  guardId: string
  detachmentId: string
  workDate: string                  // PHT YYYY-MM-DD
  type: 'start' | 'end'
  shift: 'DS' | 'NS'
  hoursRendered: number | null      // required iff type === 'end'
  reasonCode: ReasonCode
  reasonDetail: string | null
  /** File End for ONE Start: the End is stamped from that Start, and refused unless it would close exactly it. */
  closesStartId?: string | null
}, path: string): Promise<{ ok?: true; error?: string }> {
  // The TS type says 'start' | 'end', but a server action takes whatever the
  // client posts. A Day-Off is never backfilled here (it has its own one-per-day
  // rule and no shift/hours), so refuse anything else before touching the DB.
  if (input.type !== 'start' && input.type !== 'end') {
    return { error: 'Only Start or End can be backfilled here.' }
  }
  const { error: scopeError, supabase, user, isAdmin } = await requireSAScope()
  if (scopeError) return { error: scopeError }
  if (!user) return { error: 'Not authenticated' }

  // See deleteGuardSoundoffSilent for why this pairing and this section key.
  const rbacGate = await requireSectionEdit('reports-guard')
  if (!rbacGate.ok) return { error: rbacGate.error }

  if (!REASON_CODES.includes(input.reasonCode)) {
    return { error: 'Invalid reason code' }
  }
  if (input.reasonCode === 'other' && !input.reasonDetail?.trim()) {
    return { error: 'Please describe the reason.' }
  }
  if (input.type === 'end' && !isCorrectionHoursInRange(input.hoursRendered)) {
    return { error: CORRECTION_HOURS_ERROR }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.workDate)) {
    return { error: 'Invalid work date.' }
  }
  if (!isShift(input.shift)) return { error: SHIFT_ERROR }
  // #3224 (owner D2) + #170: nobody, the admin tier included, may backfill a sound-off on a record they own (an own filing takes the server's time; the database refuses it too).
  // Before any write; an unreadable own set fails closed with the existing lookup copy.
  if (!hasAdminClient()) return { error: 'Service role not configured.' }
  const own = await loadOwnEmployeeIds(createAdminClient(), user.id)
  if (!own.ok) return { error: OWN_END_LOOKUP_ERROR }
  if (own.ids.has(input.guardId)) return { error: SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE }
  // An SA / admin backfilling their OWN End stays inside the filing range (#2695); a colleague's End keeps 0-48.
  if (input.type === 'end' && !isSoundoffHoursInRange(input.hoursRendered as number)) {
    if (!hasAdminClient()) return { error: 'Service role not configured.' }
    const ownRefusal = await ownEndHoursRefusal(createAdminClient(), user.id, input.guardId, input.hoursRendered as number)
    if (ownRefusal) return { error: ownRefusal }
  }

  // Scope: admin OR detachment is in SA's accessible set.
  const allowed = await getOwnSiteDetachmentIds(supabase, isAdmin)
  if (allowed !== null && !allowed.includes(input.detachmentId)) {
    return { error: 'Detachment is outside your scope.' }
  }
  // Stable PHT noon — same approach the rest of the codebase uses for
  // date-keyed timestamps that need to survive timezone math (see CLAUDE.md
  // invariant #5). Except an End for a shift that started at or after noon (a
  // night shift): backfillEndStamp puts it after that Start so it closes it.
  let submittedAt = `${input.workDate}T12:00:00+08:00`
  // The audit's date: a named Start's own, never the posted one.
  let workDate = input.workDate
  if (input.type === 'end' && input.closesStartId != null) {
    // The button named one Start: re-read it, never derive the time from the date.
    const one = await endStampForOneStart(input.guardId, input.detachmentId, input.closesStartId, input.hoursRendered as number)
    if ('error' in one) return one
    submittedAt = one.submittedAt
    workDate = one.workDate
  } else if (input.type === 'end') {
    const rows = await loadGuardStartEndRows(createAdminClient(), input.guardId, `${addDaysPHT(input.workDate, 1)}T12:00:00+08:00`)
    // Fail CLOSED: an unreadable window must not fall back to noon.
    if (!rows) return { error: SOUNDOFF_BUSY_RETRY }
    // A forgotten Start may have been closed days later, past that window: also read the first rows after it (two, so a
    // Start and an End at one instant are both seen), or a second End would be moved onto a closed Start.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: later, error: laterError } = await (createAdminClient() as any)
      .from('guard_soundoffs')
      .select('id, type, submitted_at, detachment_id')
      .eq('guard_id', input.guardId)
      .in('type', ['start', 'end'])
      .is('deleted_at', null)
      .gt('submitted_at', `${addDaysPHT(input.workDate, 1 + NEIGHBOURHOOD_DAYS)}T12:00:00+08:00`)
      .order('submitted_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(2)
    if (laterError || !Array.isArray(later)) return { error: SOUNDOFF_BUSY_RETRY }
    submittedAt = backfillEndStamp([...rows, ...(later as StartEndRow[])], input.workDate, input.hoursRendered as number)
  }

  // Fail CLOSED: an unreadable lock is "try again", never "open". The same lock model
  // as an edit (lib/soundoff/edit-lock): the would-be row's anchor is resolved from the
  // guard's rows (an End anchors to the PHT date of the latest Start strictly before it
  // that no End closes — possibly another detachment's or in a closed period; a Start
  // stamped at this same instant does not count), then its own cell, the
  // anchored cell under the new row's, the anchoring Start's and every other anchored
  // row's detachment, and the existing DTR cell's are all judged. INSERT fires only
  // trg_upsert_dtr (the new row's own cell), never the ±2-day re-derive, so no
  // neighbourhood is locked. Read with the admin client (RLS hides other rows).
  let anchor: Awaited<ReturnType<typeof resolveAnchor>> = null
  if (!isAdmin) {
    if (!hasAdminClient()) return { error: 'Service role not configured.' }
    const admin = createAdminClient()
    const wouldBe = {
      guard_id: input.guardId, type: input.type, detachment_id: input.detachmentId, submitted_at: submittedAt,
    }
    anchor = await resolveAnchor(admin, wouldBe)
    const state = await lockStateForOperation(admin, anchor && await editCellsToLock(admin, wouldBe, anchor))
    const lockError = periodLockMessage(state)
    if (lockError) return { error: lockError }
  }

  // Never backfill onto a store on a date it was not served (it would vanish from the DMC grid as unmatched). A store that
  // auto-closed is still served up to its last day, so a backfill on or before end_date is allowed; this path only files
  // start/end, so any other terminated target is a hard block. The date judged is the ANCHORED work date, as the DTR trigger
  // writes it: an End lands on the day of the Start it closes, not on the day it is filed. Resolved here for an admin too
  // (the lock above only resolves it for non-admins); unreadable -> refused.
  const refusedAt: { endDate: string | null } = { endDate: null }
  const served = await detachmentNotServedOn(supabase, input.detachmentId, async () => {
    if (anchor) return anchor.workDate
    if (!isAdmin || !hasAdminClient()) return null
    const resolved = await resolveAnchor(createAdminClient(), {
      guard_id: input.guardId, type: input.type, detachment_id: input.detachmentId, submitted_at: submittedAt,
    })
    return resolved ? resolved.workDate : null
  }, refusedAt)
  if (served === 'unreadable') return { error: SERVED_CHECK_UNAVAILABLE }
  // Only an SA / admin reaches this writer, so the refusal is SA wording (owner decision), never the guard's "ask your admin".
  if (served === 'not-served') return { error: closedStoreRefusalForSa(refusedAt.endDate) }

  // One store per day (owner ruling 2026-10-19): the backfilled row anchors like any
  // other (an End to the Start it closes), so a backfill at a second store is refused.
  const oneStore = await checkOneStorePerDay(oneStoreReadClient(supabase), {
    guardId: input.guardId, type: input.type, detachmentId: input.detachmentId,
    submittedAt, subject: 'guard',
    // An SA may not learn another store's name from the refusal.
    visibleDetachmentIds: allowed,
  })
  if (oneStore) return oneStore
  // An End in the future (the noon stamp too) would leave the guard unable to Start or End until that time passes. Judged after
  // the one-store check: the time comes from the guard's Start, which an SA may not learn when it is at another store.
  if (input.type === 'end' && Date.parse(submittedAt) > Date.now()) {
    return { error: `This End would be saved at ${formatPhtDateTime(submittedAt, 'medium')}, which is still in the future. Check the hours, or save it again after that time.` }
  }
  // The staff page can be stale: the guard may have filed their own Start since it loaded. Judged after the one-store check, which
  // answers a Start at another store without naming it to an SA.
  if (input.type === 'start') {
    const existing = await existingStartRefusal(input.guardId, input.workDate, input.shift, submittedAt)
    if (existing) return { error: existing }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // One request: a deadlock (40P01) rolls the insert back whole, so repeating it cannot double-file.
  const { data: inserted, error } = await withDeadlockRetry(async () => {
    const insertQuery = (supabase as any)
    .from('guard_soundoffs')
    .insert({
      guard_id:      input.guardId,
      detachment_id: input.detachmentId,
      submitted_by:  user.id,
      // Filed FOR the guard: the filer keeps no own-report right over it (their rights follow their sites from now on).
      filed_on_behalf: true,
      type:          input.type,
      shift:         input.shift,
      hours_rendered: input.type === 'end' ? input.hoursRendered : null,
      photo_url:     null,
      photo_source:  null,
      latitude:      null,
      longitude:     null,
      submitted_at:  submittedAt,
      // Mark provenance: this row was filed by the SA/admin on behalf of
      // the guard. The reason code + detail explain why.
      edit_reason_code:   input.reasonCode,
      edit_reason_detail: input.reasonDetail?.trim() || null,
    })
    .select('id')
    .single()
    // The End names the Start it was stamped from: the database judges it again under the guard lock (20270412100100), so two File Ends at once cannot both land.
    return await (input.type === 'end' && input.closesStartId != null ? insertQuery.setHeader('x-ew-expected-start', input.closesStartId) : insertQuery)
  }, { label: 'soundoff-sa-filed', deadlockOnly: true })
  if (error) {
    // The DB backstop (migration A): a fixed, data-free message, mapped to the standard lock copy — never the raw text.
    if (isSoundoffPeriodClosedError(error)) return { error: periodLockMessage('closed')! }
    // The same backstop's served-day refusal (a Start trashed after the check above moved the End onto a day the store was closed): SA wording, never the raw text.
    if (error.message === 'soundoff_store_not_served') return { error: closedStoreRefusalForSa(null) }
    // The open-Start check (EWS02) for a caller outside the backfill exemption: fixed copy, never the raw 'open_start_exists'.
    if (isOpenStartViolation(error)) return { error: OPEN_START_STAFF_MESSAGE }
    // The same check's End branch (#3241) for a caller outside the backfill exemption (an inactive profile sending the marker): fixed copy, never the raw 'no_open_start'.
    if (isNoOpenStartViolation(error)) return { error: NO_OPEN_START_MESSAGE }
    if (isOpenStartChangedViolation(error)) return { error: input.closesStartId != null ? FILE_END_REFUSED : OPEN_START_CHANGED_MESSAGE }
    if (isEndNotAfterStartViolation(error)) return { error: SOUNDOFF_BUSY_RETRY }
    if (isLaterStartByStaffViolation(error)) return { error: LATER_START_BY_STAFF_MESSAGE }
    // #3224: the database's own-filing rules (a non-admin's own record, or a time that is not now): the same sentence as the check above.
    if (isSoundoffSelfBackfillRefused(error) || isSoundoffFilingTimeRefused(error)) return { error: SOUNDOFF_SELF_BACKFILL_REFUSED_MESSAGE }
    if (isOneStoreViolation(error)) return { error: oneStoreDbMessage(error) }
    // A deadlock that outlived every retry: the fixed busy copy, never the raw database text.
    if (error.code === '40P01') return { error: SOUNDOFF_BUSY_RETRY }
    return { error: isOneDayOffViolation(error) ? ONE_DAY_OFF_MESSAGE : error.message }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.create,
    resourceType: 'guard_soundoffs',
    resourceId: (inserted as { id: string } | null)?.id,
    metadata: {
      manual_entry: true,
      guard_id: input.guardId,
      detachment_id: input.detachmentId,
      type: input.type,
      reason_code: input.reasonCode,
      work_date: workDate,
    },
  }).catch(() => {})

  revalidatePath(path)
  return { ok: true }
}
