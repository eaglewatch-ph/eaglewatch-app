import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { requireSaOrAdminPage } from '@/lib/auth'
import EditSASoundoffForm from './EditSASoundoffForm'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Edit Sound-off' }


export default async function EditSASoundoffPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()
  const { id } = await params

  const { data } = await supabase
    .from('sa_soundoffs')
    .select('id, submitted_by, status, type, shift, cities, submitted_at, sa:employees!sa_id(full_name)')
    .eq('id', id)
    .is('deleted_at', null)
    .single()

  if (!data) notFound()

  const record = data as unknown as {
    id: string
    submitted_by: string
    status: string
    type: string
    shift: string | null
    cities: string[] | null
    submitted_at: string
    sa: { full_name: string | null } | null
  }

  if (!access.isAdmin && record.submitted_by !== access.userId) {
    return (
      <div className="p-6 max-w-md">
        <h1 className="text-xl font-bold text-gray-900 mb-2">Not allowed</h1>
        <p className="text-sm text-gray-500 mb-4">
          You can only edit sound-offs you submitted yourself.
        </p>
        <Link
          href={`/dashboard/reports/securityassistant/soundoff/${id}`}
          className={cn('inline-flex items-center text-sm text-blue-600 hover:text-blue-800 font-medium', TAP_ALWAYS)}
        >
          ← Back to sound-off
        </Link>
      </div>
    )
  }

  // Cities for the picker
  const { data: detRows } = await supabase
    .from('detachments')
    .select('city')
    .not('city', 'is', null)
    .neq('city', '')
    .order('city')
  const cities = [...new Set((detRows ?? []).map((r: { city: string }) => r.city))]

  // The optimistic-concurrency token the Edit RPC checks under the per-SA lock. Read DB-SIDE ONLY (PostgREST computed column over
  // sa_soundoff_edit_version(row)), never rebuilt in TypeScript: JS Dates keep milliseconds and the DB keeps microseconds, so a TS twin
  // would turn real rows into a permanent "changed since you opened it".
  // The editable values and that version are read in ONE admin-client select and the form is built from that single row: two reads
  // would let a save land in between and pair a fresh version with values the editor never saw (the RPC would then accept it).
  // Ownership/visibility was already decided above on the session client. An unreadable row (or a version-less one) falls back to the
  // session-read values with an EMPTY version, so the action answers "this page is out of date" instead of saving blind.
  let form = { status: record.status, type: record.type, shift: record.shift, cities: record.cities, submittedAt: record.submitted_at, version: '' }
  if (hasAdminClient()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await Promise.resolve((createAdminClient() as any).from('sa_soundoffs').select('status, type, shift, cities, submitted_at, version:sa_soundoff_edit_version').eq('id', id).is('deleted_at', null).maybeSingle())
      const row = res.data as { status: string; type: string; shift: string | null; cities: string[] | null; submitted_at: string; version?: unknown } | null
      if (!readFailed(res) && row && typeof row.version === 'string' && row.version !== '') {
        form = { status: row.status, type: row.type, shift: row.shift, cities: row.cities, submittedAt: row.submitted_at, version: row.version }
      }
    } catch (error) {
      console.error('[soundoff/edit] version read threw', { error })
    }
  }

  const initialEntryType =
    form.status === 'day_off' ? 'day_off' : form.type

  return (
    <div className="p-6 max-w-2xl">
      <BreadcrumbName value={id} label={record.sa?.full_name} />
      <div className="flex items-center gap-1.5 text-xs text-gray-400 mb-4">
        {/* tap-ok: breadcrumb link, inline prose */}
        <Link href="/dashboard/reports/securityassistant/soundoff" className="hover:text-gray-600">
          SA Sound-off
        </Link>
        <span>›</span>
        {/* tap-ok: breadcrumb link, inline prose */}
        <Link href={`/dashboard/reports/securityassistant/soundoff/${id}`} className="hover:text-gray-600">
          {record.sa?.full_name ?? 'Sound-off'}
        </Link>
        <span>›</span>
        <span className="text-gray-600">Edit</span>
      </div>

      <h1 className="text-xl font-bold text-gray-900 mb-1">Edit Sound-off</h1>
      <p className="text-sm text-gray-500 mb-6">
        Update type, shift, and city. The submission timestamp, photo, and GPS coordinates stay as originally captured.
      </p>

      <EditSASoundoffForm
        id={record.id}
        initialEntryType={initialEntryType}
        initialShift={form.shift ?? ''}
        initialCities={form.cities ?? []}
        submittedAt={form.submittedAt}
        version={form.version}
        cities={cities}
      />
    </div>
  )
}
