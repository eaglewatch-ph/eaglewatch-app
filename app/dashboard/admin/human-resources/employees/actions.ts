'use server'

import { isLicenceBlockError, licenceBlockMessage, licenceRaisedMessage, normalizeLicenceReason, precheckLicencePosting, type LicenceBlocked } from '@/lib/movements/licence-gate'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { EMPLOYEE_SETTLED_HISTORY_MESSAGE, parseSoundoffGuardError } from '@/lib/sa-payroll/soundoff-guard-errors'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { nameSimilarity, AUTO_LINK_NAME_SIMILARITY_THRESHOLD } from '@/lib/email-link-safety'
import { AUDIT_ACTIONS, logAuditEvent, resolveAuditContext } from '@/lib/audit-log'
import { diffLinkSets, type LinkSet } from '@/lib/account-links/multi-login'
import { parseEmployee, pickPresent, decidePositionWrite, POSITION_RECORD_CHANGED_MESSAGE } from './employee-form-parse'
import { markApplicationHired, isApplicationHired, buildImportedWorkExperienceRow } from '@/lib/website-leads/conversion'
import { loadRehireFlags } from '@/lib/awol/rehire-flag'
import { findEmployeesByEmails } from '@/lib/employees/pii-lookup'
import { employeeTypeFromPosition, positionSaveError } from '@/lib/employees'
import { resolveLinkDefaults, fetchSupervisorTitles } from '@/lib/employees/link-defaults'
import { hrClosedStoreError } from './closed-store-precheck'
import { isUuid } from '@/lib/uuid'

const LIST_PATH = '/dashboard/admin/human-resources/employees'
const LINKS_CHANGED_MESSAGE =
  "This employee's sign-in accounts or email addresses were changed by someone else after you opened the form. Reload the page and try again."
const FORM_OUT_OF_DATE_MESSAGE = 'This form is out of date. Reload the page and try again.'
const LINKED_LOGIN_UNREAD_MESSAGE = "Couldn't read the linked login. Nothing was saved. Try again."
// The link list a save left behind when its prune rewrote it: the form adopts it with the new links_version.
type SavedLinks = { userId: string | null; linkedUserIds: string[] }
const PRUNE_FAILED_MESSAGE = 'Your other changes were saved, but a sign-in account whose email was removed could not be unlinked. Reload the page and try again.'
const MOVE_VIA_MOVEMENT_MESSAGE = 'To move this person to another detachment, file a Guard Movement. Nothing was saved.'

// Strip middle initials, suffixes, and diacritics for fuzzy duplicate detection.
// "Puleti, Tirase T." and "Puleti, Tirase" both normalize to "puleti, tirase".
function normalizeName(s: string | null | undefined): string {
  if (!s) return ''
  return s
    .normalize('NFD').replace(/[̀-ͯ]/g, '')      // strip accents
    .toLowerCase()
    .replace(/\s+(jr|sr|ii|iii|iv|v)\.?$/i, '')             // strip suffixes
    .replace(/\s+[a-z]\.?$/i, '')                           // strip trailing middle initial
    .replace(/\s+/g, ' ')
    .trim()
}

