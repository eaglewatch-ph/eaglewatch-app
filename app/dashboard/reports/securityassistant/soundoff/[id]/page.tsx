import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import ConfirmDeleteForm from '@/components/ConfirmDeleteForm'
import PhotoLightbox from '@/components/PhotoLightbox'
import TamperRiskBadge from '@/components/TamperRiskBadge'
import { computeTamperRisk } from '@/lib/tamper-risk'
import StaticMap from '../StaticMap'
import { deleteSASoundoff } from '../actions'
import { guardedChangeRefusalMessage } from '@/lib/sa-payroll/soundoff-guard-errors'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'
import { payrollSubmittedBlockMessage, viewerOwnsRecord } from './blocked-copy'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { deleteImpact, deleteImpactMessage, mergeSummary, planDutyMerge } from '@/lib/soundoff/sa-duty-timeline'
import { loadSaTimelineAround } from '../timeline'
import MergeDutyButton from './MergeDutyButton'
import FixEntry, { type FixEntryCheck } from './FixEntry'
import CorrectionHistory from '@/components/reports/sa-payroll/CorrectionHistory'
import { canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadCorrectionControls } from '@/lib/sa-payroll/corrections/controls'
import { classifyTargetOpenDuty } from '@/lib/sa-payroll/corrections/target-state'
import { loadCorrectionHistoryFor } from '@/lib/sa-payroll/corrections/history'

export const metadata = { title: 'Sound-off' }


function fmtDate(iso: string) {
  return new Date(iso).toLocaleString('en-PH', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila',
  })
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleString('en-PH', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila',
  })
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-gray-400 mb-0.5">{label}</div>
      <div className="text-sm font-medium text-gray-900">{value || '—'}</div>
    </div>
  )
}

/** Is this sound-off an open duty the admin can fix? Plain data for FixEntry; a failed read is `unavailable`, never `not open`. */
async function checkFixable(soundoffId: string, saName: string, nowMs: number): Promise<FixEntryCheck | null> {
  if (!hasAdminClient()) return { state: 'unavailable' }
  try {
    const s = await classifyTargetOpenDuty(createAdminClient(), soundoffId, nowMs)
    if (s.state === 'unavailable') return { state: 'unavailable' }
    if (s.state === 'not_open') return null
    return { state: 'open', target: { soundoffId, saName, kind: s.kind, at: s.target.submitted_at, onDutyNow: s.onDutyNow } }
  } catch {
    return { state: 'unavailable' }
  }
}

