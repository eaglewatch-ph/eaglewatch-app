import { photoHref } from '@/lib/storage/media-href'
import PhotoImage from '@/components/PhotoImage'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import type { Crumb } from '@/lib/nav/breadcrumbs/build-trail'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import LostPhotoNote from '@/components/reports/LostPhotoNote'
import { isAdminRole } from '@/lib/roles'

export const metadata = { title: 'Sound-off' }


export const revalidate = 30

export default async function GuardSoundoffDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const { id } = await params

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  // Staff gate (admin tier, SA, supervisor); 'supervisor' is NOT admin here. guard_soundoffs is row-scoped by RLS (own sites, alias-aware, head scope,
  // coverage), so an id outside their scope comes back empty and is a 404 below.
  const isStaff = isAdminRole(roles) || roles.includes('sa') || roles.includes('supervisor')
  if (!isStaff) redirect('/dashboard')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any

  const { data: record } = await supa
    .from('guard_soundoffs')
    .select(`
      id, guard_id, submitted_by, type, shift, hours_rendered,
      detachment_id, submitted_at, photo_url, photo_lost_at, photo_lost_reason, latitude, longitude,
      edit_reason_code, edit_reason_detail,
      employees!guard_id(id, full_name, guard_code, detachment_id),
      detachments!detachment_id(name, client_id, clients(name))
    `)
    .eq('id', id)
    .is('deleted_at', null)
    .single()

  if (!record) notFound()

  const guardName: string = record.employees?.full_name ?? '(unknown guard)'
  const guardCode: string | null = record.employees?.guard_code ?? null
  const guardId: string | null = record.employees?.id ?? record.guard_id
  const detachmentName: string = record.detachments?.name ?? ''
  const clientName: string = record.detachments?.clients?.name ?? ''
  const photoLink = photoHref(record.photo_url)

  const phtDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(record.submitted_at))

  const typeBadge =
      record.type === 'start'   ? 'bg-emerald-100 text-emerald-700 border-emerald-300'
    : record.type === 'end'     ? 'bg-blue-100    text-blue-700    border-blue-300'
    : record.type === 'day_off' ? 'bg-sky-100     text-sky-700     border-sky-300'
    : 'bg-gray-100 text-gray-700 border-gray-300'

  return (
    <div className="p-3 sm:p-4 md:p-6 pb-24 sm:pb-6 max-w-3xl mx-auto space-y-4 md:space-y-6">
      <SetBreadcrumbs items={(() => {
        const items: Crumb[] = []
        if (guardId) {
          items.push({
            label: 'Duty Pattern',
            href: `/dashboard/employees/${guardId}/consecutive-duty?around=${phtDate}`,
          })
        }
        items.push({ label: 'Sound-off' })
        return items
      })()} />

      <div>
        <h1 className="text-2xl font-bold text-gray-900">Guard sound-off</h1>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl p-4 md:p-5 space-y-4">
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <div>
            {guardId ? (
              // tap-ok: inline data link in a field row (guard name doubles as the deviations link) — growing it breaks the header line box
              <Link href={`/dashboard/employees/${guardId}/deviations`} className="text-base font-semibold text-gray-900 hover:underline">
                {guardName}
              </Link>
            ) : (
              <div className="text-base font-semibold text-gray-900">{guardName}</div>
            )}
            <div className="text-sm text-gray-500 mt-0.5">
              {guardCode && <span>{guardCode} · </span>}
              {detachmentName && <span>{detachmentName}</span>}
              {clientName && <span> · {clientName}</span>}
            </div>
            {guardId && (
              <div className="mt-1">
                {/* tap-ok: inline data link under the guard line in a header card — growing it breaks the card's line box */}
                <Link href={`/dashboard/employees/${guardId}/site-history`} className="text-sm text-blue-600 hover:underline">
                  Site history
                </Link>
              </div>
            )}
          </div>
          <span className={`inline-flex text-xs font-medium px-2 py-0.5 rounded-full border ${typeBadge}`}>
            {String(record.type).replace('_', ' ')}
            {record.shift ? ` · ${record.shift}` : ''}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
          <div>
            <div className="text-xs text-gray-400 mb-0.5">Submitted at (PHT)</div>
            <div className="text-sm font-medium text-gray-900"><PhtDateTime value={record.submitted_at} preset="weekdayLong" /></div>
          </div>
          {record.hours_rendered != null && (
            <div>
              <div className="text-xs text-gray-400 mb-0.5">Hours rendered</div>
              <div className="text-sm font-medium text-gray-900">{Number(record.hours_rendered).toFixed(1)}</div>
            </div>
          )}
          {(record.latitude != null && record.longitude != null) && (
            <div>
              <div className="text-xs text-gray-400 mb-0.5">GPS</div>
              {/* tap-ok: inline data link inside a two-column field grid — growing it disturbs the grid row */}
              <a
                href={`https://maps.google.com/?q=${record.latitude},${record.longitude}`}
                target="_blank"
                rel="noreferrer"
                className="text-sm font-medium text-blue-600 hover:underline"
              >
                {record.latitude.toFixed(5)}, {record.longitude.toFixed(5)}
              </a>
            </div>
          )}
          {record.edit_reason_code && (
            <div>
              <div className="text-xs text-gray-400 mb-0.5">Edited reason</div>
              <div className="text-sm font-medium text-amber-700">
                {String(record.edit_reason_code).replace(/_/g, ' ')}
              </div>
              {record.edit_reason_detail && (
                <div className="text-xs text-gray-500 mt-0.5">{record.edit_reason_detail}</div>
              )}
            </div>
          )}
        </div>

        {record.photo_url && (record.photo_lost_at || photoLink) && (
          <div>
            <div className="text-xs text-gray-400 mb-2">Photo on duty</div>
            {record.photo_lost_at ? (
              <LostPhotoNote reason={record.photo_lost_reason} />
            ) : photoLink && (
              // tap-ok: wraps a 480px photo thumbnail — already far larger than 44px in both axes
              <a href={photoLink} target="_blank" rel="noreferrer" className="inline-block">
                <PhotoImage
                  src={photoLink}
                  alt={`${guardName} sound-off photo`}
                  width={480}
                  height={480}
                  unoptimized
                  style={{ width: 'auto', height: 'auto', maxWidth: '100%', maxHeight: 480 }}
                  className="rounded-lg border border-gray-200"
                />
              </a>
            )}
          </div>
        )}
      </div>

      <p className="text-xs text-gray-500 px-1">
        Source: <code className="text-gray-700">guard_soundoffs</code>. Edits show in the audit trail via
        <code className="text-gray-700"> guard_soundoff_audit</code>.
      </p>
    </div>
  )
}
