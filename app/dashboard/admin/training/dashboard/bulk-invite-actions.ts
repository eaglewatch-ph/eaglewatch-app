'use server'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { sendTrainingInviteEmail } from '@/lib/training/invite-send'
import {
  BULK_INVITE_MAX_PER_CALL,
  isBulkInviteCohort,
  BULK_INVITE_COHORT_DEFAULT,
} from '@/lib/training/bulk-invite'
import { getBulkInviteCandidates, type BulkInviteCandidateResult } from '@/lib/training/bulk-invite-candidates'
import { logId } from '@/lib/uuid'
import { hasNoLogin, inviteRefusal, inviteStateFor, onNoLoginList } from '@/lib/employees/no-login'

// Caller-supplied ids reach failure logs only when they are real uuids; anything else could be a pasted email or note.

export interface BulkInviteResultRow {
  employeeId: string
  email: string
  ok: boolean
  error?: string
  /** Not ok, but nobody knows: the invite may have gone out. */
  indeterminate?: boolean
  /** The invite went out, but something beside it did not happen. */
  note?: string
}

/** The eligibility rules of the calling screen that each person is checked against again, just before their send.
 *  Stated by the no-login list only: the training pop-up states none. */
export interface BulkInviteRules {
  rules: 'no-login'
  /** The sender chose to include people on a discipline or AWOL status. */
  includeDiscipline: boolean
}

const ADDRESS_CHANGED = 'Their e-mail on file changed after this list loaded, so nothing was sent. Check it and send again.'

/** Why the no-login list would leave this person out if it were read now, or null. Throws when a read did not load. */
async function noLoginRefusal(
  admin: unknown, employeeId: string, email: string, expectedEmail: string | null | undefined, includeDiscipline: boolean,
): Promise<string | null> {
  const db = admin as any
  const [person, invites] = await Promise.all([
    // pii-read: service-role — only called by sendBulkTrainingInvites, after its section-edit and isAdmin checks
    onNoLoginList(db.from('employees')
      .select('status, employee_type, is_placeholder, user_id, linked_user_ids, email')
      .eq('id', employeeId)).maybeSingle(),
    db.from('training_invites').select('consumed_at, expires_at').eq('employee_id', employeeId),
  ])
  // A network failure can answer with no error at all (status 0, no data).
  if (person.error || invites.error) throw person.error ?? invites.error
  if (person.status === 0 || !invites.data) throw new Error('the read got no reply')
  const row = person.data
  if (!row) return 'This person is no longer on the no-login list, so nothing was sent.'
  if (!hasNoLogin(row.user_id, row.linked_user_ids)) return 'This person already has a login now.'
  // The batch read is old by now for a later recipient.
  if (expectedEmail !== undefined && (expectedEmail ?? '').trim().toLowerCase() !== (row.email ?? '').trim().toLowerCase()) return ADDRESS_CHANGED
  return inviteRefusal({
    id: employeeId, name: '', email, status: row.status, type: row.employee_type, isPlaceholder: !!row.is_placeholder,
    invite: inviteStateFor(invites.data, Date.now()).state,
  }, { includeDiscipline })
}