export default async function SASoundoffDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<{ blocked?: string; periods?: string; kinds?: string }>
}) {
  // Two DIFFERENT access types, kept apart on purpose: AdminAccess (classifications + restrictions; what the correction controls
  // need) and SaAccess (userId, roles, isAdmin, storeIds…; what the rest of this page uses). canEditSection takes only the first.
  const adminAccess = await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()
  const { id } = await params
  const sp = await searchParams
  const blocked = sp?.blocked
  // An admin's refusal names the settled period(s) (4a's copy). The codes come from the URL, so only plain period
  // labels are shown; anything else falls back to the generic text.
  // anomaly kinds the duty engine named (only known words survive; guardedChangeRefusalMessage ignores anything else)
  const blockedKinds = (sp?.kinds ?? '').split(',').filter((k) => /^[a-z_]{1,30}$/.test(k)).slice(0, 3)
  const blockedPeriods = (sp?.periods ?? '').split(',').filter((c) => /^[A-Za-z0-9 ._-]{1,40}$/.test(c)).slice(0, 4)

  const { data } = await supabase
    .from('sa_soundoffs')
    .select('*, sa:employees!sa_id(full_name, photo_url, area)')
    .eq('id', id)
    .is('deleted_at', null)
    .single()

  if (!data) notFound()

  const record = data as unknown as {
    id: string
    sa_id: string
    submitted_by: string
    status: string
    type: string
    shift: string
    submitted_at: string
    latitude: number | null
    longitude: number | null
    photo_url: string | null
    cities: string[] | null
    created_by_correction_id?: string | null
    sa: {
      full_name: string | null
      photo_url: string | null
      area: string | null
    } | null
  }

  // The refusal banner tells the record's own SA to withdraw their submission; derived server-side (alias-aware), only when the banner shows.
  const viewerOwns = blocked === 'payroll_submitted' && hasAdminClient()
    ? await viewerOwnsRecord(createAdminClient(), access.userId, record.sa_id)
    : false

  // Admins can always delete; SAs can only delete sound-offs they submitted.
  const canDelete = access.isAdmin || record.submitted_by === access.userId

  // What a delete would do to the SA's duties (an End re-opening its duty, a
  // Start handing its End to another duty) and, for an admin on a Start, whether
  // this duty can be merged back into the one before it. Both read the same few
  // days of this SA's timeline; a failed read just drops the extra sentence.
  const wantsMerge = access.isAdmin && record.type === 'start'
  const timeline = canDelete || wantsMerge
    ? await loadSaTimelineAround(supabase, record.sa_id, record.submitted_at)
    : { ok: false as const }
  const impact = timeline.ok ? deleteImpact(timeline.rows, record.id) : null
  const deleteMessage = [
    'Delete this sound-off? It moves to Trash — a super-admin can restore it.',
    impact ? deleteImpactMessage(impact) : null,
  ].filter(Boolean).join('\n\n')
  const mergePlan = wantsMerge && timeline.ok ? planDutyMerge(timeline.rows, record.id) : null

  // Fix / Revert controls: admin tier + reports-admin EDIT + not your own record (fail closed). requireCorrector stays the authority
  // in the actions; this boolean only decides what is drawn.
  const nowMs = getRequestNow()
  const controlsVisible = (await loadCorrectionControls(adminAccess, [record.sa_id]))[record.sa_id] === true
  const isDayOff = record.status === 'day_off'
  const fixCheck = controlsVisible && !isDayOff ? await checkFixable(id, record.sa?.full_name ?? 'Security Assistant', nowMs) : null

  // Applied / reverted corrections of this sound-off (as target or as the row an add created). An SA reads their own through RLS.
  // The service role only for an admin who may VIEW reports-admin; everyone else (an SA, an admin denied that section) reads through
  // the session client, where RLS is the gate (own record via linked logins, or admin).
  const historyClient = adminAccess.isAdmin && canViewSection(adminAccess, 'reports-admin') && hasAdminClient() ? createAdminClient() : supabase
  const history = await loadCorrectionHistoryFor(historyClient, id)

  // Resolve submitted photo — new rows store a public URL; legacy rows store
  // a bare storage path that must be signed.
  let submittedPhotoUrl: string | null = null
  if (record.photo_url) {
    submittedPhotoUrl = record.photo_url.startsWith('http')
      ? record.photo_url
      : (await supabase.storage.from('photos').createSignedUrl(record.photo_url, 60 * 60 * 24 * 365)).data?.signedUrl ?? null
  }

  const typeLabel =
    record.status === 'day_off' ? 'Day-off'
    : record.type === 'end' ? 'End of Duty'
    : 'Start of Duty'

  const saName = record.sa?.full_name ?? '—'
  const hasLocation = record.latitude != null && record.longitude != null

  return (
    <div className="p-6 max-w-4xl">
      <BreadcrumbName value={id} label={record.sa?.full_name} />

      {blocked === 'payroll_unknown' && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <strong>Not deleted.</strong> {SUBMITTED_WINDOW_UNKNOWN}
        </div>
      )}
      {blocked === 'payroll_submitted' && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <strong>Not deleted.</strong>{' '}
          {payrollSubmittedBlockMessage(viewerOwns, blockedPeriods)}
        </div>
      )}
      {blocked === 'would_break_duty' && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <strong>Not deleted.</strong> {guardedChangeRefusalMessage(blockedKinds)}
        </div>
      )}
      {blocked === 'trash_failed' && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          <strong>Not deleted.</strong> Couldn&apos;t move this sound-off to Trash — reload the page and try again.
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between mb-6 gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-xl font-bold text-gray-900">{typeLabel}</h1>
          {record.created_by_correction_id && (
            <span className="rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-800">Added by correction</span>
          )}
          {!isDayOff && (
            <TamperRiskBadge
              risk={computeTamperRisk({
                latitude: record.latitude,
                longitude: record.longitude,
                photoUrl: record.photo_url,
                isOnDuty: true,
              })}
              verifiedFallback
            />
          )}
        </div>
        {(canDelete || fixCheck) && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {fixCheck && <FixEntry check={fixCheck} nowMs={nowMs} />}
            {canDelete && mergePlan?.ok && (
              <MergeDutyButton startId={record.id} summary={mergeSummary(mergePlan, record.submitted_at)} />
            )}
            {canDelete && (
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${record.id}/edit`}
                className={cn('inline-flex items-center bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-4 py-1.5 rounded-lg transition-colors', TAP_ALWAYS)}
              >
                Edit
              </Link>
            )}
            {canDelete && (
              <ConfirmDeleteForm
                action={async () => {
                  'use server'
                  await deleteSASoundoff(record.id)
                }}
                label="Delete Sound-off"
                message={deleteMessage}
                className={cn('bg-red-500 hover:bg-red-600 text-white text-sm font-medium px-4 py-1.5 rounded-lg transition-colors disabled:opacity-50', TAP_ALWAYS)}
              />
            )}
          </div>
        )}
      </div>

      {(history.ok ? history.items.length > 0 : true) && (
        <section aria-labelledby="corrections-heading" className="mb-6 space-y-2">
          <h2 id="corrections-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">Corrections</h2>
          {history.ok ? (
            <CorrectionHistory
              items={history.items}
              currentSoundoffId={id}
              controls={Object.fromEntries(history.items.map((i) => [i.id, controlsVisible]))}
            />
          ) : (
            <p role="status" className="text-sm text-gray-500">Couldn&apos;t load correction history — reload to retry.</p>
          )}
        </section>
      )}

      <div className="grid gap-8 grid-cols-1 md:grid-cols-[auto_1fr]">
        {/* Left: Photo + Map */}
        <div className="flex flex-col gap-4 w-72">
          {/* Photo — always show for non-day-off records */}
          {!isDayOff && (
            submittedPhotoUrl ? (
              <PhotoLightbox src={submittedPhotoUrl} alt="Sound-off photo">
                <img
                  src={submittedPhotoUrl}
                  alt="Sound-off photo"
                  className="w-full rounded-xl object-cover border border-gray-200"
                />
              </PhotoLightbox>
            ) : (
              <div className="w-full h-48 rounded-xl border border-dashed border-gray-300 bg-gray-50 flex flex-col items-center justify-center gap-2">
                <svg className="w-8 h-8 text-gray-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                    d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                <span className="text-xs text-gray-400">No photo</span>
              </div>
            )
          )}
          {hasLocation && (
            <StaticMap lat={record.latitude!} lng={record.longitude!} />
          )}
        </div>

        {/* Details grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-10 gap-y-5 content-start">
          <div>
            <div className="text-xs text-gray-400 mb-0.5">Name</div>
            {/* tap-ok: inline data link in the details grid, not an action control */}
            <Link
              href={`/dashboard/admin/human-resources/employees/${record.sa_id}`}
              className="text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline"
            >
              {saName}
            </Link>
          </div>
          <Field label="Date" value={fmtDate(record.submitted_at)} />
          <div>
            <div className="text-xs text-gray-400 mb-0.5">City</div>
            {record.cities && record.cities.length > 0 ? (
              <div className="flex flex-wrap gap-1 mt-0.5">
                {record.cities.map((c) => (
                  <span key={c} className="text-xs font-medium bg-gray-100 text-gray-700 px-2 py-0.5 rounded-full">{c}</span>
                ))}
              </div>
            ) : record.sa?.area ? (
              <div className="text-sm font-medium text-gray-900">{record.sa.area}</div>
            ) : (
              <div className="text-sm font-medium text-gray-900">—</div>
            )}
          </div>
          <Field label="Time" value={fmtTime(record.submitted_at)} />
          <Field label="Shift" value={record.shift} />
          <div className="sm:col-span-2">
            <div className="text-xs text-gray-400 mb-0.5">Time &amp; Date Submitted</div>
            <div className="text-sm font-medium text-gray-900">
              <PhtDateTime value={record.submitted_at} preset="weekdayLong" />
            </div>
          </div>
          {hasLocation && (
            <div className="col-span-2">
              <div className="text-xs text-gray-400 mb-0.5">Location</div>
              <div className="text-sm font-medium text-gray-900 font-mono">
                {record.latitude!.toFixed(7)}, {record.longitude!.toFixed(7)}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
