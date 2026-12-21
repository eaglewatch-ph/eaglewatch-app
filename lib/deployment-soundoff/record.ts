'use server'

// lib/deployment-soundoff/record.ts
//
// THE single shared write path for Arrival Sound-off capture, used by all three
// entry points (guard verified self-file, supervisor relayed, admin relayed).
//
// SECURITY POSTURE: deployment_soundoffs has RLS enabled with ZERO policies
// (default-deny — see migration 20260601120000). Therefore these actions go
// through the service-role admin client (which bypasses RLS) and enforce
// authorization IN CODE below. This mirrors lib/audit-log.ts, which writes to
// the default-deny audit_log via the admin client. The session client is used
// ONLY to identify the caller; never to read/write deployment_soundoffs.

import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { findEmployeeIdForUserRead } from '@/lib/auth'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'
import { throwSignedOut } from '@/lib/auth/signed-out'
import { getAccessibleDetachmentScope } from '@/lib/dtr-scope'
import { isArrivalSoundoffEnabledForDetachment } from '@/lib/deployment-soundoff/enabled'
import { ARRIVAL_OBLIGATION_STATUSES } from '@/lib/deployment-soundoff/arrival-status'
import { SYSTEM_FILED_ARRIVAL_REFUSAL, isSystemFiledAo } from '@/lib/movements/system-filed'
import { resolveRoleAndMethod } from '@/lib/deployment-soundoff/record-auth'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { arrivalRecordedBy, type AlreadyRecordedArrival } from '@/lib/deployment-soundoff/already-recorded'

// `alreadyRecorded`: the AO already had a live arrival, so nothing was inserted
// (one live arrival per AO — see findLiveArrival). Still ok: the arrival IS on
// record; callers word it with alreadyRecordedMessage().
type ActionResult =
  | { ok: true; data: { id: string; alreadyRecorded?: AlreadyRecordedArrival } }
  // retryAfter marks a retryable refusal, a "could not verify" result (a failed read) or a rate limit (`code: 'rate_limit_exceeded'`):
  // the offline replay keeps the item queued instead of failing it for good.
  | { ok?: false; error: string; code?: string; retryAfter?: number }

// Revalidation: any revalidatePath in an action makes its response carry a full
// render of the route the caller is standing on, and every UI caller already
// router.refresh()es on success — doing both renders the page twice per click
// (CLAUDE.md, revalidatePath() trap). So the bulk and void actions never
// revalidate, and recordDeploymentSoundoff revalidates only when the caller does
// not refresh: the offline replay (guard-arrival in lib/offline/register-handlers.ts)
// runs from the dashboard layout with no router, and this is its only refresh.
// A NEW caller either refreshes itself and passes revalidate: false, or relies
// on the default.
const REVALIDATE_PATHS = [
  '/dashboard/admin/deployment/guard-movement',
  '/dashboard/admin/deployment/arrival-soundoffs',
  '/dashboard/supervisors-portal/roster',
  '/dashboard/reports/guard',
] as const

function revalidateArrivalPages(input: { revalidate?: boolean }) {
  if (input.revalidate === false) return
  for (const p of REVALIDATE_PATHS) revalidatePath(p)
}


/**
 * Per-user cap on arrival sound-off writes.
 *
 * This file is a registered OFFLINE REPLAY handler ('guard-arrival' in
 * lib/offline/register-handlers.ts): every report is filed from a phone in the
 * field AND replayed in a burst when the device reconnects, which is precisely
 * the shape a per-user cap exists for. It was invisible to
 * __tests__/rate-limit-enforcement.test.ts because that scan globbed
 * actions.ts / *-actions.ts / *-action.ts only, and "record.ts" matches none of
 * them — the file's own header in that test already named this as the cost of
 * the blind spot.
 *
 * Returns a result to hand straight back to the caller, or null when allowed.
 */
async function gateSoundoffWrite(
  name: 'soundoff_submit' | 'soundoff_bulk_confirm',
  signedOutThrows = false,
): Promise<{ error: string; code: string; retryAfter: number } | null> {
  const session = await createClient()
  const { data: { user } } = await session.auth.getUser()
  // The offline Arrival form asks for a signed-out THROW (see RecordSoundoffInput.signedOutThrows).
  if (!user && signedOutThrows) throwSignedOut()
  // Not signed in: let the action's own check produce the message, so the
  // wording stays in one place.
  if (!user) return null
  const limit = await gate(name, `user:${user.id}`, {
    userId: user.id,
    resourceType: 'deployment_soundoffs',
  })
  if (!limit.allowed) {
    // code + retryAfter: the offline replay keeps a rate-limited arrival queued and holds the rest of its backlog (#304); the form shows only `error`.
    const refused = rateLimitError(limit, name)
    return { error: refused.message, code: refused.error, retryAfter: refused.retryAfter }
  }
  return null
}

