import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import EmployeeForm from './EmployeeForm'
import { createEmployee } from '../actions'
import ApplicationPrefillBanner from './ApplicationPrefillBanner'
import { applicationToEmployeeDefaults } from '@/lib/website-leads/prefill'
import { parseFullName } from '@/lib/employees'
import { loadRehireFlags } from '@/lib/awol/rehire-flag'
import type { Employee } from '@/types/master-lists'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'

export const metadata = { title: 'New Employee' }


export const dynamic = 'force-dynamic'

export default async function NewEmployeePage({
  searchParams,
}: {
  searchParams: Promise<{ from_application?: string }>
}) {
  const { from_application: fromApplication } = await searchParams
  await requireAdmin()
  const supabase = await createClient()
  const [{ data: detachments }, { data: profiles }, { data: linkedRows }, user, adminAccess, city, religion] = await Promise.all([
    // Operational picker — exclude terminated detachments per CLAUDE.md #9.
    // (Master-list pages exempt; this is the employee-create form.)
    supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name'),
    supabase.from('profiles').select('id, email, full_name').order('email'),
    supabase.from('employees').select('user_id, linked_user_ids').or('user_id.not.is.null,linked_user_ids.neq.{}'),
    getAuthUser(),
    getAdminAccess(),
    loadOptionListOrEmpty('city'),
    loadOptionListOrEmpty('religion'),
  ])
  // Mirrors createEmployee's own requireSectionEdit('human-resources') gate
  // (../actions.ts) — without it a read-only admin sees a fully-enabled
  // Create Employee form that always fails on submit.
  const canEditHr = canEditSection(adminAccess, 'human-resources')

  const linkedIds = new Set<string>()
  for (const r of (linkedRows ?? []) as Array<{ user_id: string | null; linked_user_ids: string[] | null }>) {
    if (r.user_id) linkedIds.add(r.user_id)
    for (const a of r.linked_user_ids ?? []) if (a) linkedIds.add(a)
  }
  const availableProfiles = ((profiles ?? []) as Array<{ id: string; email: string; full_name: string | null }>)
    .filter((p) => !linkedIds.has(p.id))

  let appDefaults: Partial<Employee> | undefined
  let bannerProps: { licenseNo: string | null; experience: string | null; dupe: { id: string; full_name: string } | null; dupeRehired: boolean } | null = null
  if (fromApplication) {
    const { data: app } = await (supabase as any)
      .from('website_applications')
      .select('id, full_name, mobile, position, license_no, experience')
      .eq('id', fromApplication)
      .maybeSingle()
    if (app) {
      appDefaults = applicationToEmployeeDefaults(app) as Partial<Employee>
      // Soft dupe: read-only last-name match (the hard guard stays in createEmployee).
      const lastName = parseFullName(app.full_name).last_name
      let dupe: { id: string; full_name: string } | null = null
      if (lastName) {
        // Escape ILIKE metacharacters so a stray % / _ in the name can't widen
        // the pattern (a bare % would match every employee → false dupe warning).
        const safeLast = lastName.replace(/[\\%_]/g, (m) => `\\${m}`)
        const { data: maybe } = await (supabase as any)
          .from('employees')
          .select('id, full_name')
          .ilike('full_name', `%${safeLast}%`)
          .limit(1)
        if (maybe && maybe.length > 0) dupe = { id: maybe[0].id, full_name: maybe[0].full_name }
      }
      // PR12: enrich the dupe warning when the matched record's prior stint
      // ended in permanent AWOL. Advisory — failure keeps current wording.
      let dupeRehired = false
      if (dupe) {
        try {
          const flags = await loadRehireFlags(supabase as any, [dupe.id])
          dupeRehired = flags.get(dupe.id)?.flagged ?? false
        } catch { /* advisory */ }
      }
      bannerProps = { licenseNo: app.license_no ?? null, experience: app.experience ?? null, dupe, dupeRehired }
    }
  }

  return (
    <div className="p-6 max-w-4xl">
      <h1 className="text-2xl font-bold text-gray-900 mb-6">Create Employee</h1>

      {bannerProps && <ApplicationPrefillBanner {...bannerProps} />}
      <EmployeeForm
        action={createEmployee}
        detachments={detachments ?? []}
        profiles={availableProfiles}
        submitLabel="Create Employee"
        userId={user!.id}
        defaultValues={appDefaults}
        fromApplicationId={fromApplication}
        canEdit={canEditHr}
        now={getRequestNow()}
        cityOptions={city.options}
        cityPerms={city.perms}
        cityDegraded={city.degraded}
        religionOptions={religion.options}
        religionPerms={religion.perms}
        religionDegraded={religion.degraded}
      />
    </div>
  )
}