export async function sendBulkTrainingInvites(
  /** `expectedEmail`, when a caller states it, is the address on file its list showed. */
  targets: { employeeId: string; email: string; guardName: string; expectedEmail?: string | null }[],
  list?: BulkInviteRules,
): Promise<{ ok: true; results: BulkInviteResultRow[] } | { ok: false; error: string }> {
  // Enforced SERVER-side. The dialog also batches under this cap, but a client
  // cap is a hint, not a control — and this action is reachable by anyone who
  // can already edit the training section. Rejecting (rather than truncating)
  // is safe because the dialog loops: nobody is silently dropped.
  if (targets.length > BULK_INVITE_MAX_PER_CALL) {
    return { ok: false, error: `Send at most ${BULK_INVITE_MAX_PER_CALL} invites per call — the dialog batches automatically.` }
  }
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: g.error }
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required' }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in' }

  const r = await gate('training_bulk_invite', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'training_invite',
  })
  if (!r.allowed) return { ok: false, error: rateLimitError(r, 'training_bulk_invite').message }

  // Current on-file addresses, so a typed-in override gets persisted to the
  // profile after a successful send — same behavior as the single-invite
  // action (invite-actions.ts). The same read says who got a login since the
  // caller's list loaded. Targets are capped at 50, so one .in() is fine.
  const admin = createAdminClient()
  const { data: currentRows, error: currentError, status } = await (admin as any)
    // pii-read: service-role — requireSectionEdit('training') + an explicit isAdmin check at the top of this action
    .from('employees')
    .select('id, email, user_id, linked_user_ids')
    .in('id', targets.map((t) => t.employeeId))
  // Without this read nobody is known to be without a login: nothing is sent blind. A network failure
  // can answer with no error at all (status 0, no data).
  if (currentError || status === 0 || !currentRows) {
    console.error('[training] bulk invite: the employee records did not load', { employeeIds: targets.map((t) => logId(t.employeeId)) })
    return { ok: false, error: 'Could not check who already has a login, so nothing was sent. Please try again.' }
  }
  const currentEmail = new Map<string, string>(
    currentRows.map((r: any) => [r.id as string, ((r.email as string | null) ?? '').trim().toLowerCase()]),
  )
  // As stored, for the profile write's condition.
  const storedEmail = new Map<string, string | null>(
    currentRows.map((r: any) => [r.id as string, (r.email as string | null) ?? null]),
  )
  const hasLogin = new Set<string>(
    currentRows
      .filter((r: any) => !hasNoLogin(r.user_id, r.linked_user_ids))
      .map((r: any) => r.id as string),
  )

  const results: BulkInviteResultRow[] = []
  for (const t of targets) {
    if (!currentEmail.has(t.employeeId)) {
      results.push({ employeeId: t.employeeId, email: t.email, ok: false, error: 'This person’s record could not be found, so nothing was sent.' })
      continue
    }
    if (hasLogin.has(t.employeeId)) {
      results.push({ employeeId: t.employeeId, email: t.email, ok: false, error: 'This person already has a login now.' })
      continue
    }
    // Corrected since the list loaded: neither the old address nor one typed against it is used.
    const listed = t.expectedEmail
    if (listed !== undefined && (listed ?? '').trim().toLowerCase() !== currentEmail.get(t.employeeId)) {
      results.push({ employeeId: t.employeeId, email: t.email, ok: false, error: ADDRESS_CHANGED })
      continue
    }
    if (list?.rules === 'no-login') {
      let refusal: string | null
      try {
        refusal = await noLoginRefusal(admin, t.employeeId, t.email, listed, list.includeDiscipline === true)
      } catch {
        console.error('[training] bulk invite: a person could not be checked before sending', { employeeId: logId(t.employeeId) })
        refusal = 'Could not check this person, so nothing was sent. Please try again.'
      }
      if (refusal) {
        results.push({ employeeId: t.employeeId, email: t.email, ok: false, error: refusal })
        continue
      }
    }
    let row: BulkInviteResultRow
    try {
      const res = await sendTrainingInviteEmail({
        employeeId: t.employeeId,
        email: t.email,
        guardName: t.guardName,
        invitedBy: user.id,
      })
      row = { employeeId: t.employeeId, email: t.email, ok: res.ok, error: res.ok ? undefined : res.error, indeterminate: res.indeterminate }
    } catch (e) {
      console.error('[training] bulk invite send failed', { employeeId: logId(t.employeeId), name: e instanceof Error ? e.name : typeof e })
      row = { employeeId: t.employeeId, email: t.email, ok: false, error: 'Could not send this invite. Please try again.' }
    }

    const sentTo = t.email.trim().toLowerCase()
    if (row.ok && sentTo !== currentEmail.get(t.employeeId)) {
      // Apart from the send: a lost profile write must not turn a sent invite into a failed one.
      try {
        // As the operator (x-ew-actor): the employee edit history names them (#2746).
        let write = (createAdminClientAs(user.id) as any).from('employees').update({ email: sentTo }).eq('id', t.employeeId)
        // A batch takes a while: an address corrected since the read above stays.
        if (listed !== undefined) {
          const was = storedEmail.get(t.employeeId) ?? null
          write = (was === null ? write.is('email', null) : write.eq('email', was)).select('id')
        }
        const { data, error } = await write
        if (error) throw error
        if (listed !== undefined && !data?.length) throw new Error('the address on file changed')
      } catch {
        // Ids only: a database error here can quote the address.
        console.error('[training] bulk invite: the new address was not saved on the profile', { employeeId: logId(t.employeeId) })
        row.note = 'The new address was not saved on the profile.'
      }
    }
    results.push(row)
  }
  return { ok: true, results }
}

/** Re-fetch the candidate list for a different cohort without a page reload.
 *  Same gate as the send action — this reads names + emails of un-provisioned
 *  employees, which is PII, so it is NOT open to any signed-in session. */
export async function fetchBulkInviteCandidates(
  cohort: string,
): Promise<{ ok: true; data: BulkInviteCandidateResult } | { ok: false; error: string }> {
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: g.error }
  if (!g.access.isAdmin) return { ok: false, error: 'Admin access required' }
  try {
    const data = await getBulkInviteCandidates(isBulkInviteCohort(cohort) ? cohort : BULK_INVITE_COHORT_DEFAULT)
    return { ok: true, data }
  } catch (error) {
    console.error('[training] the invite candidates did not load', { error })
    return { ok: false, error: 'Could not load the people to invite. Please try again.' }
  }
}
