'use server'

import { safeExtension } from '@/lib/storage/safe-extension'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { failedText } from '@/lib/ui/failure-text'
import { ONE_DAY_OFF_MESSAGE, isOneDayOffViolation } from '@/lib/soundoff/day-off-rule'
import { endClaim, lateSendRefusal, queuedEndNoStartMessage, queuedSave, unclearEndMessage } from '@/lib/soundoff/late-send'
import { isSoundoffFilingTimeRefused } from '@/lib/soundoff/own-site-scope'
import { END_START_CHANGED_MESSAGE, isEndStartChanged } from '@/lib/soundoff/end-open-start-rule'
import { findEmployeeIdForUser, findEmployeeIdForUserRead, requireUser } from '@/lib/auth'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { softDeleteSoundoffs } from '@/app/dashboard/admin/reports-trash/actions'
import { assertNotOwnRecord, OWN_RECORD_CORRECTION_ERROR } from '@/lib/sa-payroll/corrections/gate'
import { loadCanonicalRows } from '@/lib/sa-payroll/corrections/canonical'
import { commitGuardedTrash, trashedByActor } from '@/lib/sa-payroll/corrections/guarded-trash'
import type { CommitOutcome } from '@/lib/sa-payroll/corrections/commit'
import { engineSoundoffs } from '@/lib/sa-payroll/corrections/rules'
import { soundoffFingerprint } from '@/lib/sa-payroll/corrections/fingerprint'
import { affectedWindows, type SaWindow } from '@/lib/sa-payroll/corrections/windows'
import type { SoundoffRow } from '@/lib/sa-payroll/corrections/types'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { commitGuardedEdit } from '@/lib/sa-payroll/corrections/guarded-writes'
import { prepareGuardedChange } from '@/lib/sa-payroll/corrections/guard-prepare'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'
import { settledPeriodsForInstants, settledRefusal } from '@/lib/sa-payroll/corrections/settled-window'
import { parseSoundoffGuardError, ownSettledEndMessage, ownSettledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { findOpenSaStart } from './open-start'
import { findDuplicateSASoundoff } from './duplicate-check'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { diffFields } from '@/lib/detachments/diff-fields'
import { isQuickRestart, mergeInstants, pairStartsToEnds, planDutyMerge, type TimelineEntry } from '@/lib/soundoff/sa-duty-timeline'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { loadSaTimelineAround, timelineWithin } from './timeline'
import { minutesSinceStart } from '@/lib/soundoff/micro-shift'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

type SubmitSAResult = {
  error?: string
  // A "could not verify" result (failed employees read) or a rate-limit result: the offline replay handler keeps the item queued on it (#2096).
  retryAfter?: number
  // Only the rate-limit refusal carries it (never "could not verify"): the replay handler then holds the rest of that form's backlog (#304). `error` stays the readable text.
  code?: 'rate_limit_exceeded'
  duplicate?: { id: string; type: string; shift: string | null; submitted_at: string }
  open_session?: {
    id: string
    submitted_at: string
    shift: string | null
  }
  // End blocked because the latest Start is already closed by a later End.
  // Distinct from the generic "never started" error so the form can reassure
  // the SA (their duty is already recorded) instead of telling them to refile.
  already_ended?: {
    id: string
    submitted_at: string
    shift: string | null
  }
  // Day-off blocked because a duty is still open (mirrors guard-side #578).
  day_off_open_duty?: { id: string; submitted_at: string; shift: string | null }
  // Start filed minutes after the previous duty's End (lib/soundoff/sa-duty-timeline.ts).
  // The form asks once — a restart splits the day into two duties — and resubmits
  // with confirm_quick_restart=1. The guard-side twin is micro_shift (End too soon).
  quick_restart?: { id: string; submitted_at: string; shift: string | null; minutes: number }
  // Nothing says the open Start is this End's: the person is asked, and "yes" resubmits with expected_start_id = id.
  confirm_start?: { id: string; submitted_at: string }
  // Marks the "saved on an earlier day" refusal (#761): the offline replay handler checks again before believing it.
  late?: true
}

const LIST_PATH = '/dashboard/reports/securityassistant/soundoff'
// An End whose form named another Start than the open one: filing it would change that duty's paid hours.
const OPEN_START_CHANGED_MESSAGE = 'Your open Start of Duty changed since this page was opened, so this End of Duty was not saved. Please reload the page and file your End of Duty again.'
// A guard refusal whose open Start is no longer there when re-read (it was closed or removed in between).
// The edit page's hidden version (sa_soundoff_edit_version, read DB-side at load) is missing or no longer matches the row.
const EDIT_PAGE_STALE = 'This page is out of date — reload it and try again.'
const DUTY_CHANGED_MESSAGE = 'Your duty status changed — reload the page and try again.'

// authz-ok: self-scoped — saId comes from findEmployeeIdForUser(supabase, user.id); all writes keyed to it.
export async function submitSASoundoff(
  _prevState: SubmitSAResult,
  formData: FormData,
): Promise<SubmitSAResult> {
  // When a queued submit was saved, estimated once from the clock as the request arrived (null = filed online).
  const savedOffline = queuedSave(formData, Date.now())
  const supabase = await createClient()
  // Local JWT verification (requireUser) instead of a supabase.auth.getUser()
  // network round-trip — a role-gated field submission, exactly the class
  // lib/auth.ts documents as safe for local verification (only account edits /
  // impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null

  // Employee lookup + idempotency probe are independent reads — one parallel
  // round-trip instead of two sequential ones (SAs submit from field phones;
  // every serial ~40ms Supabase hop is felt). The employee record is looked up
  // regardless of employee_type — the user may have been promoted to SA via
  // profile.roles while their employees row is still 'guard' or 'supervisor'.
  // The idempotency probe (replayed/queued submits carry a client-minted UUID)
  // stays BEFORE dedup/open-session so a replay short-circuits cleanly.
  const [employeeLink, landed] = await Promise.all([
    findEmployeeIdForUserRead(supabase, user.id),
    clientSubmissionId
      ? supabase
          .from('sa_soundoffs').select('id').eq('client_submission_id', clientSubmissionId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])
  if (landed.data) {
    revalidatePath(LIST_PATH)
    redirect(`${LIST_PATH}?flash=sa_soundoff_submitted`)
  }
  // A Start / Day-Off queued on an earlier day is stopped (#761), but not while it may have landed: a failed lookup stays queued.
  const lateResult = (error: string): SubmitSAResult => (landed.error ? { ...ROLE_CHECK_RETRY } : { error, late: true })
  const tooLate = lateSendRefusal(savedOffline, formData.get('entry_type') as string | null, 'sa', Date.now())
  if (tooLate) return lateResult(tooLate)
  // A failed employees read is "could not verify" (retryable: retryAfter is the only result the offline replay handler keeps
  // queued), never "no employee linked" (#2096). After the replay short-circuit, so a landed submission stays a success.
  if (employeeLink.readFailed) return { ...ROLE_CHECK_RETRY }
  const saId = employeeLink.employeeId
  if (!saId) {
    return { error: 'No employee record linked to your account. Ask an admin to link your account.' }
  }
  const sa = { id: saId }

  // Rate limit: 75/hr per SA — the same limit and the same position in the flow
  // as the guard-side twin (submitGuardSoundoffImpl). Gated AFTER the
  // idempotency short-circuit above so an offline replay is always a no-op even
  // once the SA has hit the limit, and BEFORE the photo upload below so a
  // rejected submit doesn't waste storage. This action is registered as the
  // 'sa-soundoff' offline replay handler (lib/offline/register-handlers.ts), so
  // a phone regaining connectivity can drain a queue in one burst — which is
  // exactly the shape a per-user cap is for. The result carries retryAfter (as the guard twin's does) so the replay
  // handler keeps a rate-limited item queued instead of failing it for good; the form still shows only the readable `error`.
  const limit = await gate('soundoff_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) {
    const rl = rateLimitError(limit, 'soundoff_submit')
    return { error: rl.message, code: rl.error, retryAfter: rl.retryAfter }
  }

  // entry_type encodes both status and type
  const entryType = formData.get('entry_type') as string
  const status = entryType === 'day_off' ? 'day_off' : 'on_duty'
  const type   = entryType === 'day_off' ? 'day_off' : entryType   // 'start' | 'end' | 'day_off'
  const shift  = (formData.get('shift') as string) || null

  // The Start the End below is meant to close (as seen by the check), so a refused insert can tell "someone already
  // closed it" from "a reviewer removed it" (#1490).
  let seenStartAt: string | null = null
  let openStartId: string | null = null
  // Open-session enforcement: cannot start a new duty while a previous Start
  // has no matching End. End requires an open Start. Day-off is blocked while
  // a duty is open (mirrors the guard-side day-off guard, #578).
  if (type === 'start' || type === 'end' || type === 'day_off') {
    const { openStart, closingEnd, latestStart } = await findOpenSaStart(supabase, sa.id)
    seenStartAt = openStart?.submitted_at ?? null
    openStartId = openStart?.id ?? null
    // Is the latest Start the one this End belongs to (#761, #789)? When it is open and nothing says so, ask; never guess.
    const claim = type === 'end' && latestStart ? endClaim(formData, savedOffline, latestStart) : null
    if (openStart && claim === 'unclear') {
      // A failed replay lookup stays queued: this submission may already have landed.
      return landed.error ? { ...ROLE_CHECK_RETRY } : {
        confirm_start: { id: openStart.id, submitted_at: openStart.submitted_at },
        error: unclearEndMessage(openStart.submitted_at),
      }
    }
    // The form named the Start it was ending: never file it onto another one.
    if (openStart && claim === 'other') {
      return savedOffline ? lateResult(queuedEndNoStartMessage('sa')) : { error: OPEN_START_CHANGED_MESSAGE }
    }
    if (type === 'start' && openStart) {
      return {
        open_session: {
          id: openStart.id,
          submitted_at: openStart.submitted_at,
          shift: openStart.shift,
        },
      }
    }
    // Quick-restart confirm: JO Ruperto (2026-10-07) filed End then Start 25 s
    // apart trying to make the inspection form appear, which split his day.
    // One clock read for the gate and the reported minutes.
    const nowMs = Date.now()
    if (
      type === 'start' && !openStart && closingEnd &&
      formData.get('confirm_quick_restart') !== '1' &&
      isQuickRestart(closingEnd.submitted_at, nowMs)
    ) {
      return {
        quick_restart: {
          id: closingEnd.id,
          submitted_at: closingEnd.submitted_at,
          shift: closingEnd.shift,
          minutes: Math.max(0, minutesSinceStart(closingEnd.submitted_at, nowMs)),
        },
      }
    }
    if (type === 'end' && !openStart) {
      // Two reasons an End can be blocked. If the latest Start already has a
      // closing End, the SA's duty is ALREADY recorded — surface that specific
      // End (the common confusion: a successful End that looked missing on a
      // stale dashboard, so they try to refile). Only when there's truly no
      // Start at all do we fall back to the "file a Start first" message.
      // A queued End (#761): that closing End is THIS duty's only when the Start is proven, or the End was saved after the Start and
      // the closing End was filed after that. Otherwise this End's Start never arrived: not "already ended", and no new Start.
      const ownByTime = claim === 'by_time' && !!closingEnd && Date.parse(closingEnd.submitted_at) >= (savedOffline?.at ?? Infinity)
      if (closingEnd && (!savedOffline || claim === 'proven' || ownByTime)) {
        return {
          already_ended: {
            id: closingEnd.id,
            submitted_at: closingEnd.submitted_at,
            shift: closingEnd.shift,
          },
        }
      }
      return savedOffline ? lateResult(queuedEndNoStartMessage('sa')) : { error: 'No open Start of Duty to close. File a Start of Duty first.' }
    }
    if (type === 'day_off' && openStart) {
      // Same measurable refusal signal as the guard-side day-off guard (#578);
      // sa: true distinguishes the SA surface in the audit log.
      void logAuditEvent({
        action: AUDIT_ACTIONS.soundoff.day_off_blocked,
        resourceType: 'sa_soundoffs',
        metadata: { sa: true, open_start_id: openStart.id, open_start_at: openStart.submitted_at },
      }).catch(() => {})
      return { day_off_open_duty: openStart }
    }
  }

  // Duplicate detection: same SA + type + shift, within last 6h (or same
  // Manila date for day_off). DS+NS same day is fine — different shifts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dupe = await findDuplicateSASoundoff(supabase as any, sa.id, type, shift)
  if (dupe) return { duplicate: dupe }

  const lat = formData.get('latitude') as string
  const lng = formData.get('longitude') as string
  const cities = formData.getAll('cities') as string[]

  // Resolve photo — eager uploader sends a public URL in photo_url; fall back
  // to a server-side File upload for legacy callers (also produces a public URL).
  let photoUrl: string | null = (formData.get('photo_url') as string)?.trim() || null
  if (!photoUrl) {
    const photoFile = formData.get('photo') as File | null
    if (photoFile && photoFile.size > 0) {
      const ext = safeExtension(photoFile, 'jpg')
      const path = `soundoffs/${sa.id}/${Date.now()}.${ext}`
      const { error: uploadError } = await supabase.storage
        .from('photos')
        .upload(path, photoFile, { contentType: photoFile.type || 'image/jpeg' })
      if (uploadError) return { error: `Photo upload failed: ${uploadError.message}` }
      photoUrl = supabase.storage.from('photos').getPublicUrl(path).data.publicUrl
    }
  }
  if (status === 'on_duty' && !photoUrl) {
    return { error: 'A photo is required for Start/End of Duty submissions.' }
  }

  // Midnight can pass after the check at the top (#761): a queued Start / Day-Off is judged again and filed at that same instant, not
  // at the database's later one. The database accepts a time within 60 s of its own.
  const writeMs = Date.now()
  const lateNow = lateSendRefusal(savedOffline, entryType, 'sa', writeMs)
  if (lateNow) return lateResult(lateNow)

  let insert = supabase.from('sa_soundoffs').insert({
    sa_id:                  sa.id,
    submitted_by:           user.id,
    status,
    type,
    shift:                  shift,
    latitude:               lat ? Number(lat) : null,
    longitude:              lng ? Number(lng) : null,
    photo_url:              photoUrl,
    cities:                 cities.length > 0 ? cities : null,
    client_submission_id:   clientSubmissionId,
    ...(savedOffline && type !== 'end' && { submitted_at: new Date(writeMs).toISOString() }),
  } as never)
  // The End names the Start the checks above judged it against; the insert trigger refuses it (sa_end_start_changed, under the per-SA lock) when another Start is the latest one by then.
  if (type === 'end' && openStartId) insert = insert.setHeader('x-ew-expected-start', openStartId)
  const { error } = await insert

  if (error) {
    // The stamp above waited too long to reach the database: nothing was written, and the retry takes a fresh one.
    if (isSoundoffFilingTimeRefused(error)) return { error: failedText('Submit'), retryAfter: 30 }
    if (isDuplicateClientSubmission(error)) {
      revalidatePath(LIST_PATH)
      redirect(`${LIST_PATH}?flash=sa_soundoff_submitted`)
    }
    // A second day-off for this Manila day that slipped past the check above.
    if (isOneDayOffViolation(error)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existing = await findDuplicateSASoundoff(supabase as any, sa.id, type, shift)
      return existing ? { duplicate: existing } : { error: ONE_DAY_OFF_MESSAGE }
    }
    // The End was refused by the insert trigger (#1490): under the per-SA lock the open Start was gone. It runs BEFORE the
    // unique index, so a concurrent duplicate of THIS submission (double tap, offline replay overlapping a live resend)
    // lands here instead of on the 23505 above. Three outcomes, in order: this submission already saved -> success;
    // another End closed the Start we saw -> already_ended; otherwise a reviewer changed the Start -> fixed reload text.
    //
    // The settled-period guards (migration 20261020100001) refuse under the same lock, so they share that order: FIRST re-probe
    // this submission's client_submission_id (a replay that already saved, then a Submit settled the period, is a success and
    // must never read as a refusal [RC5, C6]); only a miss maps to the refusal copy. Nothing below logs the create audit.
    const guard = parseSoundoffGuardError(error)
    if (guard) {
      if (clientSubmissionId) {
        const { data: saved } = await supabase
          .from('sa_soundoffs').select('id').eq('client_submission_id', clientSubmissionId).maybeSingle()
        if (saved) {
          revalidatePath(LIST_PATH)
          redirect(`${LIST_PATH}?flash=sa_soundoff_submitted`)
        }
      }
    }
    if (guard?.kind === 'settled') {
      // Constant text only (h14). An End refused here leaves its Start open, so say that new duties are blocked [F6].
      console.error('[soundoff] SA sound-off refused: its day is in a submitted payroll period')
      return { error: type === 'end' ? ownSettledEndMessage(guard.periodCode) : ownSettledPeriodMessage(guard.periodCode) }
    }
    if (guard?.kind === 'start_already_open') {
      const { openStart: nowOpen } = await findOpenSaStart(supabase, sa.id)
      return nowOpen
        ? { open_session: { id: nowOpen.id, submitted_at: nowOpen.submitted_at, shift: nowOpen.shift } }
        : { error: DUTY_CHANGED_MESSAGE }
    }
    if (guard?.kind === 'day_off_open_start') {
      const { openStart: nowOpen } = await findOpenSaStart(supabase, sa.id)
      if (!nowOpen) return { error: DUTY_CHANGED_MESSAGE }
      void logAuditEvent({
        action: AUDIT_ACTIONS.soundoff.day_off_blocked,
        resourceType: 'sa_soundoffs',
        metadata: { sa: true, open_start_id: nowOpen.id, open_start_at: nowOpen.submitted_at },
      }).catch(() => {})
      return { day_off_open_duty: nowOpen }
    }
    if (isEndStartChanged(error)) {
      // Counted only now: a benign duplicate of THIS submission returned above and is not a reviewer race. Constant text only (h14).
      console.error('[soundoff] SA End refused: its open Start changed')
      const { closingEnd: nowClosedBy } = await findOpenSaStart(supabase, sa.id)
      // Compare instants, not strings: stored timestamps can carry different offsets (+00:00 / Z / +08:00).
      if (nowClosedBy && seenStartAt && Date.parse(nowClosedBy.submitted_at) > Date.parse(seenStartAt)) {
        return { already_ended: { id: nowClosedBy.id, submitted_at: nowClosedBy.submitted_at, shift: nowClosedBy.shift } }
      }
      return { error: END_START_CHANGED_MESSAGE }
    }
    // Anything else: a deliberate business-rule raise (P0001 / EWT / SG) keeps its text, every other DB error becomes the fixed sentence (rule S).
    return { error: userFacingDbError(error, failedText('Submit')) }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.create,
    resourceType: 'sa_soundoffs',
    metadata: { type, shift, status, sa: true },
  }).catch(() => {})

  redirect('/dashboard/reports/securityassistant/soundoff?flash=sa_soundoff_submitted')
}

// authz-ok: own-record-or-admin — the SA's own record (primary or linked login, service-role lookup, fail closed) or the admin tier with reports-sa edit; the write is the service-role RPC edit_sa_soundoff_guarded, which re-derives who the actor is under the per-SA lock.
export async function updateSASoundoff(
  _prevState: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const id = formData.get('id') as string
  if (!id) return { error: 'Missing sound-off id.' }

  // Load (RLS-scoped read) + authorize
  const { data: record } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_by, status, sa_id, type, submitted_at, shift, cities')
    .eq('id', id)
    .is('deleted_at', null)
    .single<{ id: string; submitted_by: string; status: string; sa_id: string; type: string; submitted_at: string; shift: string | null; cities: string[] | null }>()
  if (!record) return { error: 'Sound-off not found.' }

  const { data: profile } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .single<{ roles: string[]; status: string }>()
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profile))

  // Every write below goes through the service role (D-b revokes the session UPDATE), so nothing but this action's own gates stands
  // between a caller and the row. Fail closed on anything unreadable: a record we cannot place in a payroll window is never edited.
  if (!hasAdminClient() || !record.sa_id || !record.submitted_at) return { error: SUBMITTED_WINDOW_UNKNOWN }
  const admin = createAdminClient()
  // The SA's own record is any employee row the login is (primary user_id OR a linked alias) [C7]; the RPC re-derives the same fact under the lock.
  const own = await loadOwnEmployeeIds(admin, user.id)
  if (!own.ok) return { error: OWN_LOOKUP_ERROR }
  if (!own.ids.has(record.sa_id)) {
    if (!isAdmin) return { error: 'You do not have permission to edit this sound-off.' }
    const gate = await requireAdminSectionEdit('reports-sa', 'edit sound-offs')
    if (!gate.ok) return { error: gate.error }
  }

  // Editable fields. Note: submitted_at, sa_id, submitted_by, photo,
  // latitude/longitude stay locked (provenance / field-captured data).
  const entryType = (formData.get('entry_type') as string) || ''
  if (!['start', 'end', 'day_off'].includes(entryType)) {
    return { error: 'Invalid type.' }
  }
  const version = (formData.get('version') as string | null) || null
  if (!version) return { error: EDIT_PAGE_STALE }

  const newStatus = entryType === 'day_off' ? 'day_off' : 'on_duty'
  const newType = entryType as 'start' | 'end' | 'day_off'
  const rawShift = (formData.get('shift') as string) || null
  const newShift = entryType === 'day_off' || (rawShift !== 'DS' && rawShift !== 'NS') ? null : rawShift
  const cities = formData.getAll('cities') as string[]
  const newCities = entryType === 'day_off' ? null : (cities.length > 0 ? cities : null)

  // G3: the duty engine judges the change on the SAME canonical read the locked RPC then pins by fingerprint. A change that would leave an
  // open Start, an End with no Start, a split duty or a Day-Off over an open duty is refused with copy naming it (this replaces the old
  // day-off-over-open-start probe; converting the open Start itself into a Day-Off stays allowed: the engine sees the Start go).
  const prepared = await prepareGuardedChange(admin, {
    saId: record.sa_id,
    change: { kind: 'edit', soundoffId: id, patch: { type: newType, status: newStatus, shift: newShift, cities: newCities ?? [] } },
    named: [{ id, sa_id: record.sa_id, submitted_at: record.submitted_at, type: record.type as SoundoffRow['type'], status: record.status as SoundoffRow['status'], shift: record.shift as SoundoffRow['shift'], deleted_at: null }],
    nowIso: new Date().toISOString(),
  })
  if (!prepared.ok) {
    if (prepared.reason === 'engine' && prepared.kinds?.includes('day_off_over_open_duty')) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.soundoff.day_off_blocked,
        resourceType: 'sa_soundoffs',
        resourceId: id,
        metadata: { sa: true, edit: true },
      }).catch(() => {})
    }
    return { error: prepared.error }
  }

  const out = await commitGuardedEdit(admin, {
    actorId: user.id, soundoffId: id, expectedVersion: version, expectedFingerprint: prepared.fingerprint, ts: prepared.ts,
    status: newStatus, type: newType, shift: newShift as 'DS' | 'NS' | null, cities: newCities,
    // Picks the SA's own refusal copy (Withdraw submission) over the reviewer copy an admin editing someone else's record gets.
    ownRecord: own.ids.has(record.sa_id),
  })
  if (!out.ok) return { error: out.message }

  // Diff against what was STORED: the option-list trigger canonicalises city
  // aliases on write, so the submitted cities can differ from the saved ones.
  const stored = (out.images?.after ?? null) as { status?: string; type?: string; shift?: string | null; cities?: string[] | null } | null
  const after = {
    status: stored?.status ?? newStatus,
    type: stored?.type ?? newType,
    shift: stored && 'shift' in stored ? (stored.shift ?? null) : newShift,
    cities: stored && 'cities' in stored ? (stored.cities ?? null) : newCities,
  }
  const changes = diffFields(
    { status: record.status, type: record.type, shift: record.shift, cities: record.cities },
    after,
    ['status', 'type', 'shift', 'cities'],
  )
  void logAuditEvent({
    action: AUDIT_ACTIONS.soundoff.edit,
    resourceType: 'sa_soundoffs',
    resourceId: id,
    // A real diff: which fields changed, and from what to what (duty type, shift
    // and work cities — no personal data). It used to list all four fields on
    // every save, so a run of edits could not be reconstructed (2026-10-07).
    metadata: {
      sa: true,
      changed: changes.map((c) => c.field),
      before: Object.fromEntries(changes.map((c) => [c.field, c.before])),
      after: Object.fromEntries(changes.map((c) => [c.field, c.after])),
    },
  }).catch(() => {})

  revalidatePath('/dashboard/reports/securityassistant/soundoff')
  redirect(`/dashboard/reports/securityassistant/soundoff/${id}?flash=saved`)
}

