import { notFound, redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { CATEGORY_LABEL, fmtDate } from '@/lib/sa-other/format'
import { updateOtherActivity } from '../../actions'
import { Textarea } from '@/components/ui/textarea'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

export const metadata = { title: 'Edit Activity Report' }


export default async function EditOtherActivityPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  if (!isAdminRole(activeRolesOf(profile))) redirect('/dashboard')

  const { data } = await (supabase as any)
    .from('sa_other_activities')
    .select('*, detachments(name)')
    .eq('id', id)
    .maybeSingle()
  if (!data) notFound()

  const { data: detachments } = await supabase
    .from('detachments')
    .select('id, name')
    .neq('status', 'terminated' as never)
    .order('name')

  const action = async (fd: FormData) => { await updateOtherActivity(id, {}, fd) }
  const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

  const breadcrumbLabel = data.detachments?.name
    ? `${data.detachments.name} · ${fmtDate(data.activity_date)}`
    : null

  return (
    <div className="p-6 max-w-2xl space-y-6">
      <BreadcrumbName value={id} label={breadcrumbLabel} />

      <h1 className="text-xl font-bold text-gray-900">Edit Activity</h1>

      <form action={action} className="space-y-5 bg-white border border-gray-200 rounded-xl p-6">
        <Field label="Category" required>
          <select name="category" defaultValue={data.category} required
            className={`${inputCls} ${TAP_SELECT_ALWAYS}`}>
            {Object.entries(CATEGORY_LABEL).map(([val, label]) => (
              <option key={val} value={val}>{label}</option>
            ))}
          </select>
        </Field>

        <Field label="Detachment">
          <select name="detachment_id" defaultValue={data.detachment_id ?? ''}
            className={`${inputCls} ${TAP_SELECT_ALWAYS}`}>
            <option value="">— None —</option>
            {(detachments ?? []).map((d: { id: string; name: string }) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
        </Field>

        <Field label="Activity Date" required>
          <input type="date" name="activity_date" defaultValue={data.activity_date} required
            className={inputCls} />
        </Field>

        <Field label="End Date" required>
          <input type="date" name="end_date" defaultValue={data.end_date ?? data.activity_date}
            min={data.activity_date} required
            className={inputCls} />
          <p className="text-xs text-gray-500 mt-1">Set later than Activity Date for overnight activities.</p>
        </Field>

        <div className="grid grid-cols-2 gap-4">
          <Field label="Time Start" required>
            <input type="time" name="time_in" defaultValue={data.time_in?.slice(0, 5)} required
              className={inputCls} />
          </Field>
          <Field label="Time End" required>
            <input type="time" name="time_out" defaultValue={data.time_out?.slice(0, 5)} required
              className={inputCls} />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <Field label="Est. Travel Time (min)">
            <input type="number" name="travel_time_mins" min="0"
              defaultValue={data.travel_time_mins ?? ''}
              className={inputCls} />
          </Field>
          <Field label="Est. Time Spent (min)">
            <input type="number" name="time_spent_mins" min="0"
              defaultValue={data.time_spent_mins ?? ''}
              className={inputCls} />
          </Field>
        </div>

        <Field label="Description">
          <Textarea name="description" defaultValue={data.description ?? ''}
            className="w-full resize-y" />
        </Field>

        <Field label="Findings">
          <Textarea name="findings" defaultValue={data.findings ?? ''}
            className="w-full resize-y" />
        </Field>

        <div className="flex gap-3 pt-2">
          <button type="submit"
            className={`bg-blue-600 text-white rounded-lg px-5 py-2 text-sm font-medium hover:bg-blue-700 transition-colors ${TAP_ALWAYS}`}>
            Save changes
          </button>
          <Link href={`/dashboard/reports/securityassistant/inspection/other/${id}`}
            className={`px-5 py-2 text-sm text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors inline-flex items-center ${TAP_ALWAYS}`}>
            Cancel
          </Link>
        </div>
      </form>
    </div>
  )
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label className="block text-sm font-medium text-gray-700">
        {label}{required && <span className="text-red-500 ml-0.5">*</span>}
      </label>
      {children}
    </div>
  )
}