export async function createEmployee(
  _prevState: { error?: string; licenceBlocked?: LicenceBlocked },
  formData: FormData
): Promise<{ error?: string; field?: EmployeeFormField; licenceBlocked?: LicenceBlocked }> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin (its doc: "the action's own role-check is
  // what authorizes them"), and requireAdmin() admits an admin whose
  // classification is read-only on this section. Same pairing as the sibling
  // reclassify.ts:demoteSupervisorToGuard.
  //
  // Key is 'human-resources' because the classification axis keys on the SECTION
  // THE CALLING PAGE LIVES UNDER, not the table being written: every caller of
  // these three actions sits under /dashboard/admin/human-resources/employees
  // (new/page.tsx, [id]/edit/page.tsx), which sectionKeyForPath resolves to
  // 'human-resources'.
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  const fields = parseEmployee(formData)
  if (!fields.first_name || !fields.last_name) {
    return { error: 'First name and last name are required.', field: fields.first_name ? 'last_name' : 'first_name' }
  }
  // Position is `required` in the browser on create, but a server action is its
  // own POST endpoint — re-check it here, where it cannot be skipped. There is
  // no stored row yet, so a blank or unrecognised title has nothing to fall back
  // on. See positionSaveError.
  const posErrorOnCreate = positionSaveError({
    present: true,
    submitted: fields.position,
    stored: null,
  })
  if (posErrorOnCreate) return { error: posErrorOnCreate, field: 'position' }
  if (!fields.position) {
    return { error: 'Position is required — it decides which portal, picker and headcount the record appears in.', field: 'position' }
  }
  if (!(await mergeLinkedProfileEmail(fields))) return { error: LINKED_LOGIN_UNREAD_MESSAGE }

  // Block duplicate-row bug we hit with Gemma + Natividad: a second roster
  // import created an SA-typed row for the same person who already had a
  // guard-typed row, leading to dashboards showing "0 inspections" while
  // the data lived under the other row. Refuse the insert when an existing
  // employee normalizes to the same name (or shares the email), unless the
  // admin explicitly bypasses with `force_create=on`.
  // One key per form instance (the form keeps it across retries): a repeat of the same submission (double click, retry after a lost response) returns the first create instead of making a second.
  // A missing or malformed value (a page cached from before the key existed) gets a fresh key here: that create works exactly as before, just not protected against a repeat.
  const submissionIdRaw = formData.get('submission_id')
  const formKey = typeof submissionIdRaw === 'string' && isUuid(submissionIdRaw.trim()) ? submissionIdRaw.trim() : null
  const submissionId = formKey ?? crypto.randomUUID()
  // A resent form whose first send committed (reply lost) must reach hr_create_employee_v3, which replays the committed create: the duplicate and closed-store pre-checks below would find the
  // employee that send just created (same name / email) and answer with a warning instead. The claim table is unreadable to every role, so a DEFINER lookup says whether THIS editor already committed
  // under this key. Only a key the form sent counts (a fresh fallback key is never claimed). A failed lookup changes nothing: the pre-checks run as before, the save is never failed by the lookup.
  // The lookup and the pre-check reads are separate requests, so a first send can commit between them: the same question is asked again before a warning is returned (below).
  const claimedNow = async (): Promise<boolean> => {
    if (!formKey) return false
    try {
      const { data: claimed, error: claimError } = await (supabase as any).rpc('hr_employee_create_submission_claimed', { p_submission_id: formKey })
      return !claimError && claimed === true
    } catch {
      return false
    }
  }
  let alreadyClaimed = await claimedNow()
  const force = formData.get('force_create') === 'on'
  if (!force && !alreadyClaimed) {
    const norm = normalizeName(fields.full_name)
    // The UNION the trigger enforces, not just the scalar column: an employee
    // row commits `email` AND `emails[]`, and mergeLinkedProfileEmail (called
    // above) can add to `emails` on its way in. Pre-checking `email` alone let
    // a collision on a secondary address reach the DEFINER trigger, which
    // refuses it correctly but as a raw "Email … is already on employee …"
    // instead of the friendly "possible duplicate — create anyway?" dialog.
    // 151 employees carry a non-empty `emails` array (prod, 2026-09-09).
    const checkEmails = [fields.email, ...fields.emails]
    // `email` is closed to `authenticated` by the employees column grant — in
    // SELECT *and* in a filter (a WHERE on a closed column 42501s exactly like
    // selecting it), so the old `email.eq OR full_name.ilike` `.or()` can no
    // longer run on the session client. It becomes two reads:
    //
    //   • the NAME arm on the session client, unchanged;
    //   • the EMAIL arm as a service-role lookup keyed on the email itself.
    //
    // 🚨 The email arm must filter on `email`, NOT enrich the name candidates.
    // Reading `email` for the ≤20 name matches looks equivalent and is not: it
    // silently narrows the check to duplicates that ALSO share a surname
    // prefix, so the case this arm exists for — same email, different surname,
    // no name signal at all — stops being caught. The DEFINER trigger still
    // refuses the write either way, but the operator loses the friendly
    // "possible duplicate — create anyway?" dialog and gets a raw DB error.
    const [{ data: existing }, emailMatches] = await Promise.all([
      supabase
        .from('employees')
        .select('id, full_name, employee_type')
        .ilike('full_name', `${fields.last_name}%`)
        .limit(20),
      findEmployeesByEmails(checkEmails, 'requireAdmin() + requireSectionEdit(\'human-resources\') above in createEmployee'),
    ])
    type Candidate = { id: string; full_name: string | null; employee_type: string }
    const byName = ((existing ?? []) as Candidate[])
      .filter((r) => normalizeName(r.full_name) === norm)
    // Union, de-duplicated by id: a record can match on both arms.
    const seenDupe = new Set<string>()
    const dupes = [...byName, ...emailMatches].filter((r) => {
      if (seenDupe.has(r.id)) return false
      seenDupe.add(r.id)
      return true
    })
    if (dupes.length > 0 && !(alreadyClaimed = await claimedNow())) {
      const d = dupes[0]
      // PR12: warn when the matched record's prior stint ended in permanent
      // AWOL. Advisory — a flag-read failure must not block employee creation.
      let dupeAwolClause = ''
      try {
        const flags = await loadRehireFlags(supabase, [d.id])
        if (flags.get(d.id)?.flagged) {
          dupeAwolClause = ' NOTE: that record’s prior stint ended in PERMANENT AWOL — review the AWOL history before rehiring.'
        }
      } catch { /* advisory */ }
      return {
        error: `An employee with a matching name or email already exists: "${d.full_name}" (${d.employee_type}). Edit that record at /dashboard/admin/human-resources/employees/${d.id} instead. If this is genuinely a different person, tick "create anyway" on the form.${dupeAwolClause}`,
      }
    }
  }

  // B9: refuse a NEW assignment to a closed store (same SQL helper as every other writer, p_lock false: NOT serialized with a concurrent
  // termination; the closed-store anomaly reports that few-millisecond residue). A create has no current status / store.
  // Skipped for a resent, already-committed form (alreadyClaimed above): v3 replays it, or answers store_closed itself.
  const closedStoreError = alreadyClaimed
    ? null
    : await hrClosedStoreError(supabase, {
        curStatus: null,
        curDet: null,
        newStatus: fields.status,
        newDet: fields.detachment_id,
      })
  if (closedStoreError && !(alreadyClaimed = await claimedNow())) return { error: closedStoreError }

  // The insert is ONE atomic RPC (hr_create_employee_v3, which wraps v2): the employee row AND, when a detachment is set and the status is not permanent-out, its `new_guard` movement commit in the same
  // transaction (a failure of either writes neither, so a retry never duplicates the employee). Expired-licence duty block: a posted row for a person whose security licence is expired / has
  // no date is refused in `enforce` unless a Deployment editor gave a reason (the database validates the editor and the reason; nothing is decided here).
  // Report mode and every non-posting create behave exactly as the plain insert did. A constraint violation (23505 guard code ...) keeps its SQLSTATE.
  const createReason = normalizeLicenceReason(formData.get('licenceOverrideReason'))
  // The licence_override audit event is written by the database, in the create's own transaction, and only when a reason really overrode a block (hr_create_employee_v3): an event logged here, after the
  // reply, was lost when the reply was lost and skipped on a replay. The request's ip / user agent ride in for that row. A failed session read resolves to the 'anonymous' actor: with a reason given an
  // override could commit with its event recorded under no one, so refuse first (nothing is written).
  let auditIp: string | null = null
  let auditUserAgent: string | null = null
  if (createReason) {
    const ctx = await resolveAuditContext()
    if (!ctx.actor.id || ctx.actor.role === 'anonymous') return { error: 'Could not confirm who you are signed in as. Nothing was saved. Reload the page and try again.' }
    auditIp = ctx.ip
    auditUserAgent = ctx.userAgent
  }
  // The source application is part of what the key claims: a retry naming another application is refused by the database (submission_changed), never marked hired by the first employee.
  // Validated once: only a canonical uuid drives the claim AND the conversion below (Postgres also reads a hyphen-less or braced uuid, which isUuid refuses).
  const fromApplicationRaw = (formData.get('from_application') as string | null)?.trim() || null
  const fromApplication = fromApplicationRaw !== null && isUuid(fromApplicationRaw) ? fromApplicationRaw : null
  const { data: created, error } = await (supabase as any).rpc('hr_create_employee_v3', {
    p_row: { ...fields },
    p_override_reason: createReason ?? null,
    p_submission_id: submissionId,
    p_ip: auditIp,
    p_user_agent: auditUserAgent,
    p_application: fromApplication,
  })

  if (error) return { error: friendlyEmployeeError(error, fields.guard_code), ...fieldOfEmployeeError(error) }
  const createdReply = (created ?? {}) as { status?: string; id?: string; employee_status?: string | null; detachment_id?: string | null; replayed?: boolean; licence_state?: string; reason?: string; state?: string; licence_expiry_date?: string | null; can_override?: boolean }
  if (createdReply.status === 'licence_blocked') {
    const state = (createdReply.state ?? createdReply.licence_state) === 'missing' ? 'missing' : 'expired'
    const date = typeof createdReply.licence_expiry_date === 'string' ? createdReply.licence_expiry_date : null
    return {
      error: `${licenceBlockMessage(state, date)}. Nothing was saved: a Deployment editor can add this person with a reason.`,
      licenceBlocked: { unprovable: false, state, date, canOverride: createdReply.can_override === true },
    }
  }
  if (createdReply.status === 'conflict' && createdReply.reason === 'store_closed') {
    // The database re-checked under the store's lock in the create transaction (a termination that landed after the pre-check above).
    return { error: 'That store is no longer open, so nothing was saved. Pick an open store.' }
  }
  if (createdReply.status === 'conflict' && createdReply.reason === 'submission_changed' && typeof createdReply.id === 'string') {
    // The same form was already saved (its reply was lost) and has been edited since: the database refused the second write, so the edit is NOT saved. Never a redirect: the editor must see this.
    return { error: `This form was already saved as an employee record, but it has changed since, so nothing was saved again. Open the saved record and make your changes there: /dashboard/admin/human-resources/employees/${createdReply.id}` }
  }
  if (createdReply.status === 'conflict' && createdReply.reason === 'employee_deleted') {
    return { error: 'This form was already saved, and that employee has since been deleted, so nothing was saved again. Open Add Employee again to create them.' }
  }
  if (createdReply.status !== 'committed' || typeof createdReply.id !== 'string') {
    console.error('[createEmployee] unexpected hr_create_employee_v3 reply', { code: 'reply_shape' })
    return { error: 'Could not save the employee. Please try again.' }
  }
  const inserted = { id: createdReply.id, detachment_id: createdReply.detachment_id ?? null, status: createdReply.employee_status ?? null }

  // --- PR6d-1: website-application conversion side-effects (best-effort) ---
  if (fromApplication) {
    try {
      const { data: app } = await (supabase as any)
        .from('website_applications')
        .select('id, experience, meta')
        .eq('id', fromApplication)
        .maybeSingle()
      if (app) {
        const meta = (app.meta ?? {}) as Record<string, unknown>
        const alreadyImported = (meta as { work_experience_imported?: boolean }).work_experience_imported === true
        let importSucceeded = false
        // Runs on a first send AND on a replayed reply (the first send's reply may have been lost before it got here): the row carries the application id, which with the employee is unique in the
        // database, so a second send's insert is a 23505 and counts as already imported (insert-own, tolerate 23505).
        if (!alreadyImported) {
          const wx = buildImportedWorkExperienceRow({
            employeeId: (inserted as { id: string }).id,
            experience: app.experience as string | null,
            createdBy: null,
            applicationId: app.id as string,
          })
          if (wx) {
            const { error: wxError } = await (supabase as any).from('employee_work_experience').insert(wx)
            if (!wxError || wxError.code === '23505') importSucceeded = true
            else console.warn('[createEmployee] work-experience import failed:', wxError)
          }
        }
        if (!isApplicationHired(meta)) {
          let nextMeta = markApplicationHired(meta, {
            employeeId: (inserted as { id: string }).id,
            at: new Date().toISOString(),
            by: null,
          })
          // Only set the import guard when the row ACTUALLY landed — a failed
          // insert must stay retryable on the next save (don't lock it out).
          if (importSucceeded) {
            nextMeta = { ...nextMeta, work_experience_imported: true }
          }
          const { error: metaError } = await (supabase as any)
            .from('website_applications')
            .update({ meta: nextMeta })
            .eq('id', fromApplication)
          if (metaError) console.warn('[createEmployee] application meta stamp failed:', metaError)
        }
      }
    } catch (e) {
      console.error('[createEmployee] application conversion side-effect failed (non-fatal):', e)
    }
  }

  // Auto-linking happens at /profile-setup submit time now (guard_code +
  // name similarity). Email is no longer used as a link signal.

  // E3 fit engine: geocode the new guard's home immediately so distance
  // scoring works without re-running the pool (mirrors the re-geocode on
  // address edit in updateEmployee). Non-fatal — the Geocode-pool button is
  // the backfill / retry path.
  const newId = inserted ? (inserted as { id: string }).id : null
  const hasAddress = ['street', 'barangay', 'city'].some((k) => {
    const v = (fields as Record<string, unknown>)[k]
    return typeof v === 'string' && v.trim() !== ''
  })
  if (newId && hasAddress) {
    try {
      const { geocodeGuardHome } = await import('@/app/dashboard/admin/human-resources/fit/actions')
      await geocodeGuardHome(newId, true) // force: brand-new record
    } catch (e: any) {
      if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
      // non-fatal: the create already succeeded; geocoding can be retried.
    }
  }

  revalidatePath(LIST_PATH)
  revalidatePath('/dashboard/admin/users')
  // Drop the admin on the new employee's profile so they can verify the
  // record + jump straight into edits. The list/dashboard pages are heavy
  // (~10K-row count RPC) and can feel like a hang on slower links.
  if (inserted) {
    redirect(`/dashboard/admin/human-resources/employees/${(inserted as { id: string }).id}`)
  }
  redirect(LIST_PATH)
}

