'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { sanitizeNextPath, withQueryParam } from '@/lib/safe-redirect'
import { canonicalizeTravelTime } from '@/lib/accessibility/travel-capture'
import { LOCKED_FIELDS, type FormFieldKey } from '@/lib/accessibility/form-settings'
import { loadAccessibilityFormSettings } from '@/lib/accessibility/form-settings-server'
import { readOwnOpenCase } from '@/lib/accessibility/address-check/guard-case'
import { CASE_CLOSED_RELOAD, CASE_OPEN_RELOAD, SENT_CASE_OPEN_RELOAD, SENT_CHECK_RELOAD } from '@/lib/accessibility/address-check/own-case-text'

// Diff / RPC order (unchanged): the stored changed_fields lists follow this order.
const FIELD_KEYS: FormFieldKey[] = [
  'contact_number',
  'civil_status',
  'address_line_1',
  'address_line_2',
  'city',
  'mode_of_transportation',
  'travel_time_to_detachment',
  'travel_time_home',
  'children_visit_frequency',
  'spouse_visit_frequency',
]

type FieldKey = FormFieldKey

const ADDRESS_KEYS: ReadonlySet<FieldKey> = new Set<FieldKey>(['address_line_1', 'address_line_2', 'city'])

// Form-field name → employees-table column. address_line_1/2 map onto the
// existing street/barangay columns; everything else is named the same.
const TO_EMP_COL: Record<FieldKey, string> = {
  contact_number:            'contact_number',
  civil_status:              'civil_status',
  address_line_1:            'street',
  address_line_2:            'barangay',
  city:                      'city',
  mode_of_transportation:    'mode_of_transportation',
  travel_time_to_detachment: 'travel_time_to_detachment',
  travel_time_home:          'travel_time_home',
  children_visit_frequency:  'children_visit_frequency',
  spouse_visit_frequency:    'spouse_visit_frequency',
}

// Family-visit fields are only meaningful for these civil statuses.
function showsChildrenQ(civil: string): boolean {
  return civil === 'married' || civil === 'separated'
}
function showsSpouseQ(civil: string): boolean {
  return civil === 'married'
}

/**
 * The guard's own employee row is locked while a roster import chunk writes it (and the other way round); the RPC waits at most 5 s
 * (lock_timeout) and then raises 55P03 (or 57014 when the statement timeout fires first). Nothing was saved: a fixed sentence, never the
 * database text.
 */
const ACCESSIBILITY_BUSY_MESSAGE = 'The guard list is being updated. Please try again in a minute.'

function norm(v: string | null | undefined): string {
  return (v ?? '').trim()
}

// The visible address input drops line breaks from its default value, so ONLY "did the guard edit the visible field" (posted vs the rendered baseline) compares with CR / LF removed.
// Every other address comparison is exact: the hidden rendered_enc_ copy is posted percent-encoded (a form submit turns each LF into CRLF, but not inside %0A), so it comes back byte for
// byte, and a stored value with a line break must not equal a different one that merely lacks it.
function nl(v: string | null | undefined): string {
  return norm(v).replace(/[\r\n]/g, '')
}

/**
 * Travel-time fields are captured by `TravelDurationInput`, which posts the
 * canonical `"NN mins"` form — but the hidden field is client-supplied like
 * any other, and the stored side may still hold a decade of legacy free text.
 * Normalise whatever we can read; never destroy a claim we can't.
 *
 * Applied to BOTH sides of the changed-fields diff below: without that, every
 * guard's first post-deploy confirmation would re-format `"30.0"` -> `"30 mins"`
 * and light up "Confirmed Changes" on their profile when nothing changed.
 */
function normTravel(v: string | null | undefined): string {
  return canonicalizeTravelTime(v) ?? norm(v)
}

