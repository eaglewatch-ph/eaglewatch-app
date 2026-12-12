'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { canonicalizeTravelTime } from '@/lib/accessibility/travel-capture'

export async function deleteAccessibilityReport(
  _prev: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const id = formData.get('id') as string
  if (!id) return { error: 'Missing report id.' }

  const { data: rec } = await supabase
    .from('accessibility_reports')
    .select('id, submitted_by, employee_id')
    .eq('id', id)
    .maybeSingle<{ id: string; submitted_by: string | null; employee_id: string }>()
  if (!rec) return { error: 'Report not found.' }

  // The old check here was `profiles.roles.includes('admin')` — the LEGACY
  // blanket bit auto-injected for every admin tier (CLAUDE.md invariant #18),
  // which never consults admin_section_restrictions. That let an admin whose
  // `deployment` classification is denied write access still delete another
  // guard's accessibility report — a record containing address, civil
  // status, and contact number. requireSectionEdit('deployment') consults
  // the classification matrix instead, but by design it also returns
  // `{ok:true}` for any NON-admin caller (the action's own role check is
  // supposed to authorize those) — so it must be paired with
  // `.access.isAdmin`, not used bare, or a signed-in guard's delete would
  // silently start working too.
  const editGate = await requireSectionEdit('deployment')
  const isDeploymentAdmin = editGate.ok && editGate.access.isAdmin
  const allowed = rec.submitted_by === user.id || isDeploymentAdmin
  if (!allowed) return { error: 'You do not have permission to delete this report.' }

  const { error } = await supabase.from('accessibility_reports').delete().eq('id', id)
  // 23503: the report has an address check (F6). The check and its HR case are the record, so the report cannot go (foreign key, NO ACTION).
  if (error?.code === '23503') return { error: 'This update is part of a supervisor address check and can\'t be deleted.' }
  if (error) return { error: error.message }

  revalidatePath('/dashboard/admin/deployment/accessibility')
  revalidatePath(`/dashboard/admin/human-resources/employees/${rec.employee_id}`)
  redirect('/dashboard/admin/deployment/accessibility?flash=accessibility_deleted')
}

const FIELD_KEYS = [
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
] as const
type FieldKey = typeof FIELD_KEYS[number]

function norm(v: FormDataEntryValue | null): string {
  return (typeof v === 'string' ? v : '').trim()
}

/**
 * Same contract as the guard-side action: normalise the travel-time claim to
 * the canonical `"NN mins"` form when it's readable, keep the raw text when
 * it isn't — and apply it to BOTH sides of the changed-fields diff so a pure
 * re-format never shows up as "Confirmed Changes".
 */
function normTravel(v: FormDataEntryValue | string | null | undefined): string {
  const text = typeof v === 'string' ? v.trim() : ''
  return canonicalizeTravelTime(text) ?? text
}

function showsChildrenQ(civil: string): boolean {
  return civil === 'married' || civil === 'separated'
}
function showsSpouseQ(civil: string): boolean {
  return civil === 'married'
}

export async function updateAccessibilityReport(
  _prev: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const id = formData.get('id') as string
  if (!id) return { error: 'Missing report id.' }

  const { data: rec } = await supabase
    .from('accessibility_reports')
    .select('id, submitted_by, employee_id')
    .eq('id', id)
    .maybeSingle<{ id: string; submitted_by: string | null; employee_id: string }>()
  if (!rec) return { error: 'Report not found.' }

  // Same fix as deleteAccessibilityReport above: replace the legacy blanket
  // 'admin' role bit (bypasses admin_section_restrictions) with
  // requireSectionEdit('deployment'), paired with `.access.isAdmin` so a
  // non-admin caller doesn't inherit write access from the pass-through.
  const editGate = await requireSectionEdit('deployment')
  const isDeploymentAdmin = editGate.ok && editGate.access.isAdmin
  const allowed = rec.submitted_by === user.id || isDeploymentAdmin
  if (!allowed) return { error: 'You do not have permission to edit this report.' }

  const civil = norm(formData.get('civil_status'))
  const next: Record<FieldKey, string> = {
    contact_number:            norm(formData.get('contact_number')),
    civil_status:              civil,
    address_line_1:            norm(formData.get('address_line_1')),
    address_line_2:            norm(formData.get('address_line_2')),
    city:                      norm(formData.get('city')),
    mode_of_transportation:    norm(formData.get('mode_of_transportation')),
    travel_time_to_detachment: normTravel(formData.get('travel_time_to_detachment')),
    travel_time_home:          normTravel(formData.get('travel_time_home')),
    children_visit_frequency:  showsChildrenQ(civil) ? norm(formData.get('children_visit_frequency')) : '',
    spouse_visit_frequency:    showsSpouseQ(civil)   ? norm(formData.get('spouse_visit_frequency'))   : '',
  }

  // Recompute had_changes / changed_fields against the report's prior
  // snapshot so the audit trail stays accurate after an edit.
  const { data: cur } = await supabase
    .from('accessibility_reports')
    .select('contact_number, civil_status, address_line_1, address_line_2, city, mode_of_transportation, travel_time_to_detachment, travel_time_home, children_visit_frequency, spouse_visit_frequency')
    .eq('id', id)
    .single<Record<FieldKey, string | null>>()

  const TRAVEL_KEYS: FieldKey[] = ['travel_time_to_detachment', 'travel_time_home']
  const changed: FieldKey[] = FIELD_KEYS.filter((k) => {
    const before = TRAVEL_KEYS.includes(k) ? normTravel(cur?.[k] ?? '') : norm(cur?.[k] ?? '')
    return before !== next[k]
  })

  // An update that has a supervisor address check keeps the address it was checked with (the "Confirmed by" label and HR's case are about that address): an edit
  // that changes the address is refused, any other field can still be edited. The check table is service-role only, hence the admin client.
  if (changed.some((k) => k === 'address_line_1' || k === 'address_line_2' || k === 'city')) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: check, error: checkErr } = await (createAdminClient() as any)
      .from('accessibility_address_checks').select('report_id').eq('report_id', id).maybeSingle()
    if (checkErr) return { error: "Couldn't check this update. Please try again." }
    if (check) return { error: "This update is part of a supervisor address check, so its address can't be changed." }
  }

  const { error } = await (supabase as unknown as {
    from: (t: string) => {
      update: (v: Record<string, unknown>) => {
        eq: (col: string, val: string) => Promise<{ error: { message: string } | null }>
      }
    }
  })
    .from('accessibility_reports')
    .update({
      contact_number:            next.contact_number || null,
      civil_status:              next.civil_status   || null,
      address_line_1:            next.address_line_1 || null,
      address_line_2:            next.address_line_2 || null,
      city:                      next.city           || null,
      mode_of_transportation:    next.mode_of_transportation || null,
      travel_time_to_detachment: next.travel_time_to_detachment || null,
      travel_time_home:          next.travel_time_home || null,
      children_visit_frequency:  next.children_visit_frequency || null,
      spouse_visit_frequency:    next.spouse_visit_frequency || null,
      had_changes:               changed.length > 0,
      changed_fields:            changed,
    })
    .eq('id', id)
  if (error) return { error: error.message }

  revalidatePath(`/dashboard/admin/deployment/accessibility/${id}`)
  revalidatePath('/dashboard/admin/deployment/accessibility')
  redirect(`/dashboard/admin/deployment/accessibility/${id}?flash=accessibility_updated`)
}