// authz-ok: delegates — calls softDeleteSoundoffs → softDeleteOwned in app/dashboard/admin/reports-trash/actions.ts, which filters to `isAdmin || ownerById.get(id) === user.id` before writing.
export async function deleteSASoundoff(id: string, redirectTo?: string): Promise<void> {
  // Soft-delete -> Trash. Authz (admin or the SA who filed it) + the actual
  // write live in softDeleteSoundoffs (service-role after the gate). Storage
  // cleanup is deferred to a super-admin Permanent Purge.
  const res = await softDeleteSoundoffs([id])
  // A refusal the SA can act on is shown on the sound-off page, never thrown
  // (Next redacts thrown server-action messages in production).
  if (!res.ok && (res.code === 'payroll_submitted' || res.code === 'payroll_unknown' || res.code === 'trash_failed' || res.code === 'would_break_duty')) {
    // An admin's refusal carries the settled period codes (4a's copy, which the page renders from this param).
    const periods = res.code === 'payroll_submitted' && res.periods && res.periods.length > 0 ? `&periods=${encodeURIComponent(res.periods.join(','))}` : ''
    // The duty engine refused the Trash (it would leave a duty incomplete): the page words it from these anomaly kinds.
    const kinds = res.code === 'would_break_duty' && res.kinds && res.kinds.length > 0 ? `&kinds=${encodeURIComponent(res.kinds.join(','))}` : ''
    redirect(`/dashboard/reports/securityassistant/soundoff/${id}?blocked=${res.code}${periods}${kinds}`)
  }
  if (!res.ok) throw new Error(res.error)
  if (res.count === 0) throw new Error('You do not have permission to delete this sound-off.')
  revalidatePath('/dashboard/reports/securityassistant/soundoff')
  redirect(redirectTo ?? '/dashboard/reports/securityassistant/soundoff?flash=deleted')
}