export async function updateEmployee(
  id: string,
  _prevState: { error?: string; licenceBlocked?: LicenceBlocked },
  formData: FormData
): Promise<{ error?: string; field?: EmployeeFormField; licenceBlocked?: LicenceBlocked; linksVersion?: number; links?: SavedLinks }> {
  // See createEmployee for why this pairing and this section key.
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  // The link list this form posts is only valid against the links_version it LOADED (trg_employees_links_version refuses a link change that
  // carries another one). A post that can write either link column (user_id, or the alias manager's sentinel) without a usable version is an
  // old open tab or a hand-built post: fail closed before anything is written.
  // A post that carries emails also reconciles the links against them (pruneStaleLinks below), so it needs the version too.
  const emailsPosted = formData.has('emails[]') || formData.has('email')
  let postedLinksVersion: number | null = null
  if (formData.has('linked_user_ids_present') || formData.has('user_id') || emailsPosted) {
    const raw = formData.get('links_version')
    postedLinksVersion = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null
    if (postedLinksVersion === null) return { error: FORM_OUT_OF_DATE_MESSAGE }
  }

  const fields = parseEmployee(formData)
  if (!(await mergeLinkedProfileEmail(fields))) return { error: LINKED_LOGIN_UNREAD_MESSAGE }

  // Snapshot the employee's current link-set (primary + aliases) up front:
  // used to (a) skip the name-similarity gate when an admin merely re-orders
  // existing links (make-primary), and (b) audit-log the change afterward.
  // `guard_code` rides along for the prior-code archive below: it has to be read
  // BEFORE the update, since afterwards the row already holds the new value.
  const { data: currentRow } = await supabase
    .from('employees')
    .select('user_id, linked_user_ids, links_version, guard_code, position, employment_type, employee_type, status, detachment_id')
    .eq('id', id)
    .maybeSingle()
  if (!currentRow) return { error: 'Employee not found.' }
  // The links changed since this form loaded: say so BEFORE the name and cross-employee gates below, which would otherwise answer a login that
  // was moved to another employee meanwhile with "unlink it there first", steering this admin into undoing the other admin's correction. The
  // trigger stays the authority for a change landing between this read and the write.
  const storedLinksVersion = (currentRow as { links_version?: unknown }).links_version
  if (postedLinksVersion !== null && typeof storedLinksVersion === 'number' && storedLinksVersion !== postedLinksVersion) {
    return { error: LINKS_CHANGED_MESSAGE }
  }
  const previousGuardCode = ((currentRow as { guard_code: string | null }).guard_code ?? '').trim()
  const before: LinkSet = {
    primary: (currentRow as { user_id: string | null }).user_id ?? null,
    aliases: ((currentRow as { linked_user_ids: string[] | null }).linked_user_ids ?? []),
  }
  const existingLinkIds = new Set<string>([
    ...(before.primary ? [before.primary] : []),
    ...before.aliases,
  ])

  // Every account being newly introduced by this save (primary OR alias) that
  // isn't already one of this employee's links. Used for both the name-gate and
  // the cross-employee conflict check below. Accounts already linked to this
  // employee are skipped — a make-primary re-order needs no re-screening.
  const newlyLinkedIds = Array.from(new Set([
    fields.user_id,
    ...(fields.linked_user_ids ?? []),
  ].filter((x): x is string => !!x && !existingLinkIds.has(x))))

  if (newlyLinkedIds.length > 0) {
    // L1 name-similarity gate: an admin cannot manually link a profile whose
    // name doesn't pass nameSimilarity against the employee. Mirrors the
    // guard-code auto-link rule and the original single-primary gate, now
    // applied to each newly-linked account (primary and aliases alike).
    const employeeFullName = fields.full_name ?? null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: candidateProfiles } = await (supabase as any)
      .from('profiles')
      .select('id, full_name')
      .in('id', newlyLinkedIds)
    const nameById = new Map<string, string | null>(
      ((candidateProfiles ?? []) as Array<{ id: string; full_name: string | null }>)
        .map((p) => [p.id, p.full_name]),
    )
    for (const uid of newlyLinkedIds) {
      const profileFullName = nameById.get(uid) ?? null
      const sim = nameSimilarity(employeeFullName, profileFullName)
      if (sim < AUTO_LINK_NAME_SIMILARITY_THRESHOLD) {
        return {
          error: `Profile name "${profileFullName ?? '(missing)'}" doesn't match employee "${employeeFullName ?? '(missing)'}". Fix the names first or pick a different profile.`,
        }
      }
    }

    // Cross-employee guard: refuse to link an account that already belongs to a
    // DIFFERENT employee (as primary or alias). The picker hides these, but a
    // stale form or a race could still post one.
    const orFilter = newlyLinkedIds
      .map((uid) => `user_id.eq.${uid},linked_user_ids.cs.{${uid}}`)
      .join(',')
    // PostgREST .or() treats every comma-separated clause as a sibling OR — we
    // want a match if ANY proposed id is another employee's primary OR alias.
    // Keep this a flat OR; do NOT group the per-id clauses in parens.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: conflicts } = await (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code')
      .or(orFilter)
      .neq('id', id)
    const conflict = (conflicts as Array<{ id: string; full_name: string | null; guard_code: string | null }> | null)?.[0]
    if (conflict) {
      const who = conflict.full_name ?? conflict.guard_code ?? 'another employee'
      return { error: `That account is already linked to ${who}. Unlink it there first.` }
    }
  }

  // Position drives employee_type, and nothing on the server re-checked it: the
  // form enforces `required` on CREATE only, so a POST could blank the field or
  // post a title the vocabulary doesn't know (which employeeTypeFromPosition
  // then files as a guard — the #1147 demotion, reachable without the UI).
  // Judged against the STORED value so the two shapes the real form depends on
  // still save: a record with no position keeping none, and PreservedOption
  // re-posting a non-canonical stored title unchanged.
  const posError = positionSaveError({
    present: formData.has('position'),
    submitted: fields.position,
    stored: (currentRow as { position: string | null }).position,
  })
  if (posError) return { error: posError, field: 'position' }

  // The edit form no longer carries detachment_id: a move is a Guard Movement (it files the record and the posting together). A post that
  // still names a DIFFERENT detachment (a form opened before this change, or a hand-built post) would move the guard through
  // hr_apply_employee_posting with no movement record, so it is refused before anything is written. An absent or unchanged value proceeds.
  if (formData.has('detachment_id') && (fields.detachment_id || null) !== ((currentRow as { detachment_id: string | null }).detachment_id || null)) {
    return { error: MOVE_VIA_MOVEMENT_MESSAGE }
  }

  // B9: refuse a NEWLY closed-store assignment (same SQL helper, p_lock false: NOT serialized with a concurrent termination; the
  // closed-store anomaly reports the few-millisecond residue). The resulting pair is what the write leaves: a key the form did not carry
  // keeps the stored value (pickPresent), so a save on an already-stranded guard (fixing a phone number) is never refused: the helper
  // only objects when the store CHANGES or a permanent-out row is revived.
  const storedEmp = currentRow as { status: string | null; detachment_id: string | null }
  const closedStoreError = await hrClosedStoreError(supabase, {
    curStatus: storedEmp.status ?? null,
    curDet: storedEmp.detachment_id ?? null,
    newStatus: formData.has('status') ? fields.status : (storedEmp.status ?? null),
    newDet: formData.has('detachment_id') ? fields.detachment_id : (storedEmp.detachment_id ?? null),
  })
  if (closedStoreError) return { error: closedStoreError }

  // Only patch columns the submitted form actually carried (pickPresent).
  const updateData = pickPresent(formData, fields as unknown as Record<string, unknown>)

  // This form NEVER writes employee_type. It used to derive it from position on
  // every save, which silently reverted a promoted SA whose position still read
  // "Security Guard". An unchanged position leaves both columns out; a change
  // inside the stored class is a compare-and-set on the snapshot; a change
  // across guard / supervisor / SA (or office / field) is refused — the
  // profile's "Change role" does that atomically.
  const storedRow = currentRow as { position: string | null; employee_type: string | null }
  delete updateData.employee_type
  const positionDecision = decidePositionWrite({
    present: formData.has('position'),
    submitted: fields.position,
    storedPosition: storedRow.position,
    storedType: storedRow.employee_type,
  })
  if (positionDecision.kind === 'refuse') return { error: positionDecision.error, field: 'position' }
  if (positionDecision.kind === 'omit') delete updateData.position

  if (postedLinksVersion !== null) updateData.links_version = postedLinksVersion

  // EagerUploader always posts a hidden photo_url (even empty); don't null an
  // existing photo on a save that didn't pick a new one.
  if (updateData.photo_url === null) delete updateData.photo_url

  // LinkedAccountsManager links accounts through THIS form, not through
  // linkEmployeeByGuardCode — so the link-time defaults have to be applied here
  // too, or an account linked from the employee profile skips them entirely.
  // Only fields still blank after the form's own values are considered.
  if (newlyLinkedIds.length > 0) {
    const stored = currentRow as { position: string | null; employment_type: string | null }
    const linkDefaults = resolveLinkDefaults({
      position: (updateData.position as string | null) ?? stored.position,
      employmentType: (updateData.employment_type as string | null) ?? stored.employment_type,
      supervisorTitles: await fetchSupervisorTitles(supabase, id),
      // The default follows the STORED type: this save never writes employee_type.
      storedType: storedRow.employee_type,
    })
    Object.assign(updateData, linkDefaults)
  }

  // A position write (submitted same-class change, or a link default filling a
  // blank one) is a compare-and-set against the snapshot, so a concurrent
  // Change role or edit cannot be overwritten with a stale title.
  const positionCas =
    'position' in updateData
      ? { storedPosition: storedRow.position, storedType: storedRow.employee_type }
      : null

  // Expired-licence duty block (D9): status and store are written by hr_apply_employee_posting, LAST, so a save that corrects the licence date and
  // posts together is judged on the new date. Only keys the form carried AND that differ from the stored values go (absent keys are preserved, an
  // unchanged value is nothing to write); the RPC compares BOTH stored values under the row lock, so a concurrent transfer is never overwritten.
  const postingPatch: Record<string, unknown> = {}
  if ('status' in updateData && (updateData.status ?? null) !== (storedEmp.status ?? null)) postingPatch.status = updateData.status
  if ('detachment_id' in updateData && (updateData.detachment_id ?? null) !== (storedEmp.detachment_id ?? null)) postingPatch.detachment_id = updateData.detachment_id
  delete updateData.status
  delete updateData.detachment_id

  if (Object.keys(updateData).length === 0 && Object.keys(postingPatch).length === 0) {
    return { error: 'Nothing to update.' }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let updateQuery = (supabase as any).from('employees').update(updateData).eq('id', id)
  if (positionCas) {
    updateQuery = positionCas.storedPosition === null
      ? updateQuery.is('position', null)
      : updateQuery.eq('position', positionCas.storedPosition)
    if (positionCas.storedType) updateQuery = updateQuery.eq('employee_type', positionCas.storedType)
  }
  // The first write also reads the links it committed back (the audit below uses them when the prune fails) and the link version: every result returned after it saved carries it (see withLinksVersion).
  updateQuery = updateQuery.select('id, links_version, user_id, linked_user_ids')
  // A save that carries only a status / store change has no plain columns left to write (the builder above is lazy: never awaited, never sent).
  const { data: updatedRows, error } = Object.keys(updateData).length > 0 ? await updateQuery : { data: null, error: null }

  if (error) return { error: friendlyEmployeeError(error, fields.guard_code), ...fieldOfEmployeeError(error) }
  if (positionCas && !(updatedRows as unknown[] | null)?.length) {
    return { error: POSITION_RECORD_CHANGED_MESSAGE }
  }
  const rawSavedVersion = (updatedRows as Array<{ links_version?: unknown }> | null)?.[0]?.links_version
  let savedLinksVersion = typeof rawSavedVersion === 'number' ? rawSavedVersion : undefined
  // Set when the prune below rewrote the links: the form then adopts the pruned list WITH its version (the version alone would re-post the
  // pruned login and be refused as stale).
  let prunedLinks: SavedLinks | undefined
  // The form adopts this as its new baseline, so this admin's own partial save does not make their next save look stale.
  const withLinksVersion = <T extends object>(r: T): T & { linksVersion?: number; links?: SavedLinks } =>
    savedLinksVersion === undefined ? r : { ...r, linksVersion: savedLinksVersion, ...(prunedLinks ? { links: prunedLinks } : {}) }

  // ── Re-issued guard code: archive the old one as a PREVIOUS code ──────────
  // Only when the admin explicitly ticked the box in EmployeeForm. Deliberately
  // not automatic: most guard_code edits on this form are typo fixes, and a typo
  // archived as a real prior code is indistinguishable from a genuine one to
  // every downstream matcher (invariant #16).
  //
  // The marker EPISODE is the write. `employees.previous_guard_codes` is derived
  // from `employee_employment_episodes` by tr_episodes_sync_array, so writing the
  // array directly would be recomputed away on the next episode touch — that is
  // the exact failure 20260728010600 had to repair. Same shape as every other
  // prior-code marker: dateless, source 'legacy_array', exit_reason
  // 'unknown_legacy' (never flagged by the episode-missing-date anomaly).
  const newGuardCode = (
    typeof updateData.guard_code === 'string' ? updateData.guard_code : (fields.guard_code ?? '')
  ).trim()
  const archiveRequested = formData.get('archive_previous_guard_code') != null
  if (archiveRequested && previousGuardCode && newGuardCode && newGuardCode !== previousGuardCode) {
    // Already archived? Re-inserting would trip the
    // employee_employment_episodes_no_exact_dupes unique index.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: existingMarker } = await (supabase as any)
      .from('employee_employment_episodes')
      .select('id')
      .eq('employee_id', id)
      .eq('guard_code', previousGuardCode)
      .not('exit_reason', 'is', null)
      .limit(1)

    if (!((existingMarker as Array<{ id: string }> | null)?.length)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: markerError } = await (supabase as any)
        .from('employee_employment_episodes')
        .insert({
          employee_id: id,
          guard_code: previousGuardCode,
          start_date: null,
          end_date: null,
          exit_reason: 'unknown_legacy',
          source: 'legacy_array',
          notes: 'previous guard code archived from the employee edit form when the code was re-issued',
        })
      if (markerError) {
        // The employee itself saved. Say so plainly rather than pretending the
        // whole thing failed — and don't leak the raw Postgres message.
        return withLinksVersion({
          error: `Employee saved, but the old guard code ${previousGuardCode} could not be archived as a previous code. Add it on the employment timeline, or try again.`,
        })
      }
      await logAuditEvent({
        action: AUDIT_ACTIONS.employee.archive_guard_code,
        resourceType: 'employees',
        resourceId: id,
        metadata: {
          source: 'edit_employee_form',
          previous_guard_code: previousGuardCode,
          new_guard_code: newGuardCode,
        },
      })
    }
  }

  // E3 fit engine: re-geocode home location when an address field was submitted.
  const addressTouched = ['street', 'barangay', 'city'].some((k) => k in updateData)
  if (addressTouched) {
    try {
      const { geocodeGuardHome } = await import('@/app/dashboard/admin/human-resources/fit/actions')
      await geocodeGuardHome(id, true) // force: address changed
    } catch (e: any) {
      if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
      // non-fatal: the save already succeeded; geocoding can be retried.
    }
  }

  // Reconcile links ↔ emails: drop any link whose profile email no longer
  // appears in the employee's email set (removing an email = "not this account").
  const allEmails = [fields.email, ...fields.emails].filter((e): e is string => !!e)
  // Only a post that carried emails may prune: without them pickPresent leaves the stored emails alone and an empty list here would unlink everything.
  // The accounts the main update left linked (null when it wrote no employees columns): the prune owes only a removal of one of THESE.
  const committedRow = (updatedRows as Array<{ user_id?: string | null; linked_user_ids?: string[] | null }> | null)?.[0]
  const committedLinkIds = committedRow && 'user_id' in committedRow
    ? new Set([...(committedRow.user_id ? [committedRow.user_id] : []), ...(committedRow.linked_user_ids ?? [])])
    : null
  const pruned = emailsPosted ? await pruneStaleLinks(supabase, id, allEmails.map((e) => e.toLowerCase()), savedLinksVersion, committedLinkIds) : null
  // A failed prune is returned below the link audit: the main update already saved any link change, and a retry would no longer see it.
  if (pruned && !('failed' in pruned)) {
    savedLinksVersion = pruned.linksVersion
    prunedLinks = { userId: pruned.userId, linkedUserIds: pruned.linkedUserIds }
  }

  // Audit link changes — only when the LinkedAccountsManager was active.
  // Security-sensitive: who can sign in as this guard.
  if (formData.has('linked_user_ids_present')) {
    // What THIS save left behind, never a re-read (it could fail and look empty, or show another admin's later change): the prune's links when
    // it wrote, else the main update's committed row; a save that wrote no employees columns changed no links.
    const committed = (updatedRows as Array<{ user_id?: string | null; linked_user_ids?: string[] | null }> | null)?.[0]
    const after: LinkSet = pruned && !('failed' in pruned)
      ? { primary: pruned.userId, aliases: pruned.linkedUserIds }
      : committed
        ? { primary: committed.user_id ?? null, aliases: committed.linked_user_ids ?? [] }
        : before
    const { added, removed, primaryChanged } = diffLinkSets(before, after)
    if (added.length || removed.length || primaryChanged) {
      await logAuditEvent({
        action: removed.length && !added.length && !primaryChanged
          ? AUDIT_ACTIONS.user.employee.unlink
          : AUDIT_ACTIONS.user.employee.link,
        resourceType: 'employees',
        resourceId: id,
        metadata: {
          source: 'edit_employee_link_manager',
          added,
          removed,
          primary_before: before.primary,
          primary_after: after.primary,
        },
      })
    }
  }

  if (pruned && 'failed' in pruned) {
    // The removal the admin asked for did not happen (timeout, read error, a concurrent links/emails change): say so instead of redirecting as if it had.
    revalidatePath(LIST_PATH)
    revalidatePath(`/dashboard/admin/human-resources/employees/${id}`)
    revalidatePath('/dashboard/admin/users')
    return withLinksVersion({
      error: Object.keys(postingPatch).length > 0
        ? `${PRUNE_FAILED_MESSAGE} The status and store were not changed.`
        : PRUNE_FAILED_MESSAGE,
    })
  }

  // The posting leg, last (see postingPatch above). A refusal is returned AFTER the repaint below, because the other changes were saved.
  let postingRefusal: { error: string; licenceBlocked?: LicenceBlocked } | null = null
  if (Object.keys(postingPatch).length > 0) {
    const postingReason = normalizeLicenceReason(formData.get('licenceOverrideReason'))
    const postingOverrides = postingReason ? await licenceCheckBlocks(supabase, id, postingPatch) : false
    // A reason given but the check could not run: the posting leg is not sent (see createEmployee).
    const unchecked = postingOverrides === null
    const { data: pr, error: perr } = unchecked ? { data: null, error: null } : await (supabase as any).rpc('hr_apply_employee_posting', {
      p_employee_id: id,
      p_patch: postingPatch,
      p_expected: { status: storedEmp.status ?? null, detachment_id: storedEmp.detachment_id ?? null },
      p_override_reason: postingReason ?? null,
    })
    const reply = (pr ?? {}) as { status?: string; reason?: string; state?: string; licence_expiry_date?: string | null; can_override?: boolean }
    if (unchecked) {
      postingRefusal = { error: "Could not check the person's security licence, so the status and store were not changed. Your other changes were saved. Try again." }
    } else if (perr) {
      postingRefusal = { error: `${friendlyEmployeeError(perr, fields.guard_code)} Your other changes were saved.` }
    } else if (reply.status === 'licence_blocked') {
      const state = reply.state === 'missing' ? 'missing' : 'expired'
      const date = typeof reply.licence_expiry_date === 'string' ? reply.licence_expiry_date : null
      postingRefusal = {
        error: `${licenceBlockMessage(state, date)}. Your other changes were saved; the status and store were not changed. A Deployment editor can post this person with a reason.`,
        licenceBlocked: { unprovable: false, state, date, canOverride: reply.can_override === true },
      }
    } else if (reply.status === 'conflict') {
      postingRefusal = {
        error: reply.reason === 'store_closed'
          ? 'That store is no longer open, so the status and store were not changed. Your other changes were saved.'
          : 'This record changed while you were editing, so the status and store were not changed. Reload and try again. Your other changes were saved.',
      }
    } else if (reply.status !== 'committed') {
      console.error('[updateEmployee] unexpected hr_apply_employee_posting reply', { code: 'reply_shape' })
      postingRefusal = { error: 'The status and store could not be saved. Your other changes were saved. Please try again.' }
    } else if (postingOverrides) {
      void logAuditEvent({ action: AUDIT_ACTIONS.movement.licence_override, resourceType: 'employee', resourceId: id, metadata: { path: 'hr_apply_employee_posting' } }).catch(() => {})
    }
  }

  revalidatePath(LIST_PATH)
  revalidatePath(`/dashboard/admin/human-resources/employees/${id}`)
  revalidatePath('/dashboard/admin/users')
  if (postingRefusal) return withLinksVersion(postingRefusal)
  redirect(`/dashboard/admin/human-resources/employees/${id}`)
}

