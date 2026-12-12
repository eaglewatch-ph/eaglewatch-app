import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { CATEGORY_LABEL, CATEGORY_COLOR, fmtDate } from '@/lib/sa-other/format'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export const metadata = { title: 'Activity Report' }


export default async function SAOtherActivityDetailPage({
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
  // Read scope by role tier (isAdminRole), not the write-time-injected 'admin' role.
  const isElevated = isAdminRole(activeRolesOf(profile)) || (activeRolesOf(profile)).includes('supervisor')

  let q = (supabase as any)
    .from('sa_other_activities')
    .select('*, detachments(name), employees!sa_id(full_name)')
    .eq('id', id)
  if (!isElevated) q = q.eq('submitted_by', user.id)
  const { data } = await q.maybeSingle()
  if (!data) notFound()

  // photo_url is a full public URL (getPublicUrl at upload); only a bare storage path needs signing.
  let photoHref: string | null = null
  if (data.photo_url) {
    if (data.photo_url.startsWith('http')) {
      photoHref = data.photo_url
    } else {
      const admin = createAdminClient()
      const { data: signed } = await admin
        .storage.from('photos')
        .createSignedUrl(data.photo_url, 60 * 60 * 24)
      photoHref = signed?.signedUrl ?? null
    }
  }

  const categoryBadge = `inline-flex px-2.5 py-1 rounded-full text-sm font-medium border ${CATEGORY_COLOR[data.category] ?? 'bg-gray-100 text-gray-800 border-gray-200'}`

  const breadcrumbLabel = data.detachments?.name
    ? `${data.detachments.name} · ${fmtDate(data.activity_date)}`
    : null

  return (
    <div className="p-6 max-w-3xl space-y-6">
      <BreadcrumbName value={id} label={breadcrumbLabel} />

      <header className="space-y-2">
        <span className={categoryBadge}>
          {CATEGORY_LABEL[data.category] ?? data.category}
        </span>
        <p className="text-sm text-gray-500">
          <PhtDateTime value={data.created_at} preset="medium" hour12={false} />
          {' · '}
          {data.employees?.full_name ?? 'Unknown SA'}
          {' · '}
          {data.detachments?.name ?? 'No detachment'}
        </p>
      </header>

      {/* Time details */}
      <section className="bg-white rounded-xl border border-gray-200 p-5 space-y-2">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">Time</h2>
        <Row label="Activity Date" value={fmtDate(data.activity_date)} />
        {data.end_date && data.end_date !== data.activity_date && (
          <Row label="End Date" value={fmtDate(data.end_date)} />
        )}
        <Row label="Time Start" value={data.time_in?.slice(0, 5) ?? '—'} />
        <Row label="Time End" value={data.time_out?.slice(0, 5) ?? '—'} />
        <Row label="Est. Travel (min)" value={data.travel_time_mins != null ? String(data.travel_time_mins) : '—'} />
        <Row label="Est. Time Spent (min)" value={data.time_spent_mins != null ? String(data.time_spent_mins) : '—'} />
        <Row
          label="Form Delay (min)"
          hint="Minutes between user-entered Time Start and submission. Much lower than Spent suggests the SA filed the form before completing the activity."
          value={data.actual_time_spent_mins != null ? String(data.actual_time_spent_mins) : '—'}
        />
      </section>

      {/* Description */}
      {data.description && (
        <section className="bg-white rounded-xl border border-gray-200 p-5">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Description</h2>
          <p className="text-sm text-gray-900 whitespace-pre-line">{data.description}</p>
        </section>
      )}

      {/* Findings */}
      {data.findings && (
        <section className="bg-white rounded-xl border border-gray-200 p-5">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Findings</h2>
          <p className="text-sm text-gray-900 whitespace-pre-line">{data.findings}</p>
        </section>
      )}

      {/* Photo */}
      {photoHref && (
        <section className="bg-white rounded-xl border border-gray-200 p-5">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Photo</h2>
          <a
            href={photoHref}
            target="_blank"
            rel="noreferrer"
            className={`text-sm text-blue-600 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded inline-flex items-center ${TAP_ALWAYS}`}
          >
            View photo ↗
          </a>
        </section>
      )}

      {/* Location */}
      {data.latitude != null && data.longitude != null && (
        <section className="bg-white rounded-xl border border-gray-200 p-5">
          <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Location</h2>
          <p className="text-sm text-gray-600 tabular-nums">{data.latitude.toFixed(6)}, {data.longitude.toFixed(6)}</p>
          <a
            href={`https://www.google.com/maps?q=${data.latitude},${data.longitude}`}
            target="_blank"
            rel="noreferrer"
            className={`text-sm text-blue-600 hover:underline mt-1 flex items-center focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded ${TAP_ALWAYS}`}
          >
            View on Google Maps ↗
          </a>
        </section>
      )}
    </div>
  )
}

function Row({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-gray-100 last:border-0">
      <span className="text-sm text-gray-600" title={hint}>{label}{hint && <span aria-hidden className="ml-1 text-gray-400">ⓘ</span>}</span>
      <span className="text-sm font-medium text-gray-900 tabular-nums">{value}</span>
    </div>
  )
}