// authz-ok: self-scoped — saId from findEmployeeIdForUser; every query `.eq('sa_id', saId)`; returns only a count.
export async function checkCurrentDutyInspections(): Promise<number> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return 0

  const saId = await findEmployeeIdForUser(supabase, user.id)
  if (!saId) return 0

  // Find the most recent Start of Duty for this SA
  const { data: lastStart } = await supabase
    .from('sa_soundoffs')
    .select('submitted_at')
    .eq('sa_id', saId)
    .eq('type', 'start')
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(1)
    .single()

  if (!lastStart) return 0

  // Count inspections submitted since that start — sum across both per-client
  // SP inspection tables (McDo + Planet Sports).
  const since = (lastStart as { submitted_at: string }).submitted_at
  const [{ count: mcdoCount }, { count: psCount }] = await Promise.all([
    supabase.from('sa_inspections_sp')
      .select('id', { count: 'exact', head: true })
      .eq('sa_id', saId)
      .gte('submitted_at', since)
      .is('deleted_at', null),
    supabase.from('sa_inspections_planet_sports_sp')
      .select('id', { count: 'exact', head: true })
      .eq('sa_id', saId)
      .gte('submitted_at', since)
      .is('deleted_at', null),
  ])

  return (mcdoCount ?? 0) + (psCount ?? 0)
}