// A link is removed only on proof: its profile row was read and the row's email is not on the list. A read that errored, got no reply
// or threw leaves every link in place and is reported as not done, so the caller's link audit still runs. Callers have passed
// requireAdmin() + requireSectionEdit('human-resources'); the login emails are read by the server.
async function pruneStaleLinks(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeId: string,
  emailsLower: string[],
  // The links_version the main save left behind. A different one here means someone else changed the links OR the emails since (the version
  // moves on both): an unlink this save still owes is then not written, and the caller is told it did not happen.
  savedVersion: number | undefined,
  // The accounts this save's own main update left linked, or null when it wrote none. Another admin's account linked after that is not an unlink
  // this save owes.
  committedLinkIds: Set<string> | null,
): Promise<{ userId: string | null; linkedUserIds: string[]; linksVersion: number } | { failed: true } | null> {
  try {
    const { data: empRow, error: readError, status: readStatus } = await supabase
      .from('employees')
      .select('user_id, linked_user_ids, links_version')
      .eq('id', employeeId)
      .single()
    if (readError || readStatus === 0) return { failed: true }
    const emp = empRow as { user_id: string | null; linked_user_ids: string[] | null; links_version?: number } | null
    if (!emp) return null

    const allLinkIds = Array.from(new Set([
      ...(emp.user_id ? [emp.user_id] : []),
      ...(emp.linked_user_ids ?? []),
    ]))
    if (allLinkIds.length === 0) return null

    const { data: linkedProfiles, error: profilesError, status: profilesStatus } = await createAdminClient()
      .from('profiles')
      .select('id, email')
      .in('id', allLinkIds)
    // Without the profile emails nothing is proven stale.
    if (profilesError || profilesStatus === 0) return { failed: true }
    const profileEmail = new Map<string, string>()
    for (const p of ((linkedProfiles ?? []) as Array<{ id: string; email: string | null }>)) {
      profileEmail.set(p.id, (p.email ?? '').trim().toLowerCase())
    }

    for (const userId of allLinkIds) {
      if (!profileEmail.has(userId)) console.warn('[employees] linked account has no profile row, link kept', { employeeId, userId })
    }

    const emailSet = new Set(emailsLower)
    const keepLink = (uid: string) => {
      const e = profileEmail.get(uid)
      return e === undefined || (!!e && emailSet.has(e))
    }

    const newUserId = emp.user_id && keepLink(emp.user_id) ? emp.user_id : null
    const newLinkedIds = (emp.linked_user_ids ?? []).filter(keepLink)

    const updates: Record<string, unknown> = {}
    if (newUserId !== emp.user_id) updates.user_id = newUserId
    const prevLinked = emp.linked_user_ids ?? []
    if (newLinkedIds.length !== prevLinked.length || newLinkedIds.some((id, i) => id !== prevLinked[i])) {
      updates.linked_user_ids = newLinkedIds
    }
    if (Object.keys(updates).length > 0) {
      // The version moved since the main save: the record was edited meanwhile (links or emails), so an unlink this save owes is left undone.
      // Owed = a stale account the main update itself left linked; an account added after it is someone else's and stays, with no error.
      if (savedVersion !== undefined && emp.links_version !== savedVersion) {
        const owed = allLinkIds.some((uid) => !keepLink(uid) && (committedLinkIds === null || committedLinkIds.has(uid)))
        return owed ? { failed: true } : null
      }
      // Carries the version it read: a change between the read and this write is refused (employee_links_changed) and the unlink stays undone.
      if (typeof emp.links_version === 'number') updates.links_version = emp.links_version
      const { data: written, error: pruneError } = await supabase.from('employees').update(updates).eq('id', employeeId).select('links_version')
      const version = (written as Array<{ links_version?: unknown }> | null)?.[0]?.links_version
      // employee_links_changed (a concurrent links or emails change) and any other failure both left the removal undone: reported as not done.
      if (pruneError) return { failed: true }
      if (typeof version !== 'number') return { failed: true }
      return { userId: newUserId, linkedUserIds: newLinkedIds, linksVersion: version }
    }
    return null
  } catch (error) {
    console.error('[employees] linked account prune threw', { employeeId, error })
    return { failed: true }
  }
}