/**
 * Deployment section EDIT for an ADMIN-TIER writer (#3064): the layout only requires view, so a view-only admin would otherwise
 * record or void. requireSectionEdit passes every non-admin through (the supervisor / guard / recorder paths authorize them), and
 * answers a failed profile read with its retry, which is handed on as is so the offline replay keeps the item; a THROWN restriction
 * read (readRestrictions) is the same "could not verify", so it answers the retry too while the write stays refused.
 * Returns the refusal to hand straight back, or null when allowed.
 */
async function denyWithoutDeploymentEdit(): Promise<{ error: string; retryAfter?: number } | null> {
  let edit: Awaited<ReturnType<typeof requireSectionEdit>>
  try {
    edit = await requireSectionEdit('deployment')
  } catch {
    return { ...ROLE_CHECK_RETRY }
  }
  if (edit.ok) return null
  const { error, retryAfter } = edit
  return retryAfter === undefined ? { error } : { error, retryAfter }
}

/**
 * The AO's live (non-voided) arrival, if any. An AO holds at most one — the
 * unique partial index deployment_soundoffs_one_live_per_movement enforces it
 * — so a second submission (stale page, guard + supervisor at once) answers
 * "already recorded" instead of inserting a row nobody can see or void. No
 * ordering: with the index there is nothing to pick between.
 */
async function findLiveArrival(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  movementId: string,
  viewerUserId: string,
): Promise<{ id: string; alreadyRecorded: AlreadyRecordedArrival } | null> {
  const { data } = await admin
    .from('deployment_soundoffs')
    .select('id, sounded_off_at, recorded_by, recorded_by_role')
    .eq('movement_id', movementId)
    .is('voided_at', null)
    .maybeSingle()
  if (!data) return null
  return {
    id: data.id,
    alreadyRecorded: {
      soundedOffAt: data.sounded_off_at,
      recordedBy: arrivalRecordedBy(data, viewerUserId),
    },
  }
}

type RecordSoundoffInput = {
  movementId: string
  soundedOffAt?: string
  latitude?: number | null
  longitude?: number | null
  photoUrl?: string | null
  note?: string | null
  channel?: 'in_app' | 'email' | 'sms'
  clientSubmissionId?: string | null
  // Default true. Pass false when the caller router.refresh()es on success.
  revalidate?: boolean
  // Default false: no signed-in user comes back as { error: 'Not signed in.' } from here. (In the browser the middleware's
  // 401 usually answers a session-less call first; the admin/supervisor modals show the signed-out note for that rejection.)
  // The offline Arrival form (and its queued replay) pass true: it must get a thrown signed-out Error instead, so the form
  // stays mounted and the queue keeps the item until the guard signs in again (#2053). Never a redirect (#2034).
  signedOutThrows?: boolean
}

export async function recordDeploymentSoundoff(input: RecordSoundoffInput): Promise<ActionResult> {
  const denied = await gateSoundoffWrite('soundoff_submit', input.signedOutThrows === true)
  if (denied) return denied
  return recordOne(input)
}