export type MergeSplitDutyResult = { ok: true; merged: number } | { ok?: false; error: string }

const MERGE_TIMELINE_DAYS = { daysBack: 2, daysAhead: 2 }
const MERGE_READ_FAILED = "Could not read this SA's sound-offs. Please try again."
const MERGE_UNAVAILABLE = 'Merging duties is unavailable right now — try again later.'
const MERGE_CHANGED = "This SA's sound-offs changed — reload and try again."
const MERGE_UNCONFIRMED = "Couldn't confirm the merge — reload and check the duty before trying again."

type MergeAdmin = ReturnType<typeof createAdminClient>
type StartRow = { id: string; sa_id: string; type: string; submitted_at: string }
type MergePrep =
  | { ok: false; error: string }
  | {
      ok: true
      row: StartRow
      plan: Extract<ReturnType<typeof planDutyMerge>, { ok: true }>
      instants: string[]
      windows: SaWindow[]
      fingerprint: string
    }

/** Stages 1 and 2 of the merge: every read is strict (a failed read is an error, never "nothing there") and nothing is written. */
async function prepareMerge(admin: MergeAdmin, actorId: string, startId: string): Promise<MergePrep> {
  // authz: the section gate ran in the caller; this is the own-record half, keyed on the START ROW's sa_id.
  let startRes: { data: unknown; error: { code?: string } | null }
  try {
    startRes = await Promise.resolve(admin.from('sa_soundoffs').select('id, sa_id, type, submitted_at').eq('id', startId).is('deleted_at', null).maybeSingle())
  } catch (error) {
    console.error('[soundoff/merge-split-duty] start read threw', { error })
    return { ok: false, error: MERGE_READ_FAILED }
  }
  if (startRes.error) {
    console.error('[soundoff/merge-split-duty] start read failed', { code: startRes.error.code, error: startRes.error })
    return { ok: false, error: MERGE_READ_FAILED }
  }
  const row = startRes.data as StartRow | null
  if (!row || row.type !== 'start') return { ok: false, error: 'That Start of Duty no longer exists.' }

  // Never your own record (alias-aware, fail closed): the RPC refuses own_record too.
  const own = await assertNotOwnRecord({ actorId, admin }, row.sa_id)
  if (!own.ok) return { ok: false, error: own.error }

  // Stage 1: the live +-2 day timeline decides the plan.
  const timeline = await loadSaTimelineAround(admin, row.sa_id, row.submitted_at, MERGE_TIMELINE_DAYS)
  if (!timeline.ok) return { ok: false, error: MERGE_READ_FAILED }
  const plan = planDutyMerge(timeline.rows, row.id)
  if (!plan.ok) return { ok: false, error: plan.reason }
  const instants = mergeInstants(plan, timeline.rows)

  // Stage 2: periods -> windows -> ONE canonical row set (deleted rows included); the plan is re-derived from it.
  const periods = await readSaPeriods(admin)
  if (!periods.ok) return { ok: false, error: MERGE_READ_FAILED }
  const windows = affectedWindows(periods.periods, instants)
  // A duty outside every seeded payroll period still merges: with no window there is no canonical set to read, and
  // migration C treats the empty set safely (fingerprint = sha256(''), nothing to be settled, ids/live check still runs).
  let all: SoundoffRow[] = []
  if (windows.length > 0) {
    try {
      all = await loadCanonicalRows(admin, row.sa_id, windows)
    } catch (error) {
      console.error('[soundoff/merge-split-duty] window read failed', { error })
      return { ok: false, error: MERGE_READ_FAILED }
    }
  }
  if (windows.length === 0) return { ok: true, row, plan, instants, windows, fingerprint: soundoffFingerprint([]) }
  const replan = planDutyMerge(timelineWithin(engineSoundoffs(all), row.submitted_at, MERGE_TIMELINE_DAYS), row.id)
  if (!replan.ok || !samePlan(plan, replan)) return { ok: false, error: MERGE_CHANGED }
  return { ok: true, row, plan, instants, windows, fingerprint: soundoffFingerprint(all) }
}

