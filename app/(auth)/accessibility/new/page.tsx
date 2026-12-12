import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { getAuthUser } from '@/lib/auth'
import { sanitizeNextPath } from '@/lib/safe-redirect'
import AccessibilityForm from './AccessibilityForm'
import { loadGuardCityOptions } from './load-cities'
import { loadAccessibilityFormSettings } from '@/lib/accessibility/form-settings-server'
import { loadOwnOpenCase } from '@/lib/accessibility/address-check/guard-case'

export const metadata = { title: 'File Accessibility Report' }


export default async function NewAccessibilityReportPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>
}) {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Where the gate intercepted this guard (set by middleware). Re-validated
  // here rather than trusted, because the form is reachable by typing the URL
  // — the middleware is not the only way in.
  const { next } = await searchParams
  const nextPath = sanitizeNextPath(Array.isArray(next) ? next[0] : next)

  // The user's employee record may be linked via primary user_id OR via the
  // linked_user_ids array (additional Google accounts on the same guard).
  const { data: own } = await supabase
    .from('employees')
    .select('id, full_name, guard_code')
    .or(`user_id.eq.${user.id},linked_user_ids.cs.{${user.id}}`)
    .limit(1)
    .maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>()

  if (!own) {
    // Middleware should normally prevent this, but if anything slips through
    // (no linked employee yet) bounce back to the holding page rather than
    // showing a broken form.
    redirect('/pending')
  }

  // The ten fields this form pre-fills are closed to every signed-in user by the
  // employees column grant — a guard cannot read them even about themselves.
  // The service-role read above is scoped to the row the session query just
  // proved this account owns, so the ownership check IS the filter; nothing here
  // can name an id the caller did not resolve from their own auth.uid().
  const pii = await loadOneEmployeePii(
    own.id,
    ['contact_number', 'civil_status', 'street', 'barangay', 'city',
      'mode_of_transportation', 'travel_time_to_detachment', 'travel_time_home',
      'children_visit_frequency', 'spouse_visit_frequency'],
    "the caller's own row — matched on user_id / linked_user_ids immediately above",
  )
  // Spelled out rather than spread: the helper's return type makes every
  // field optional, and the form's Employee type wants `string | null`.
  const emp = {
    ...own,
    contact_number: pii?.contact_number ?? null,
    civil_status: pii?.civil_status ?? null,
    street: pii?.street ?? null,
    barangay: pii?.barangay ?? null,
    city: pii?.city ?? null,
    mode_of_transportation: pii?.mode_of_transportation ?? null,
    travel_time_to_detachment: pii?.travel_time_to_detachment ?? null,
    travel_time_home: pii?.travel_time_home ?? null,
    children_visit_frequency: pii?.children_visit_frequency ?? null,
    spouse_visit_frequency: pii?.spouse_visit_frequency ?? null,
  }

  const [{ options: cityOptions, degraded: cityDegraded }, { settings }, ownCase] = await Promise.all([
    loadGuardCityOptions(),
    // Never blocks the guard: an unreadable or missing settings row is the built-in form.
    loadAccessibilityFormSettings(),
    // HR's open address case for the employee whose form this is (the same employee the action files for): the form then shows the notice and a read-only address
    loadOwnOpenCase(user.id, own.id),
  ])

  return <AccessibilityForm employee={emp} settings={settings} cityOptions={cityOptions} cityDegraded={cityDegraded} nextPath={nextPath} ownCase={ownCase} />
}