// Private core. The bulk path below loops THIS, not the exported action, so a
// 100-row bulk relay consumes ONE soundoff_bulk_confirm unit rather than 100
// soundoff_submit units (the accounting training_bulk_nudge established).
// adminEditChecked: the bulk caller already ran the Deployment-edit gate once for the whole call.
async function recordOne(input: RecordSoundoffInput, adminEditChecked = false): Promise<ActionResult> {
  const session = await createClient()
  const { data: { user } } = await session.auth.getUser()
  if (!user) {
    // The gate above saw a user; this is a SECOND getUser(), so the session can be gone by now (revoked, or an auth-service blip).
    // A signedOutThrows caller must get the thrown Error here too, or its queued replay files a permanent failure (#2053).
    if (input.signedOutThrows) throwSignedOut()
    return { error: 'Not signed in.' }
  }

  const admin = createAdminClient()

  // Idempotency (PWA PR3b): a replayed arrival carries a client-minted UUID. If
  // we already recorded this exact submission, return its success NOW — before
  // the AO-still-open gate — so a replay after the AO was closed is still a
  // benign no-op (the report exists) rather than a surfaced failure.
  if (input.clientSubmissionId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prior } = await (admin as any)
      .from('deployment_soundoffs')
      .select('id')
      .eq('client_submission_id', input.clientSubmissionId)
      .maybeSingle()
    // A replay of a save that landed but whose response was lost: this is the
    // replay's only chance to show it, so revalidate like a fresh insert.
    if (prior) {
      revalidateArrivalPages(input)
      return { ok: true, data: { id: prior.id } }
    }
  }

  // Load the AO (admin client — deployment_soundoffs + cross-table reads bypass RLS).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: ao } = await (admin as any)
    .from('guard_movement_reports')
    .select('id, guard_id, detachment_id, review_status, movement_type, submitted_by')
    .eq('id', input.movementId)
    .maybeSingle()
  if (!ao) return { error: 'Assignment order not found.' }
  if (ao.movement_type !== 'assignment_order') {
    return { error: 'Arrival sound-off only applies to assignment orders.' }
  }
  // A system-filed AO (roster import / stale-leave sweep) is bookkeeping with no AO
  // paperwork: no arrival is owed, so none is accepted (same rule the obligations read applies).
  if (isSystemFiledAo(ao)) return { error: SYSTEM_FILED_ARRIVAL_REFUSAL }
  if (!(ARRIVAL_OBLIGATION_STATUSES as readonly string[]).includes(ao.review_status)) {
    return { error: 'This assignment order is not active.' }
  }

  // Gate: kill-switch + per-detachment flag + terminated guardrail.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det } = await (admin as any)
    .from('detachments')
    .select('is_arrival_soundoff_enabled, status')
    .eq('id', ao.detachment_id)
    .maybeSingle()
  if (det?.status === 'terminated') {
    return { error: 'This detachment has been terminated and can no longer receive arrival sound-offs.' }
  }
  if (!isArrivalSoundoffEnabledForDetachment(det?.is_arrival_soundoff_enabled)) {
    return { error: 'Arrival sound-off is not enabled for this detachment.' }
  }

  // Identify the caller (roles + employee id), then derive role/method server-side.
  const { data: profile, error: profileErr } = await session
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle<{ roles: string[]; status: string }>()
  // A failed profile read is no roles known, not an empty role set: retryable like the employee-link read below (#2196).
  if (profileErr) return { ...ROLE_CHECK_RETRY }
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)

  // A failed employees read is "could not verify" (retryable), never "not authorized" (a permanent failure of a queued
  // arrival); it comes after the replay short-circuit above, so an arrival that already landed stays a success (#2096).
  const callerLink = await findEmployeeIdForUserRead(admin, user.id)
  if (callerLink.readFailed) return { ...ROLE_CHECK_RETRY }
  const callerEmployeeId = callerLink.employeeId

  // The guard's own arrival is authorized by the guard path (resolveRoleAndMethod lets it win over an admin role), not by the admin
  // path this gate protects, so an admin-tier account filing its OWN arrival is never held to Deployment edit (and the offline replay,
  // which only carries own arrivals, never reaches the access read).
  if (isAdmin && !adminEditChecked && !(callerEmployeeId && callerEmployeeId === ao.guard_id)) {
    const refused = await denyWithoutDeploymentEdit()
    if (refused) return refused
  }

  let supervisesDetachment = false
  // The guard's own arrival resolves as verified whatever the scope says, so it never needs the scope read (or its retry).
  if (!isAdmin && roles.includes('supervisor') && ao.detachment_id && !(callerEmployeeId && callerEmployeeId === ao.guard_id)) {
    // A failed scope read leaves ids [] because nothing was read: "could not verify" (retryable, the replay keeps the item), never the
    // permanent "not authorized" below (#2672).
    const scope = await getAccessibleDetachmentScope(admin, user.id, false)
    if (scope.readFailed) return { ...ROLE_CHECK_RETRY }
    supervisesDetachment = (scope.ids ?? []).includes(ao.detachment_id)
  }

  const resolved = resolveRoleAndMethod({
    callerEmployeeId,
    guardId: ao.guard_id,
    roles,
    supervisesDetachment,
  })
  if (!resolved) return { error: 'You are not authorized to record this arrival.' }

  // One live arrival per AO. Checked only AFTER authorization, so an
  // unauthorized caller learns nothing about the AO's arrival.
  // Revalidates like a fresh insert: a replay (or a stale tab) whose AO was
  // recorded by someone else has no other way to show that arrival.
  const existing = await findLiveArrival(admin, ao.id, user.id)
  if (existing) {
    revalidateArrivalPages(input)
    return { ok: true, data: existing }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: inserted, error: insertErr } = await (admin as any)
    .from('deployment_soundoffs')
    .insert({
      movement_id:      ao.id,
      guard_id:         ao.guard_id,
      detachment_id:    ao.detachment_id,
      recorded_by:      user.id,
      client_submission_id: input.clientSubmissionId ?? null,
      recorded_by_role: resolved.role,
      method:           resolved.method,
      sounded_off_at:   input.soundedOffAt ?? new Date().toISOString(),
      latitude:         input.latitude ?? null,
      longitude:        input.longitude ?? null,
      photo_url:        input.photoUrl ?? null,
      channel:          input.channel ?? 'in_app',
      note:             input.note?.slice(0, 1000) ?? null,
    })
    .select('id')
    .single()
  if (insertErr || !inserted) {
    if ((insertErr as { code?: string } | null)?.code === '23505' && input.clientSubmissionId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: dup } = await (admin as any)
        .from('deployment_soundoffs')
        .select('id')
        .eq('client_submission_id', input.clientSubmissionId)
        .maybeSingle()
      if (dup) {
        revalidateArrivalPages(input)
        return { ok: true, data: { id: dup.id } }
      }
    }
    // Lost the race to another submission for this AO: the unique index
    // (one live arrival per AO) refused the second insert.
    if ((insertErr as { code?: string } | null)?.code === '23505') {
      const raced = await findLiveArrival(admin, ao.id, user.id)
      if (raced) {
        revalidateArrivalPages(input)
        return { ok: true, data: raced }
      }
    }
    return { error: insertErr?.message ?? 'Failed to record arrival.' }
  }

  logAuditEvent({
    action: AUDIT_ACTIONS.arrival.record,
    resourceType: 'deployment_soundoff',
    resourceId: inserted.id,
    metadata: {
      movement_id: ao.id,
      guard_id: ao.guard_id,
      detachment_id: ao.detachment_id,
      recorded_by_role: resolved.role,
      method: resolved.method,
    },
  }).catch(() => {})

  revalidateArrivalPages(input)
  return { ok: true, data: { id: inserted.id } }
}