type OkPlan = Extract<ReturnType<typeof planDutyMerge>, { ok: true }>
const samePlan = (a: OkPlan, b: OkPlan) =>
  a.deleteIds.join(',') === b.deleteIds.join(',')
  && a.previousStart.id === b.previousStart.id
  && (a.previousEnd?.id ?? null) === (b.previousEnd?.id ?? null)
  && (a.mergedEnd?.id ?? null) === (b.mergedEnd?.id ?? null)

/** The user-facing text for a refused guarded Trash (the RPC is all-or-nothing: nothing was written). */
function refusedMessage(out: Extract<CommitOutcome, { ok: false }>): string {
  switch (out.code) {
    case 'submitted_window': {
      const where = out.periods && out.periods.length > 0 ? `payroll period ${out.periods.join(', ')}` : 'a payroll period'
      return `This duty is in ${where}, which is already submitted — send the period back first, then merge.`
    }
    case 'conflict': return 'Sound-offs changed — reload and try again.'
    case 'own_record': return OWN_RECORD_CORRECTION_ERROR
    case 'forbidden': return 'Only an active admin can merge duties.'
    case 'invalid': return 'Those sound-offs can no longer be merged — reload and check the duty.'
    default: return MERGE_UNCONFIRMED
  }
}

/**
 * Admin fix for a duty split in two (JO Ruperto, 2026-10-07: End then Start 25 s
 * apart). Trashes the second Start — and the End between the two duties, if
 * any — so the earlier Start pairs with the later End. The plan is rebuilt from
 * the live timeline here; nothing the client sends but the Start's id is trusted.
 *
 * The write is the guarded RPC trash_sa_soundoffs_guarded (all-or-nothing, under the per-SA lock): it refuses
 * ANY period that is already submitted — admins included — and an admin acting on their own record. The old
 * softDeleteSoundoffs path let an admin trash inside a settled period, so it is no longer called here.
 * Trashed rows are restorable from Reports Trash (super-admin).
 */