// When the admin picks a profile in the "Linked Account" dropdown but the
// emails widget hasn't been updated to include that profile's email, fold
// the linked profile's email into fields.emails. Without this, the picker
// path writes employees.user_id correctly but leaves the email list out of
// sync with the linked auth account.
// Returns false when the login could not be read: the caller refuses the save before writing anything, because a save without that
// email lets pruneStaleLinks unlink the login. Read by the server, after the caller's requireAdmin() + requireSectionEdit().
async function mergeLinkedProfileEmail(fields: ReturnType<typeof parseEmployee>): Promise<boolean> {
  if (!fields.user_id) return true
  let profile: { email: string | null } | null
  try {
    const { data, error, status } = await createAdminClient()
      .from('profiles')
      .select('email')
      .eq('id', fields.user_id)
      .maybeSingle()
    if (error || status === 0) {
      console.error('[employees] linked login read failed', { error })
      return false
    }
    profile = data as { email: string | null } | null
  } catch (error) {
    console.error('[employees] linked login read threw', { error })
    return false
  }
  const linked = (profile?.email ?? '').trim().toLowerCase()
  if (!linked) return true
  const known = new Set(
    [fields.email, ...fields.emails]
      .filter((e): e is string => !!e)
      .map((e) => e.toLowerCase()),
  )
  if (known.has(linked)) return true
  if (!fields.email) {
    // No primary set yet — promote the linked email to primary.
    fields.email = linked
  } else {
    fields.emails = [...fields.emails, linked]
  }
  return true
}

