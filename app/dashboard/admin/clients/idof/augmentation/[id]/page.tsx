import PhotoImage from '@/components/PhotoImage'
import { photoHref } from '@/lib/storage/media-href'
import { createClient } from '@/lib/supabase/server'
import ReviewPanel from './ReviewPanel'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { fmtDate } from '@/lib/movements/format'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export const metadata = { title: 'Augmentation Report' }


export const dynamic = 'force-dynamic'

export default async function ReportDetail({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params

  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('augmentation_reports')
    .select('id, detachment_id, submitted_by, report_date, shift, augmenting_guard_id, covered_guard_id, hours, reason, photo_urls, review_status, reviewer_notes, tenant_name, jrf_signed_on')
    .eq('id', id)
    .limit(100)
    .maybeSingle()

  if (!data) return <div className="px-6 py-6">Report not found.</div>

  // Submitter name resolution: employees.user_id → full_name first, fall back
  // to profiles for admins without a linked employees row. Two parallel
  // round-trips, identical to guard-movement/page.tsx's userIdToName.
  const [{ data: detRow }, { data: empBySubmitter }, { data: profSubmitter }] = await Promise.all([
    (supabase as any).from('detachments').select('name').eq('id', data.detachment_id).maybeSingle(),
    data.submitted_by
      ? (supabase as any).from('employees').select('full_name').eq('user_id', data.submitted_by).limit(1).maybeSingle()
      : Promise.resolve({ data: null }),
    data.submitted_by
      ? (supabase as any).from('profiles').select('first_name, last_name, full_name').eq('id', data.submitted_by).maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  const profComposed = [profSubmitter?.first_name, profSubmitter?.last_name].filter(Boolean).join(' ').trim()
  const submitterName =
    empBySubmitter?.full_name ||
    profComposed ||
    profSubmitter?.full_name ||
    '—'

  const title = 'Augmentation Report'

  return (
    <div className={cn(DETAIL_PAGE, 'py-6 space-y-4')}>
      <BreadcrumbName value={id} label={detRow?.name ? `${detRow.name} (${data.report_date})` : null} />
      <div>
        <h1 className="text-lg font-semibold text-gray-900">{title}</h1>
        <p className="text-sm text-gray-500">
          {data.report_date} · {data.shift} · {detRow?.name ?? '—'} · {submitterName}
        </p>
      </div>

      <div className="bg-white border border-gray-200 rounded-lg p-4 space-y-2 text-sm">
        <div><span className="text-gray-500">Augmenting guard id:</span> {data.augmenting_guard_id}</div>
        <div><span className="text-gray-500">Covered guard id:</span> {data.covered_guard_id ?? '(unmanned post)'}</div>
        <div><span className="text-gray-500">Hours:</span> {data.hours ?? '—'}</div>
        {/* Tenant / JRF (20260925100000) — optional; a blank one is normal, never an error. */}
        <div><span className="text-gray-500">Tenant:</span> {data.tenant_name ?? '—'}</div>
        <div><span className="text-gray-500">JRF signed:</span> {data.jrf_signed_on ? fmtDate(data.jrf_signed_on) : 'Not recorded'}</div>
        <div><span className="text-gray-500">Reason:</span> {data.reason}</div>

        {Array.isArray(data.photo_urls) && data.photo_urls.length > 0 && (
          <div className="pt-2">
            <div className="text-gray-500 mb-1">Photos:</div>
            <div className="flex flex-wrap gap-2">
              {data.photo_urls.map((p: string) => photoHref(p)).filter((u: string | null): u is string => u !== null).map((url: string, i: number) => (
                <a key={i} href={url} target="_blank" rel="noopener noreferrer" className={cn(TAP_MD, 'inline-flex items-center')}>
                  <PhotoImage src={url} alt="" width={128} height={128} className="w-32 h-32 object-cover rounded border border-gray-200" loading="lazy" />
                </a>
              ))}
            </div>
          </div>
        )}
      </div>

      <ReviewPanel
        id={id}
        currentStatus={data.review_status}
        currentNotes={data.reviewer_notes ?? ''}
      />
    </div>
  )
}