export async function mergeSplitSaDuty(startId: string): Promise<MergeSplitDutyResult> {
  // Admin tier + the 'reports-sa' classification axis (the SA Sound-off page's
  // section) — same pairing as the other SA-report admin writes.
  const gateRes = await requireAdminSectionEdit('reports-sa', 'merge duties')
  if (!gateRes.ok) return { error: gateRes.error }
  if (typeof startId !== 'string' || !startId) return { error: 'Missing Start of Duty.' }
  if (!hasAdminClient()) return { error: MERGE_UNAVAILABLE }
  const actorId = gateRes.access.userId
  const admin = createAdminClient()

  let prep: MergePrep
  try {
    prep = await prepareMerge(admin, actorId, startId)
  } catch (error) {
    console.error('[soundoff/merge-split-duty] prepare threw', { error })
    return { error: MERGE_READ_FAILED }
  }
  if (!prep.ok) return { error: prep.error }
  const { row, plan, instants, windows, fingerprint } = prep

  const attemptStart = new Date().toISOString() // a lost-reply re-read only counts trashes made at or after this
  const out = await commitGuardedTrash(admin, {
    actorId, saId: row.sa_id, ids: plan.deleteIds, ts: instants, expectedFingerprint: fingerprint, reason: 'merge split duty',
  })
  if (out.ok) return finishMerge(admin, prep, { trashed: out.count ?? plan.deleteIds.length, windows: out.windows })
  if (out.code !== 'unavailable') return { error: refusedMessage(out) }

  // AMBIGUOUS: the reply may have been lost after the RPC committed. Re-read the rows strictly; only a commit by THIS actor counts.
  const state = await trashedByActor(admin, plan.deleteIds, actorId, attemptStart)
  if (state === 'done') {
    return finishMerge(admin, prep, { trashed: plan.deleteIds.length, windows: windows.map((w) => ({ start: w.startDate, end: w.endDate })), reconciled: true })
  }
  revalidatePath(LIST_PATH)
  return { error: MERGE_UNCONFIRMED }
}