const ACCOUNT_ALREADY_LINKED_MESSAGE = 'This login is already linked to another employee. Unlink it there first.'
const ACCOUNT_NOT_FOUND_MESSAGE = 'This login no longer exists.'
const RETRY_MESSAGE = 'Another change was in progress. Try again.'
/** True when the licence check says this write is a posting that `enforce` would refuse without a reason, i.e. a reason given with it
 *  really overrides something; null when the check could not run (the caller stops: an override must never commit unlogged). */
async function licenceCheckBlocks(
  supabase: unknown,
  employeeId: string | null,
  patch: Record<string, unknown>,
): Promise<boolean | null> {
  const pre = await precheckLicencePosting(supabase as never, employeeId, patch)
  if (!pre.ok) {
    console.error('[employees] licence pre-check failed, write refused', { kind: 'licence_check' })
    return null
  }
  return pre.check.enforced
}

/** The form field a save error belongs to, so the form can show it under that field (the top banner still carries it). */
export type EmployeeFormField = 'first_name' | 'last_name' | 'position' | 'guard_code'

function fieldOfEmployeeError(error: { code?: string; message: string }): { field?: EmployeeFormField } {
  return error.code === '23505' && error.message.includes('employees_guard_code_unique') ? { field: 'guard_code' } : {}
}

