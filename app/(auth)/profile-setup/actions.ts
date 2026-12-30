'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { composeProfileName } from '@/lib/auth-link'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { factsToPayload } from '@/lib/notifications/facts'
import { readClientHints } from '@/lib/audit-log'
import { checkRateLimit } from '@/lib/rate-limit/check'

const DETAILS_CHANGED_MESSAGE = 'Your details changed since this page loaded. Please reload the page and check them.'
// The exact text link_profile_via_guard_code raises (P0001) when the 20-per-hour limiter refuses; only the minute count varies.
const LINK_RATE_LIMITED = /^Too many account-link attempts\. Please wait about \d+ minute\(s\) and try again\.$/
const SESSION_CHANGED_MESSAGE = 'You are signed in as a different account now. Please reload this page.'

function norm(v: FormDataEntryValue | null): string {
  return (typeof v === 'string' ? v : '').trim()
}

// authz-ok: delegates — the submit_profile_setup RPC writes
// WHERE id = auth.uid(), and link_profile_for_setup (then link_profile_via_guard_code) resolves
// v_uid := auth.uid() internally; no client-supplied id is trusted.
export async function submitProfileSetup(
  _prev: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // The form names the account it was rendered for. A form left open for one account and submitted after another signed in (same browser,
  // another tab) must not write the first account's claim onto the second, nor link it as that employee.
  if (norm(formData.get('rendered_for')) !== user.id) return { error: SESSION_CHANGED_MESSAGE }

  // The caller's own row (RLS: own row). A deactivated login can never change its details, and an active one has nothing left to submit.
  // This read is the fast path (it also spares an admin notice); the database enforces it: submit_profile_setup only writes while the
  // profile is pending, and link_profile_for_setup refuses a link bound to a save that is no longer the stored one (stale_details).
  // A resubmission by a login that already submitted is an edit: the admin notice says so.
  const { data: own, error: ownErr } = await supabase
    .from('profiles')
    .select('status, profile_form_submitted_at')
    .eq('id', user.id)
    .maybeSingle<{ status: string; profile_form_submitted_at: string | null }>()
  if (ownErr) return { error: "Couldn't read your account — try again." }
  if (own?.status === 'inactive') redirect('/pending')
  if (own?.status === 'active') redirect('/dashboard')
  const isEdit = !!own?.profile_form_submitted_at

  // The form also carries the save stamp it was rendered with ('' before a first submission). A form older than the stored save (a second tab)
  // posts every old field and would silently restore values a newer save corrected.
  if (norm(formData.get('rendered_stamp')) !== (own?.profile_form_submitted_at ?? '')) return { error: DETAILS_CHANGED_MESSAGE }

  const guardCode      = norm(formData.get('guard_code_input'))
  const firstName      = norm(formData.get('first_name'))
  const middleName     = norm(formData.get('middle_name'))
  const lastName       = norm(formData.get('last_name'))
  const suffix         = norm(formData.get('suffix'))
  const contactNumber  = norm(formData.get('contact_number'))
  // "I'm head-office staff — I don't have a guard code": no code is asked for or stored, and the admins are told to grant admin access.
  const officeStaff    = norm(formData.get('office_staff')) === '1'

  if (officeStaff) {
    if (!firstName || !lastName || !contactNumber) return { error: 'First name, last name, and contact number are required.' }
  } else if (!guardCode || !firstName || !lastName || !contactNumber) {
    return { error: 'Guard code, first name, last name, and contact number are required.' }
  }

  // 1. Persist the form fields onto the profile row. RPC is SECURITY DEFINER
  //    so it can write under RLS using auth.uid(). p_office_staff is sent ONLY for office staff: a guard sign-up keeps the 7-argument call, which
  //    works before and after the migration that adds the parameter is applied.
  const { data: savedStamp, error: rpcErr } = await (supabase as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: string | null; error: { message: string } | null }>
  }).rpc('submit_profile_setup', {
    p_guard_code:     officeStaff ? '' : guardCode,
    p_first_name:     firstName,
    p_middle_name:    middleName,
    p_last_name:      lastName,
    p_suffix:         suffix,
    p_contact_number: contactNumber,
    // The stamp the form was rendered with ('' = none yet): the database compares it under the row lock, so two overlapping saves cannot both win.
    p_expected_stamp: norm(formData.get('rendered_stamp')),
    ...(officeStaff ? { p_office_staff: true } : {}),
  })
  if (rpcErr?.message === 'details_changed') return { error: DETAILS_CHANGED_MESSAGE }
  if (rpcErr) return { error: rpcErr.message }

  // 2. Compose the canonical "Last, First M." form, then attempt guard_code
  //    auto-link + activation atomically via a SECURITY DEFINER RPC. The RPC
  //    does the employees lookup, name-similarity check, link, and activation
  //    under definer privileges, so the still-pending user needs no direct
  //    access to the employees table (which is gated behind is_active_user()).
  //    Previously this was done with client-side employees read + update +
  //    profiles update — all admin-gated under RLS, so they silently wrote
  //    zero rows and no account was ever auto-linked.
  const composed = composeProfileName({
    first_name: firstName,
    middle_name: middleName || null,
    last_name: lastName,
    suffix: suffix || null,
  })

  // Head-office staff have no guard code, so there is nothing to link by: the save above is the whole step, and the admins are told once to
  // grant admin access (nothing is granted here). Nothing written (the login is no longer pending) means nothing to announce.
  if (officeStaff) {
    if (!savedStamp) redirect('/pending')
    // Saves are not rate limited, so a notice per save would let one login flood the inbox and email: at most ONE per login per hour (its own
    // slot, kept by the first notice); a further save lands quietly on /pending.
    const slot = await checkRateLimit({ key: `profile_office_notice:${user.id}`, limit: 1, windowSeconds: 3600 })
    if (!slot.allowed) redirect('/pending')
    // The office claim skips the link RPC, and with it the self sign-up check that protects every link: a stranger's password sign-up on a staff
    // member's address could otherwise ask every admin to grant admin access under that address. Same marker as the link (service role only), asked
    // BY USER ID (#3361 R1-B3): the address read by getUser() can change before this lookup, and the by-email marker answers false for an address no
    // Auth row holds. A failed, unknown (NULL) or non-boolean answer still blocks the grant recommendation, but is worded as "could not be verified":
    // only a positive marker says the login is unsafe and is to be deleted.
    const check = await createAdminClient().rpc('auth_login_is_self_signup_by_id', { p_uid: user.id })
    const unverified = !!check.error || typeof check.data !== 'boolean'
    const unsafe = unverified || check.data === true
    // The recorded reason says what was found: a failed check has no finding, so it never records 'self_signup' (reason is a free string in
    // NotificationFacts; nothing branches on it).
    // The sign-in address goes in every body: the typed name is free text, so anyone with a Google login can type a real staff member's name.
    const signedInAs = user.email ? `Signed in as ${user.email}` : 'Signed in without an email address'
    const noticeReason = unverified ? 'unverified' : unsafe ? 'self_signup' : 'office_staff'
    after(() => notifyAdmins({
      allFailed: 'queue',
      type: 'account_link_pending',
      priority: unsafe ? 'high' : 'medium',
      title: unverified
        ? `Office staff sign-up could not be verified — check it in Manage Users: ${composed}`
        : unsafe
        ? `Login that can't be linked safely says it is office staff — check it in Manage Users: ${composed}`
        : isEdit ? `Office staff sign-up updated — grant admin access: ${composed}` : `Office staff sign-up — grant admin access: ${composed}`,
      body: unverified
        ? `${composed} says they are head-office staff with no guard code, but the check that shows whether this login is safe to grant could not be completed. Do not grant admin access yet: open Manage Users and try again later, and delete nothing on this notice alone. ${signedInAs}.`
        : unsafe
        ? `${composed} says they are head-office staff with no guard code, but this login was not created for them by the app (an email/password sign-up or a changed email). Do not grant admin access to it. In Manage Users, run Delete — force re-submit on this login, then Delete account to remove it for good, and have the person sign in with Google or a training invite. ${signedInAs}.`
        : `${composed} says they are head-office staff with no guard code. If that is right, grant admin access in Manage Users (Unlinked accounts). Nothing was granted automatically. ${signedInAs} — check that this address is theirs before granting anything.`,
      resourceType: 'profiles',
      resourceId: user.id,
      payload: {
        profile_id: user.id,
        profile_composed_name: composed,
        reason: noticeReason,
        matched_employee_id: null,
        ...(isEdit ? { edited: true } : {}),
        ...factsToPayload({ guardName: composed, reason: noticeReason }),
      },
    }).catch((e) => console.error('[submitProfileSetup] notifyAdmins failed', e)))
    revalidatePath('/dashboard/admin/users')
    redirect('/pending')
  }

  // The link RPC writes its own user.employee.link audit row inside the link transaction (#2833); it takes only the client hints from here.
  // The actor is the database's own auth.uid(), never a value sent in p_audit. readClientHints never throws. Both RPC arguments are always sent
  // (p_audit an object): the 2-argument function has no default.
  const { ip, userAgent } = await readClientHints(undefined)

  const { data: linkRes, error: linkErr } = await (supabase as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{
      data: { outcome: string; employee_id: string | null } | null
      error: { message: string; code?: string } | null
    }>
  }).rpc('link_profile_for_setup', {
    // The stamp THIS save wrote (null = nothing was written): a later correction saved meanwhile makes the database answer stale_details.
    p_expected_stamp: savedStamp ?? null,
    p_audit: { ip, user_agent: userAgent },
  })
  // The save above has committed and moved the stored stamp, so this form (rendered with the old stamp and values) must not be submitted
  // again. A link-step failure (a lock cycle with another writer, the rate limit, anything else) therefore takes the pending path below: the
  // admins get the same notice a saved submission always sends, and the person lands on /pending, where their saved details and Edit my
  // details (a fresh form) are. Never the raw error text; nothing from it is logged. The one exception: the RPC may have committed with only
  // its response lost, so a non-limiter failure re-reads the caller's own status and an active account takes the already_active path (its audit
  // row, if the link was ours, is already committed with it).
  if (linkErr) console.error('[submitProfileSetup] link step failed after the save')

  // The rate limiter's refusal (link_profile_via_guard_code raises exactly this text with P0001). The save has committed, so admins must
  // hear of changed details once; but saves are not rate limited, so a notice per refusal would let one login flood the inbox and email.
  // At most ONE notice per login per hour (its own slot); a further refusal lands quietly on /pending like the inactive branch.
  let rateLimited = false
  if (linkErr?.code === 'P0001' && LINK_RATE_LIMITED.test(linkErr.message)) {
    const slot = await checkRateLimit({ key: `profile_link_notice:${user.id}`, limit: 1, windowSeconds: 3600 })
    if (!slot.allowed) redirect('/pending')
    rateLimited = true
  }

  let linkLostButActive = false
  if (linkErr && !rateLimited) {
    // A failed re-read (error) keeps the link_failed path.
    const { data: after, error: afterErr } = await supabase
      .from('profiles')
      .select('status')
      .eq('id', user.id)
      .maybeSingle<{ status: string }>()
    linkLostButActive = !afterErr && after?.status === 'active'
  }

  const outcome = linkLostButActive ? 'already_active' : rateLimited ? 'rate_limited' : linkErr ? 'link_failed' : (linkRes?.outcome ?? 'no_match')
  const matchedId = linkErr ? null : (linkRes?.employee_id ?? null)

  if (outcome === 'linked' || outcome === 'already_active') {
    // 3a. Linked + activated by the RPC (or the account was already active). The 'linked' audit row was written by the RPC in the same
    // transaction as the link; a lost reply on an account that is active now writes nothing here, because only the transaction that made
    // the link knows it was ours (an admin may have linked the account meanwhile).
    revalidatePath('/dashboard/admin/users')
    redirect('/dashboard')
  }

  // An inactive (offboarded) login: nothing was linked, and reactivation is an admin's act. No admin notice, so repeated submissions
  // cannot flood admins (the database step still counts each one against the rate limit).
  if (outcome === 'inactive') redirect('/pending')

  // A later correction was saved while this request ran: that request sends its own notice and does its own link attempt.
  if (outcome === 'stale_details') redirect('/pending')

  // 3b. Pending: notify admins (high priority if a guard_code matched an
  //     employee who could not be linked automatically), redirect to /pending.
  const holderConflict = outcome === 'already_linked_elsewhere'
  const needsAdminLink = outcome === 'needs_admin_link'
  const linkFailed = outcome === 'link_failed'
  const linkPaused = outcome === 'rate_limited'
  // R5-F1 / R6-B1 / R6-F1: the link step refused a login a stranger may hold the password of (self sign-up, or an email changed through Auth).
  // Nothing was linked, but the save committed: like every other post-save outcome it takes the pending path (no inline error on a form whose
  // stamp is now stale) and tells the admins, the only ones who can clear it. Fixed text, never the database's.
  // R7-F1: the database answers employee_id null here, so the notice is ranked and titled on the outcome itself; the guard code names the employee.
  const selfSignup = outcome === 'self_signup'
  // after(): the notice must outlive the redirect response (notifyAdmins awaits a registry lookup before it inserts), or a frozen lambda
  // loses it (#2928). A failed notice is logged and never touches the redirect.
  after(() => notifyAdmins({
    allFailed: 'queue',
    type: 'account_link_pending',
    priority: matchedId || selfSignup ? 'high' : 'medium',
    title: selfSignup
      ? `Login that can't be linked safely matches guard code ${guardCode} — check it in Manage Users: ${composed}`
      : isEdit
      ? (matchedId
        ? `Account likely matches an employee — needs linking (details updated): ${composed}`
        : `Sign-up details updated: ${composed}`)
      : (matchedId
        ? `New account likely matches an employee — needs linking: ${composed}`
        : `Account link pending: ${composed}`),
    body: linkFailed
      ? `Guard code ${guardCode} was saved, but the automatic link check did not complete. Review and link in Manage Users.`
      : linkPaused
      ? `Guard code ${guardCode} was saved, but the automatic link check was paused after too many attempts. Review and link in Manage Users.`
      : selfSignup
      ? `Guard code ${guardCode} matches an employee, but this login was not created for that employee by the app (an email/password sign-up or a changed email). In Manage Users, run Delete — force re-submit on this login, then Delete account to remove it for good, and have the employee sign in with Google or a training invite.`
      : needsAdminLink
      ? `Guard code ${guardCode} matches an employee. This employee is a Security Assistant or Supervisor, so an admin must link the account in Manage Users.`
      : holderConflict
      ? `Guard code ${guardCode} matches an employee, but this login is already linked to another employee; review in Manage Users.`
      : matchedId
        ? `Guard code ${guardCode} matches an employee, but it could not be linked automatically (the employee already has a login, or the name differs). Review and link in Manage Users.`
        : `Guard code ${guardCode} not found among active employees.`,
    resourceType: 'profiles',
    resourceId: user.id,
    payload: {
      profile_id: user.id,
      profile_composed_name: composed,
      guard_code: guardCode,
      reason: outcome,
      matched_employee_id: matchedId,
      ...(isEdit ? { edited: true } : {}),
      ...factsToPayload({ guardName: composed, guardCode, reason: outcome }),
    },
  }).catch((e) => console.error('[submitProfileSetup] notifyAdmins failed', e)))

  revalidatePath('/dashboard/admin/users')
  redirect('/pending')
}