/** After a committed merge: the read-back check (fresh canonical read; the live timeline when no window applies), the audit row, the revalidate. */
async function finishMerge(
  admin: MergeAdmin,
  prep: Extract<MergePrep, { ok: true }>,
  done: { trashed: number; windows: { start: string; end: string }[]; reconciled?: boolean },
): Promise<MergeSplitDutyResult> {
  const { row, plan, windows, fingerprint } = prep
  // Read-back check. The plan and the Trash write are separate statements, so a change landing in between (another
  // admin trashing the earlier Start, the SA filing a sound-off) could leave a different pairing than planned.
  // Confirm the earlier Start now closes with the planned End; if not, say so instead of reporting success (the
  // trashed rows stay restorable from Reports Trash). A failed read is NOT verified.
  let verified = false
  try {
    let fresh: TimelineEntry[]
    if (windows.length === 0) {
      // no window to read canonically: the live +-2 day timeline is the read-back
      const tl = await loadSaTimelineAround(admin, row.sa_id, row.submitted_at, MERGE_TIMELINE_DAYS)
      if (!tl.ok) throw new Error('timeline read failed')
      fresh = tl.rows
    } else {
      fresh = timelineWithin(engineSoundoffs(await loadCanonicalRows(admin, row.sa_id, windows)), row.submitted_at, MERGE_TIMELINE_DAYS)
    }
    const pairedEnd = pairStartsToEnds(fresh).get(plan.previousStart.id)
    verified = pairedEnd !== undefined && (pairedEnd?.id ?? null) === (plan.mergedEnd?.id ?? null)
  } catch (error) {
    console.error('[soundoff/merge-split-duty] read-back failed', { error })
  }

  // logAuditEvent reads the insert's .error itself (and never throws); awaited so the row exists before we answer.
  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_soundoff.merge_split_duty,
    resourceType: 'sa_soundoff',
    resourceId: row.id,
    metadata: {
      sa_id: row.sa_id,
      trashed_ids: plan.deleteIds,
      trashed: done.trashed,
      previous_start_id: plan.previousStart.id,
      merged_end_id: plan.mergedEnd?.id ?? null,
      verified,
      windows: done.windows,
      fingerprint,
      ...(done.reconciled ? { reconciled: true } : {}),
    },
  })

  revalidatePath(LIST_PATH)
  if (!verified) {
    return { error: 'The sound-offs moved to Trash, but this SA\'s duties changed at the same time — check the duty and restore from Reports Trash if needed.' }
  }
  return { ok: true, merged: done.trashed }
}