/**
 * Bulk relayed sound-off — record the same attested arrival time across several
 * obligations at once (e.g. a supervisor confirming "all my guards reported").
 * Loops the single-record path so every per-AO authorization + gating check is
 * reused verbatim; returns per-batch counts. Capped at 100 (URL/throughput).
 */
export async function recordDeploymentSoundoffBulk(input: {
  movementIds: string[]
  soundedOffAt?: string
  note?: string | null
}): Promise<
  | { ok: true; recorded: number; alreadyRecorded: number; failed: number; errors: string[] }
  | { error: string }
> {
  const ids = Array.from(new Set((input.movementIds ?? []).filter(Boolean)))
  if (ids.length === 0) return { error: 'No rows selected.' }
  if (ids.length > 100) return { error: 'Too many selected (max 100).' }

  const denied = await gateSoundoffWrite('soundoff_bulk_confirm')
  if (denied) return denied
  // Once per call, not per row: a no-op for a non-admin caller (requireSectionEdit passes them through).
  const refused = await denyWithoutDeploymentEdit()
  if (refused) return refused

  let recorded = 0
  let alreadyRecorded = 0
  let failed = 0
  const errors: string[] = []
  for (const movementId of ids) {
    const res = await recordOne({
      movementId,
      soundedOffAt: input.soundedOffAt,
      note: input.note,
      revalidate: false, // the bulk modal's onDone router.refresh()es
    }, true)
    if ('ok' in res && res.ok) {
      if (res.data.alreadyRecorded) alreadyRecorded++
      else recorded++
    } else {
      failed++
      const msg = (res as { error?: string }).error
      if (msg && !errors.includes(msg)) errors.push(msg)
    }
  }
  return { ok: true, recorded, alreadyRecorded, failed, errors }
}

