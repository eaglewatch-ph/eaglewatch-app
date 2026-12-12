import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import EmployeeForm from '../../new/EmployeeForm'
import { updateEmployee, deleteEmployee } from '../../actions'
import DeleteButton from '../DeleteButton'
import type { Employee } from '@/types/master-lists'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import type { LinkedAccountMeta } from '../../LinkedAccountsManager'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { readEmployeeEditHistory } from '@/lib/employees/edit-history'
import { lastEditOf, type LastEdit } from '@/lib/employees/edit-history-pure'
import LastEditedLine from '@/components/admin/profile/LastEditedLine'
import { listPriorEmployment } from '../prior-employment/queries'
import PriorEmploymentEditor from '../prior-employment/PriorEmploymentEditor'
import { employeeNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await employeeNameForTitle(id)
  return { title: name ? `Edit — ${name}` : 'Edit Employee' }
}


// Every public.employees column the edit form round-trips. Derived from the
// field set employee-form-parse.ts parses back out of the FormData, unioned
// with every `dv.<column>` / `name="<column>"` binding in new/EmployeeForm.tsx
// (the form receives this row whole as `defaultValues`), plus the home-geocode
// fields the form reads through an `as any` cast that the other greps miss.
// Replaces a `select('*')`.
//
// Deliberately GENEROUS where the two derivations disagree: a column dropped
// here renders as an EMPTY input, and an empty input that the user then saves
// writes the blank back. Over-selecting costs a few bytes; under-selecting is
// silent data loss. The next PR moves this read to the service-role client
// behind the requireAdmin() gate above, so this list does not constrain the
// column grant either way.
const EMPLOYEE_EDIT_COLUMNS =
  'id, user_id, employee_type, guard_code, is_non_confirming, first_name, ' +
  'middle_name, last_name, suffix, full_name, gender, birth_date, ' +
  'height_feet, height_inches, civil_status, religion, educational_attainment, employment_type, ' +
  'photo_url, contact_number, street, barangay, city, province, ' +
  'postal_code, store_id, detachment_id, position, shift, gss_number, ' +
  'status, address_is_current, mode_of_transportation, travel_time, address_is_confirmed, build, ' +
  'personality, writing, temporary_residence, frequency_of_seeing_wife, father_name, father_occupation, ' +
  'mother_name, mother_occupation, sss_number, bir_tin, philhealth_prn, hdmf_id, ' +
  'atm_bank_name, atm_number, atm_card_number, start_date, end_date, net_worth, ' +
  'with_atm, latest_uniform_release, latest_vitamins_release, distance_from_home, pre_orientation_score, supervisor_appraisal_score, ' +
  'regularization_date, email, emails, linked_user_ids, language, skills, ' +
  'health, latitude, longitude, geocode_precision, links_version'

/** The "Last edited by" line under the heading: the same audience as the history panel (admin + view Human Resources). The reader
 *  throws on denial, so the gate is checked first and a viewer who fails it gets no line and no read. A failed read is the error
 *  text, never a broken page. Page 1 with limit 1: the line needs only the newest entry. */
async function loadLastEdit(employeeId: string): Promise<LastEdit | null> {
  const access = await getAdminAccess()
  if (!access || !access.isAdmin || !canViewSection(access, 'human-resources')) return null
  try {
    return lastEditOf(await readEmployeeEditHistory(employeeId, { limit: 1 }))
  } catch {
    console.error('[employee-edit] last-edited read failed')
    return { status: 'error' }
  }
}