function friendlyEmployeeError(
  error: { code?: string; message: string },
  guardCode: string | null
): string {
  if (isLicenceBlockError(error)) return licenceRaisedMessage(error)
  if (error.code === '23505' && error.message.includes('employees_guard_code_unique')) {
    return guardCode
      ? `Guard code "${guardCode}" is already in use by another employee.`
      : 'Guard code is already in use by another employee.'
  }
  // trg_employees_one_holder_per_account (20261230100000): fixed sentences, never the raw exception text.
  if (error.code === 'P0001' && /^account_already_linked/.test(error.message)) return ACCOUNT_ALREADY_LINKED_MESSAGE
  if (error.code === 'P0001' && /^account_not_found/.test(error.message)) return ACCOUNT_NOT_FOUND_MESSAGE
  // trg_employees_links_version (20270120120000): the form's link list is older than the stored one; nothing was written.
  if (error.code === 'P0001' && /^employee_links_changed/.test(error.message)) return LINKS_CHANGED_MESSAGE
  // A lock cycle with another writer (offboarding, an account link): Postgres aborted this side, nothing was written.
  if (error.code === '40P01') return RETRY_MESSAGE
  // userFacingDbError keeps the retired-ref sentences and the authored P0001 / app-code text; any other database text becomes this fixed copy.
  return userFacingDbError(error, 'Could not save the employee. Please try again.')
}