// authz-ok: self-scoped — re-fetches the employee row and checks
// emp.user_id === user.id || linked_user_ids.includes(user.id) before use;
// the write goes through the submit_accessibility_report RPC which
// re-checks ownership server-side.
export async function submitAccessibilityReport(
  _prev: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const employeeId = (formData.get('employee_id') as string | null) ?? ''
  if (!employeeId) return { error: 'Missing employee reference. Please refresh and try again.' }

  // Re-fetch the employee to (a) confirm this user owns it and (b) diff
  // against the persisted values rather than a client-side snapshot.
  const { data: owner, error: empErr } = await supabase
    .from('employees')
    .select('id, user_id, linked_user_ids')
    .eq('id', employeeId)
    .maybeSingle<{ id: string; user_id: string | null; linked_user_ids: string[] | null }>()
  if (empErr) return { error: empErr.message }
  if (!owner) return { error: 'Employee record not found.' }

  const ownsRow =
    owner.user_id === user.id ||
    (owner.linked_user_ids ?? []).includes(user.id)
  if (!ownsRow) return { error: 'You can only submit reports for your own record.' }

  // Only now, once the row is proved to be this caller's own, read the ten
  // persisted values to diff against. They are closed to every signed-in user by
  // the employees column grant — a guard cannot read them even about themselves —
  // so this is a service-role read, deliberately placed BELOW the ownership
  // check rather than merged into the query above.
  const emp = {
    ...owner,
    ...(await loadOneEmployeePii(
      employeeId,
      ['contact_number', 'civil_status', 'street', 'barangay', 'city',
        'mode_of_transportation', 'travel_time_to_detachment', 'travel_time_home',
        'children_visit_frequency', 'spouse_visit_frequency'],
      'the ownership check immediately above — user_id / linked_user_ids match auth.uid()',
    ) ?? {}),
  }

  // Diff against current employees row
  const current: Record<FieldKey, string> = {
    contact_number:            norm(emp.contact_number),
    civil_status:              norm(emp.civil_status),
    address_line_1:            norm(emp.street),
    address_line_2:            norm(emp.barangay),
    city:                      norm(emp.city),
    mode_of_transportation:    norm(emp.mode_of_transportation),
    travel_time_to_detachment: normTravel(emp.travel_time_to_detachment),
    travel_time_home:          normTravel(emp.travel_time_home),
    children_visit_frequency:  norm(emp.children_visit_frequency),
    spouse_visit_frequency:    norm(emp.spouse_visit_frequency),
  }

  // The admin-editable form rules, read server-side (never from the post). Unreadable or missing settings give the built-in form,
  // i.e. today's required list: a guard is never blocked by the settings.
  const { settings } = await loadAccessibilityFormSettings()

  // Submit rules, per key in this order (the form posts every field it shows, a blank one as ""):
  //   1. children / spouse the posted civil status does not ask => "" (beats everything, even an admin-hidden field);
  //   2. a LOCKED key (contact number, civil status) must be posted and non-empty;
  //   3. a key that was not posted (hidden when the form rendered, or an out-of-date form) keeps the stored value, unless that is empty while the key is Required now: then a refresh message. The RPC is sent NULL for it, never the value read here: it resolves the value from the locked row, so an admin edit committed since this read is neither overwritten nor recorded stale;
  //   4. a key posted while it is HIDDEN now (the form still showed it; owner decision 2026-11-24) refuses the submit with the stale-form sentence, whatever was posted: nothing is written and the admin's value stands. Otherwise a posted key keeps what the guard sent; it must be non-empty only if it is Required in the CURRENT settings.
  // F6: while HR has an OPEN address case for this guard (or the form that was posted was rendered locked) the three address fields are not the guard's to change:
  //   they are never read from the post, never checked as Required here, and the RPC is sent NULL for them (it keeps the locked row's address, and applies the same rule on its
  //   own while a case is open). A post that says it was locked while the case has closed since also sends NULL: the on-file address stands and the report is filed.
  const { openCase, failed: caseReadFailed } = await readOwnOpenCase(user.id, emp.id)
  const addressLocked = openCase !== null || formData.get('address_locked') === '1'
  // An open case but a form rendered without the lock (before the flag, or the case lookup failed then): an address typed into it would be dropped by the RPC and still read
  // as saved, so a post whose address differs from the one on file is refused with a reload sentence. A post that carries the on-file address is filed as locked.
  if (openCase !== null && formData.get('address_locked') !== '1'
      && [...ADDRESS_KEYS].some((k) => formData.has(k) && norm(formData.get(k) as string) !== current[k])) return { error: CASE_OPEN_RELOAD }
  // The rendered_enc_ baselines (percent-encoded by the form), decoded once. A value that is not valid percent-encoding was not written by the form: the stale-form sentence. The old
  // raw rendered_ name is never read: a form from before the encoding posts a raw value there that would decode into a different address, so it counts as no baseline (below).
  const STALE_FORM = 'The form changed. Refresh the page and try again.'
  const rendered = new Map<FieldKey, string>()
  for (const k of ADDRESS_KEYS) {
    if (!formData.has(`rendered_enc_${k}`)) continue
    try { rendered.set(k, norm(decodeURIComponent(formData.get(`rendered_enc_${k}`) as string))) } catch { return { error: STALE_FORM } }
  }
  // An address field edited on a form whose rendered address no longer matches the one on file (HR restored or an admin changed it since): the typed part was written for the
  // shown address, so keeping the other fields from the on-file one would save a mix of two addresses. Refuse with a reload; a wholly unedited address is kept as on file (below).
  if (!addressLocked
      && [...ADDRESS_KEYS].some((k) => formData.has(k) && rendered.has(k) && nl(formData.get(k) as string) !== nl(rendered.get(k)))
      && [...ADDRESS_KEYS].some((k) => rendered.has(k) && rendered.get(k) !== current[k])) {
    return { error: STALE_FORM }
  }
  // An address key posted WITHOUT its rendered_enc_ baseline (a form from before the baseline existed, or before it was encoded) that differs from the stored one: the action cannot know what the guard saw, so it must not
  // claim the stored value was shown (the RPC would then accept it and write the obsolete value over a correction). Refuse; a key that was not posted keeps the stored value as before.
  if (!addressLocked
      && [...ADDRESS_KEYS].some((k) => formData.has(k) && !rendered.has(k) && norm(formData.get(k) as string) !== current[k])) {
    return { error: STALE_FORM }
  }
  const civil = norm(formData.get('civil_status') as string)
  const submitted = {} as Record<FieldKey, string>
  const keptKeys = new Set<FieldKey>()
  for (const k of FIELD_KEYS) {
    if (addressLocked && ADDRESS_KEYS.has(k)) { submitted[k] = current[k]; keptKeys.add(k); continue }
    if (k === 'children_visit_frequency' && !showsChildrenQ(civil)) { submitted[k] = ''; continue }
    if (k === 'spouse_visit_frequency' && !showsSpouseQ(civil)) { submitted[k] = ''; continue }
    const isTravel = k === 'travel_time_to_detachment' || k === 'travel_time_home'
    const posted = norm(formData.get(k) as string)
    const value = isTravel ? normTravel(formData.get(k) as string) : posted
    if (LOCKED_FIELDS.has(k)) {
      if (!value) return { error: `Please fill in ${settings.fields[k].label}.` }
      submitted[k] = value
      continue
    }
    if (formData.has(k) && settings.fields[k].status === 'hidden') return { error: 'The form changed. Refresh the page and try again.' }
    // An address field posted exactly as the form rendered it was not edited by the guard: the on-file address stands (the RPC is sent NULL), so a form opened before a case
    // closed cannot write its old address back over HR's ruling.
    if (ADDRESS_KEYS.has(k) && formData.has(k) && rendered.has(k) && nl(posted) === nl(rendered.get(k))) {
      if (!current[k] && settings.fields[k].status === 'required') return { error: `Please fill in ${settings.fields[k].label}.` }
      submitted[k] = current[k]; keptKeys.add(k); continue
    }
    if (!formData.has(k)) {
      // Not posted and nothing stored: the form this guard saw predates a Required change, so a null answer must not be filed.
      if (!current[k] && settings.fields[k].status === 'required') return { error: `The form changed. Refresh the page and fill in ${settings.fields[k].label}.` }
      submitted[k] = current[k]; keptKeys.add(k); continue
    }
    if (!value && settings.fields[k].status === 'required') return { error: `Please fill in ${settings.fields[k].label}.` }
    submitted[k] = value
  }

  // NULL = "the form did not ask for this field": the RPC keeps the locked row's value (see rule 3).
  const rpcValue = (k: FieldKey): string | null => (keptKeys.has(k) ? null : submitted[k])

  const changed: FieldKey[] = FIELD_KEYS.filter((k) => current[k] !== submitted[k])
  // The guard typed an address that the RPC will write unless a case opens first. With the case read failed there is no telling whether one is open: refuse rather than file.
  const typedAddressKeys = changed.filter((k) => ADDRESS_KEYS.has(k) && !keptKeys.has(k))
  const addressSent = typedAddressKeys.length > 0
  if (addressSent && caseReadFailed) return { error: ACCESSIBILITY_BUSY_MESSAGE }

  // The address the form showed the guard (the posted rendered_enc_* values, decoded; the row read above for a key the form did not render). The RPC compares it with the LOCKED row and refuses
  // when an admin changed the address between this read and the lock, so the typed part is never written over, or mixed with, a different address. NULL = nothing typed to protect.
  // The decoded rendered copy is exact, and equals the stored value when it is unchanged (checked above), so the RPC's comparison with the locked row holds byte for byte.
  const expected = (k: FieldKey): string | null => {
    if (!addressSent) return null
    return rendered.get(k) ?? current[k]
  }

  // employees is admin-write only via RLS, so this single SECURITY DEFINER
  // RPC does both halves atomically: update the canonical employees row
  // (when there are changes) and insert the immutable accessibility_reports
  // snapshot. Trigger bumps profiles.last_accessibility_at on insert.
  const { data: reportId, error: rpcErr } = await (supabase as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: string | null; error: { message: string; code?: string } | null }>
  }).rpc('submit_accessibility_report', {
    p_employee_id:               emp.id,
    p_contact_number:            rpcValue('contact_number'),
    p_civil_status:              rpcValue('civil_status'),
    p_address_line_1:            rpcValue('address_line_1'),
    p_address_line_2:            rpcValue('address_line_2'),
    p_city:                      rpcValue('city'),
    p_mode_of_transportation:    rpcValue('mode_of_transportation'),
    p_travel_time_to_detachment: rpcValue('travel_time_to_detachment'),
    p_travel_time_home:          rpcValue('travel_time_home'),
    p_children_visit_frequency:  rpcValue('children_visit_frequency'),
    p_spouse_visit_frequency:    rpcValue('spouse_visit_frequency'),
    p_had_changes:               changed.length > 0,
    p_changed_fields:            changed,
    p_expected_line_1:           expected('address_line_1'),
    p_expected_line_2:           expected('address_line_2'),
    p_expected_city:             expected('city'),
  })
  if (rpcErr) {
    if (rpcErr.code === '55P03' || rpcErr.code === '57014') return { error: ACCESSIBILITY_BUSY_MESSAGE }
    // a locked post whose case closed before the filing: the on-file address then fails Required (the RPC names the field): the guard must reload to type it
    const required = /^The form changed\. Refresh the page and fill in (.+)\.$/.exec(rpcErr.message)
    if (addressLocked && required) {
      const labels = new Set<string>(['Line 1', 'Line 2', 'City', ...[...ADDRESS_KEYS].map((k) => settings.fields[k].label)])
      if (labels.has(required[1])) return { error: CASE_CLOSED_RELOAD }
    }
    return { error: rpcErr.message }
  }

  // A flag can commit between the read above and the RPC taking its lock: the RPC then keeps the address on file and still files the report. Only the filing transaction knows what it
  // applied, and the report row it wrote says so: its changed_fields lists the address keys it wrote. Read that row (by the id the RPC returned) only when a typed address was sent:
  // not listed = kept the address on file (a case was open at the lock); unreadable = unknown. Either way the report is filed, and the sentence says so.
  if (addressSent) {
    // authz-ok: the id is the report this call's RPC just returned for the caller's own employee row; the read is service-role because the table is closed to a guard's session.
    const { data: filed, error: filedErr } = reportId
      ? await (createAdminClient() as unknown as {
          from: (t: string) => { select: (c: string) => { eq: (c: string, v: string) => { maybeSingle: () => Promise<{ data: { changed_fields: string[] | null } | null; error: unknown }> } } }
        }).from('accessibility_reports').select('changed_fields').eq('id', reportId).maybeSingle()
      : { data: null, error: null }
    if (filedErr || !filed) return { error: SENT_CHECK_RELOAD }
    if (!typedAddressKeys.every((k) => (filed.changed_fields ?? []).includes(k))) return { error: SENT_CASE_OPEN_RELOAD }
  }

  // Land the guard back where the gate intercepted them, not on the dashboard
  // root. Re-validated here (never trusted from the form body) — the hidden
  // field is client-supplied like any other, so this is the enforcing check,
  // not a second opinion.
  const dest = sanitizeNextPath(formData.get('next') as string | null) ?? '/dashboard'

  revalidatePath('/dashboard')
  if (dest !== '/dashboard') revalidatePath(dest.split('?')[0])
  redirect(withQueryParam(dest, 'flash', 'accessibility_submitted'))
}