export default async function EditEmployeePage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const supabase = await createClient()
  // Service-role client, used for the employee PII read below ONLY. Every other
  // query on this page stays on the session client so RLS still applies to it.
  //
  // Deliberately NOT guarded by hasAdminClient() the way the linked-account
  // read below is: that read degrades to "skip it" because a missing activity
  // column just hides a chip. This one cannot degrade. Once the column grant
  // lands, the session client cannot read the 201-file columns at all, so
  // falling back to it would render EMPTY inputs for SSS / BIR TIN / ATM /
  // net worth — and this form writes its inputs back on save, so a graceful
  // degrade here is silent data loss. Throwing on a missing key is the safe
  // failure. (The sibling [id]/page.tsx already constructs one unconditionally.)
  const admin = createAdminClient()

  // Start the employee read, then fan out. Everything that needs the employee row
  // (the current detachment, the linked-account meta, prior employment) is chained
  // off it so it starts the moment the row arrives, without waiting for the
  // account list / option lists; everything that does not is started alongside it.
  // Promise.resolve() makes the thenable query a real promise so it executes once
  // and can be both awaited below and chained from.
  // See employees/[id]/page.tsx for why .maybeSingle() + error capture.
  const employeeRead = Promise.resolve(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // `as any` matches the sibling read in [id]/page.tsx: supabase-js resolves
    // the row type by parsing the select STRING at the type level, which it can
    // only do for a literal. A named constant (required here so the column set
    // is visible to `npm run lint:employee-columns`) resolves to
    // GenericStringError instead.
    //
    // Reads as service_role, NOT as the caller: EMPLOYEE_EDIT_COLUMNS round-trips
    // the 201-file columns (SSS/BIR TIN/PhilHealth/HDMF/ATM/net worth) through the
    // form, and `authenticated` is ONE role shared by all 697 guard logins — it
    // cannot be granted those columns for an admin alone. Under-selecting here is
    // silent data loss on save, so the read must not narrow. The gate is the
    // requireAdmin() above, which runs before this client is built.
    // pii-read: service-role — admin-gated by requireAdmin() at the top of this component
    (admin as any).from('employees').select(EMPLOYEE_EDIT_COLUMNS).eq('id', id).maybeSingle(),
  ) as Promise<{ data: unknown; error: { code?: string; message: string; details?: string } | null }>

  // Employee-dependent reads. Returns null (nothing queried) when the employee read
  // errored or found no row: the main flow below then throws / 404s.
  const loadEmployeeDependents = async ({ data, error }: Awaited<typeof employeeRead>) => {
    if (error || !data) return null
    const row = data as Employee
    const currentDetId = row.detachment_id ?? null
    // Edit only needs the CURRENT detachment's name (the picker renders in create
    // mode only), so read just that row. By id, so a terminated detachment still
    // shows its name.
    const detachmentRead = currentDetId
      ? supabase.from('detachments').select('id, name').eq('id', currentDetId).maybeSingle()
      : Promise.resolve({ data: null })
    // This employee's own logins: used to load the per-account metadata
    // (email/name + last activity/seen) for the LinkedAccountsManager rows.
    const ids = [
      ...(row.user_id ? [row.user_id] : []),
      ...(((row as { linked_user_ids?: string[] | null }).linked_user_ids ?? []) as string[]),
    ]
    const ownIdList = [...new Set(ids)]
    const [{ data: detachment }, linkedProfilesRes, activityRes, priorRows] = await Promise.all([
      detachmentRead,
      ownIdList.length > 0
        ? supabase.from('profiles').select('id, email, full_name, last_seen_at').in('id', ownIdList)
        : Promise.resolve({ data: [] }),
      // v_user_last_activity is service-role-only (audit_log's RLS policy
      // subqueries auth.users, which authenticated cannot read) — without the
      // admin client, skip the read instead of erroring.
      ownIdList.length > 0 && hasAdminClient()
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (createAdminClient() as any).from('v_user_last_activity').select('uid, last_activity').in('uid', ownIdList)
        : Promise.resolve({ data: [] }),
      // Guard-experience PR2: prior-employment repeating rows (guards only — the
      // experience model's population is employee_type = 'guard').
      row.employee_type === 'guard' ? listPriorEmployment(id) : Promise.resolve([]),
    ])
    return {
      detachments: (detachment ? [detachment] : []) as { id: string; name: string }[],
      linkedProfiles: linkedProfilesRes.data,
      activityRows: activityRes.data,
      priorRows,
    }
  }

  const [
    { data: employee, error: employeeErr },
    dependents,
    user,
    adminAccess,
    { data: profiles },
    { data: linkedRows },
    city,
    religion,
    lastEdit,
  ] = await Promise.all([
    employeeRead,
    employeeRead.then(loadEmployeeDependents),
    getAuthUser(),
    getAdminAccess(),
    supabase.from('profiles').select('id, email, full_name').order('email'),
    supabase.from('employees').select('user_id, linked_user_ids').or('user_id.not.is.null,linked_user_ids.neq.{}'),
    loadOptionListOrEmpty('city'),
    loadOptionListOrEmpty('religion'),
    loadLastEdit(id),
  ])
  if (employeeErr) {
    console.error('[employee-edit] employees query failed', {
      id,
      code: employeeErr.code, message: employeeErr.message, details: employeeErr.details,
    })
    throw new Error(`Failed to load employee ${id}: ${employeeErr.message}`)
  }
  if (!employee || !dependents) notFound()

  const emp = employee as Employee
  const isGuard = emp.employee_type === 'guard'
  // Mirrors updateEmployee / deleteEmployee's own requireSectionEdit
  // ('human-resources') gate (../../actions.ts) — without it a read-only
  // admin sees a fully-enabled edit form and Delete button that always fail.
  const canEditHr = canEditSection(adminAccess, 'human-resources')
  // This employee's own logins — never exclude these from their own picker.
  const ownIds = new Set<string>([
    ...(emp.user_id ? [emp.user_id] : []),
    ...(((emp as { linked_user_ids?: string[] | null }).linked_user_ids ?? []) as string[]),
  ])

  // Item 4: exclude accounts already linked to ANY OTHER employee, as primary
  // OR alias (so an alias can't be double-linked). Keep this employee's own.
  const linkedIds = new Set<string>()
  for (const r of (linkedRows ?? []) as Array<{ user_id: string | null; linked_user_ids: string[] | null }>) {
    if (r.user_id && !ownIds.has(r.user_id)) linkedIds.add(r.user_id)
    for (const a of r.linked_user_ids ?? []) {
      if (a && !ownIds.has(a)) linkedIds.add(a)
    }
  }
  const availableProfiles = ((profiles ?? []) as Array<{ id: string; email: string; full_name: string | null }>)
    .filter((p) => !linkedIds.has(p.id))

  const { detachments, linkedProfiles, activityRows, priorRows } = dependents
  const activityByUid = new Map<string, string>()
  for (const a of (activityRows ?? []) as Array<{ uid: string | null; last_activity: string | null }>) {
    if (a.uid && a.last_activity) activityByUid.set(a.uid, a.last_activity)
  }
  const linkedMeta: LinkedAccountMeta[] = ((linkedProfiles ?? []) as Array<{ id: string; email: string | null; full_name: string | null; last_seen_at: string | null }>)
    .map((p) => ({
      id: p.id,
      email: p.email,
      fullName: p.full_name,
      lastActivity: activityByUid.get(p.id) ?? null,
      lastSeen: p.last_seen_at ?? null,
    }))
  const now = getRequestNow()

  return (
    <div className="p-6 max-w-4xl">
      <BreadcrumbName value={id} label={emp.full_name} />
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Edit Employee</h1>
          {lastEdit && (
            <p className="mt-1 text-xs text-muted-foreground">
              <LastEditedLine lastEdit={lastEdit} />
            </p>
          )}
        </div>
        {canEditHr && <DeleteButton action={deleteEmployee.bind(null, id)} />}
      </div>

      <EmployeeForm
        action={updateEmployee.bind(null, id)}
        detachments={detachments}
        profiles={availableProfiles}
        defaultValues={emp}
        submitLabel="Save Changes"
        userId={user!.id}
        linkedMeta={linkedMeta}
        now={now}
        canEdit={canEditHr}
        cityOptions={city.options}
        cityPerms={city.perms}
        cityDegraded={city.degraded}
        religionOptions={religion.options}
        religionPerms={religion.perms}
        religionDegraded={religion.degraded}
        priorEmploymentPanel={
          isGuard ? (
            <PriorEmploymentEditor
              employeeId={id}
              rows={priorRows}
              canEdit={canEditHr}
            />
          ) : undefined
        }
      />
    </div>
  )
}