/**
 * Bulk void — reverse a batch of mistaken relayed/verified sound-offs at once
 * (e.g. a whole bulk relay recorded against the wrong shift). Loops the single
 * void path so every per-row authorization check + audit row is reused verbatim;
 * the same reason is recorded against each. Capped at 100 (throughput).
 */
export async function voidDeploymentSoundoffBulk(input: {
  ids: string[]
  reason: string
}): Promise<{ ok: true; voided: number; failed: number; errors: string[] } | { error: string }> {
  const ids = Array.from(new Set((input.ids ?? []).filter(Boolean)))
  if (ids.length === 0) return { error: 'No rows selected.' }
  if (ids.length > 100) return { error: 'Too many selected (max 100).' }
  const reason = (input.reason ?? '').trim()
  if (!reason) return { error: 'A reason is required to void.' }

  const denied = await gateSoundoffWrite('soundoff_bulk_confirm')
  if (denied) return denied
  const refused = await denyWithoutDeploymentEdit()
  if (refused) return refused

  let voided = 0
  let failed = 0
  const errors: string[] = []
  for (const id of ids) {
    const res = await voidOne({ id, reason }, true)
    if ('ok' in res && res.ok) voided++
    else {
      failed++
      const msg = (res as { error?: string }).error
      if (msg && !errors.includes(msg)) errors.push(msg)
    }
  }
  return { ok: true, voided, failed, errors }
}

type VoidSoundoffInput = { id: string; reason: string }

export async function voidDeploymentSoundoff(input: VoidSoundoffInput): Promise<ActionResult> {
  const denied = await gateSoundoffWrite('soundoff_submit')
  if (denied) return denied
  return voidOne(input)
}

// Private core — see recordOne.
async function voidOne(input: VoidSoundoffInput, adminEditChecked = false): Promise<ActionResult> {
  const session = await createClient()
  const { data: { user } } = await session.auth.getUser()
  if (!user) return { error: 'Not signed in.' }

  const reason = (input.reason ?? '').trim().slice(0, 1000)
  if (!reason) return { error: 'A reason is required to void.' }

  const admin = createAdminClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (admin as any)
    .from('deployment_soundoffs')
    .select('id, detachment_id, recorded_by, voided_at')
    .eq('id', input.id)
    .maybeSingle()
  if (!row) return { error: 'Arrival record not found.' }
  if (row.voided_at) return { error: 'This arrival record is already voided.' }

  // Identify caller + authorize: admin, the original recorder, or a supervisor
  // of the row's detachment may void.
  const { data: profile, error: profileErr } = await session
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .maybeSingle<{ roles: string[]; status: string }>()
  // A failed profile read is no roles known, not an empty role set: retryable, like recordOne (#2937).
  if (profileErr) return { ...ROLE_CHECK_RETRY }
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)
  if (isAdmin && !adminEditChecked) {
    const refused = await denyWithoutDeploymentEdit()
    if (refused) return refused
  }
  const isRecorder = row.recorded_by === user.id

  let supervisesDetachment = false
  if (!isAdmin && !isRecorder && roles.includes('supervisor') && row.detachment_id) {
    // A failed scope read leaves ids [] because nothing was read: "could not verify" (retryable), never the permanent "not authorized"
    // below (#2888). Reached only for a non-admin, non-recorder caller, so nothing else could have authorized the void.
    const scope = await getAccessibleDetachmentScope(admin, user.id, false)
    if (scope.readFailed) return { ...ROLE_CHECK_RETRY }
    supervisesDetachment = (scope.ids ?? []).includes(row.detachment_id)
  }

  if (!isAdmin && !isRecorder && !supervisesDetachment) {
    return { error: 'You are not authorized to void this record.' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: updErr } = await (admin as any)
    .from('deployment_soundoffs')
    .update({
      voided_at:   new Date().toISOString(),
      voided_by:   user.id,
      void_reason: reason,
    })
    .eq('id', input.id)
  if (updErr) return { error: updErr.message }

  logAuditEvent({
    action: AUDIT_ACTIONS.arrival.void,
    resourceType: 'deployment_soundoff',
    resourceId: input.id,
    metadata: { detachment_id: row.detachment_id, reason },
  }).catch(() => {})

  // No revalidatePath: both void callers router.refresh() on success.
  return { ok: true, data: { id: input.id } }
}