export async function deleteEmployee(id: string): Promise<void> {
  // See createEmployee for why this pairing and this section key. This one
  // throws rather than returning { error } — the action is `Promise<void>` and
  // its caller (DeleteButton, bound in [id]/edit/page.tsx) already expects a
  // throw, so widening the shape to carry the denial would be the wrong fix.
  // Same as the sibling payroll-periods/actions.ts:deletePayrollPeriod.
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  // Lock order, an ACCEPTED EXCEPTION (#2560, migration 20270105100000): this ONE statement locks the employee row, then the FK cascade
  // locks the guard's employee_document_records rows. doc201_manual_license_write with source_record (record FOR SHARE, then employee) and
  // doc201_apply_import_writes (records, then employees) take the opposite order, so a delete racing either can deadlock (40P01): Postgres
  // aborts ONE side, nothing is half-written (the guard stays with the licence write, or is gone and the write fails), and both other callers
  // answer with fixed retry text. Not reordered: that needs a SECURITY DEFINER delete RPC re-implementing every gate below.
  // supabase-js resolves with { error } instead of throwing: read it, or a refused delete redirects to the
  // list as if the employee were gone. A foreign-key refusal means movements / payroll still point at them.
  const { data: deleted, error } = await supabase.from('employees').delete().eq('id', id).select('id')
  if (error) {
    // The cascade onto sa_soundoffs hit the settled-period freeze: settled SA payroll history is never deleted with the employee [F1].
    if (parseSoundoffGuardError(error)?.kind === 'settled') throw new Error(EMPLOYEE_SETTLED_HISTORY_MESSAGE)
    throw new Error(
      error.code === '23503'
        ? 'This employee has linked records and cannot be deleted.'
        : 'Could not delete the employee — try again.',
    )
  }
  // RLS filters a denied (or already-deleted) row to 0 rows with NO error — without this it redirects as success.
  if (!deleted || deleted.length === 0) {
    throw new Error('Could not delete the employee — they may already be deleted, or you may not have access. Reload and try again.')
  }
  revalidatePath(LIST_PATH)
  redirect(LIST_PATH)
}
