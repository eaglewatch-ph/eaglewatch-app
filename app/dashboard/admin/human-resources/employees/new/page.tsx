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
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { readAccountPicker, availableAccounts } from '../account-picker-read'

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
  const [{ data: detachments, error: detachmentsError }, accounts, user, adminAccess, city, religion] = await Promise.all([
    // Operational picker — exclude terminated detachments per CLAUDE.md #9.
    // (Master-list pages exempt; this is the employee-create form.)
    supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name'),
    readAccountPicker(supabase),
    getAuthUser(),
    getAdminAccess(),
    loadOptionListOrEmpty('city'),
    loadOptionListOrEmpty('religion'),
  ])
  // Mirrors createEmployee's own requireSectionEdit('human-resources') gate
  // (../actions.ts) — without it a read-only admin sees a fully-enabled
  // Create Employee form that always fails on submit.
  const canEditHr = canEditSection(adminAccess, 'human-resources')

  // A failed picker read is told apart from an empty list: the form shows "Couldn't load …" above that picker.
  const loadFailures: Array<'detachments' | 'accounts'> = []
  if (detachmentsError) loadFailures.push('detachments')
  if (accounts.failed) loadFailures.push('accounts')
  const availableProfiles = availableAccounts(accounts.profiles, accounts.linkedRows)

  let applicationReadFailed = false
  let appDefaults: Partial<Employee> | undefined
  let bannerProps: { licenseNo: string | null; experience: string | null; dupe: { id: string; full_name: string } | null; dupeRehired: boolean } | null = null
  if (fromApplication) {
    const { data: app, error: appError } = await (supabase as any)
      .from('website_applications')
      .select('id, full_name, mobile, position, license_no, experience')
      .eq('id', fromApplication)
      .maybeSingle()
    if (appError) applicationReadFailed = true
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
      <PageHeading title="Create employee" className="mb-6" />

      {applicationReadFailed && <div className="mb-4"><LoadFailedAlert what="the application details" /></div>}
      {bannerProps && <ApplicationPrefillBanner {...bannerProps} />}
      <EmployeeForm
        // The form's fields are uncontrolled (defaultValue): a retry that finally loads the application must remount it, or the
        // position/type chosen before the defaults arrived stays selected.
        key={applicationReadFailed ? 'prefill-failed' : 'prefill-ok'}
        action={createEmployee}
        detachments={detachments ?? []}
        profiles={availableProfiles}
        loadFailures={loadFailures}
        submitLabel="Create employee"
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
