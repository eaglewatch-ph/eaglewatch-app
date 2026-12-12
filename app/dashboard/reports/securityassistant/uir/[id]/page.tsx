import Image from 'next/image'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdminPage } from '@/lib/auth'
import { hasSuperAdminRole } from '@/lib/roles'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import UirReviewForm, { type UirDetail } from '../UirReviewForm'
import UirDecisionBar from '../UirDecisionBar'
import UirSiblingsPanel from '@/components/reports/UirSiblingsPanel'
import UirDetailCopyButtons from '../UirDetailCopyButtons'
import UirDeleteButton from './UirDeleteButton'
import UirReassignButton from './UirReassignButton'
import { UirLiveLinkChip } from '../UirLiveLinkChip'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestNow } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { ReportTextProvider } from '@/components/reports/ai-grammar/ReportTextProvider'
import { NarrativeHistoryProvider } from '@/components/reports/ai-grammar/NarrativeHistory'
import AiGrammarPanel from '@/components/reports/ai-grammar/AiGrammarPanel'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import FiledLateChip from '@/components/uir/FiledLateChip'
import { lateFilingMarker } from '@/lib/uir/late-filing'
import { UIR_NARRATIVE_FIELDS, pickNarrativeValues } from '@/lib/reports/narrative-fields'
import { loadApprovePreview } from '@/lib/mcdo-form/approve-preview'
import { loadRovingOptions } from '@/lib/mcdo-form/roving-pick'
import { LOCKED_STATES, type SendState } from '@/lib/mcdo-form/types'
import McdoStorePickField from './McdoStorePickField'
import { resolveSaUirReadAccess } from '@/lib/uir/read-access'

export const metadata = { title: 'Unusual Incident Report' }


export const revalidate = 30

export default async function UirDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const { id } = await params
  const access = await requireSaOrAdminPage()
  const isSuperAdmin = hasSuperAdminRole(access.roles)
  const supabase = await createClient()

  // Classification axis, computed once here and threaded down. requireSaOrAdmin()
  // admits plain SAs, who hold no classifications — mirror requireSectionEdit's own
  // "non-admins pass through" rule or they'd wrongly lose their controls. Key is
  // 'reports-sa' because that is what every UIR server action actually gates on
  // (uir/actions.ts, uir/share-actions.ts).
  // A hint, not the gate: the actions still decide. Never redirects or throws. Read in parallel with the
  // access lookup; the hint is harmless when !canEdit and is ANDed with it below.
  const [adminAccess, hint] = await Promise.all([getAdminAccess(), reviewHint('uir_review')])
  const baseCanEdit = !adminAccess?.isAdmin || canEditSection(adminAccess, 'reports-sa')

  const { data, error: uirErr } = await (supabase as any)
    .from('guard_uirs')
    .select(`
      id, uir_ref, guard_id, incident_date, created_at, filed_at, review_status, incident_type, risk_category,
      who_text, what_text, when_text, where_text, why_text, how_text,
      actions_taken, agency_notified, guard_controllable, photo_urls,
      email_recipients, reviewer_notes, reviewed_at, approved_at, narrative_rev,
      latitude, longitude, store_id, detachment_id, mcdo_store_id,
      stores(name),
      detachments!detachment_id(name),
      guards:employees!guard_id(full_name, guard_code)
    `)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle()

  // A failed read is unknown, never "no row": redirecting an SA to the queue (or 404-ing an admin) would hide an outage as a
  // permission or missing-record answer. Fixed retry text, a constant log message and the allowlisted id (h14/h19/h34).
  if (uirErr) {
    console.error('[uir-detail] read failed', { uirId: id, error: uirErr })
    return <div className="p-6 text-sm text-red-600">Couldn&apos;t load this UIR — reload to try again.</div>
  }

  if (!data) {
    // Row-scoped reads (20261201100200) hide an out-of-scope UIR from an SA exactly as if it did not
    // exist, so the check below never sees it: send the SA back to the queue as it always has. An admin
    // reads every row, so a miss there is a real 404.
    if (!access.isAdmin) redirect('/dashboard/reports/securityassistant/uir')
    notFound()
  }
  const row = data as any

  // READ access mirrors the row-scope policy, coverage arm included: a covering SA reads the UIR but never edits it, so the
  // controls below take `canEdit` from own scope only (every action re-checks with assertSaUirAccess, which has no coverage arm).
  const readAccess = await resolveSaUirReadAccess(supabase, access, row)
  if (readAccess === 'unavailable') {
    return <div className="p-6 text-sm text-red-600">Couldn&apos;t load this UIR — reload to try again.</div>
  }
  if (readAccess === 'denied') {
    redirect('/dashboard/reports/securityassistant/uir')
  }
  const viewOnly = readAccess === 'covering'
  const canEdit = baseCanEdit && !viewOnly
  const aiReviewHint = canEdit && hint

  // photo_urls may store either a storage path ("uir/{userId}/...jpg") or a
  // full public URL — the new browser-direct uploader saves URLs, the
  // legacy server-action path saved bare paths. Pass through full URLs;
  // resolve paths via getPublicUrl. Without this guard, full URLs got
  // double-prefixed (".../photos/https://.../photos/uir/...") and 404'd.
  const photoPublicUrls: string[] = (row.photo_urls ?? []).map((p: string) =>
    p.startsWith('http') ? p : supabase.storage.from('photos').getPublicUrl(p).data.publicUrl,
  )

  // Find the guard's duty window for this UIR's date
  const manilaDate = new Date(row.incident_date)
  const manilaDateStr = new Date(manilaDate.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  // Exclusive upper bound: start of next Manila calendar day
  const manilaNextDayStr = new Date(new Date(`${manilaDateStr}T00:00:00+08:00`).getTime() + 86400000).toISOString().slice(0, 10)

  const { data: soundoffs } = await supabase
    .from('guard_soundoffs')
    .select('type, submitted_at')
    .eq('guard_id', row.guard_id)
    .is('deleted_at', null)
    .gte('submitted_at', `${manilaDateStr}T00:00:00+08:00`)
    .lt('submitted_at', `${manilaNextDayStr}T00:00:00+08:00`)
    .order('submitted_at', { ascending: true })

  const startSoundoff = (soundoffs ?? []).find((s) => s.type === 'start')
  const endSoundoff = (soundoffs ?? []).find((s) => s.type === 'end')

  // Fetch sibling UIRs (same guard, same duty date, not the current one) and
  // check for a live share link concurrently — both depend only on `row`.
  const adminSb = createAdminClient()
  const [{ data: siblingsData }, { data: liveTok }] = await Promise.all([
    (supabase as any)
      .from('guard_uirs')
      .select('id, uir_ref, incident_date, review_status, incident_type, risk_category')
      .eq('guard_id', row.guard_id)
      .neq('id', row.id)
      .gte('incident_date', `${manilaDateStr}T00:00:00+08:00`)
      .lt('incident_date', `${manilaNextDayStr}T00:00:00+08:00`)
      .is('deleted_at', null)
      .order('incident_date', { ascending: true }),
    // "Link live" chip — uir_share_tokens is admin-RLS-only → service-role client.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adminSb as any)
      .from('uir_share_tokens')
      .select('token')
      .eq('uir_id', row.id)
      .is('revoked_at', null)
      .gt('expires_at', new Date(getRequestNow()).toISOString())
      .limit(1)
      .maybeSingle(),
  ])
  const shareLinkLive = !!liveTok

  const uir: UirDetail = {
    id: row.id,
    review_status: row.review_status,
    incident_date: row.incident_date,
    incident_type: row.incident_type ?? null,
    risk_category: row.risk_category,
    who_text: row.who_text,
    what_text: row.what_text,
    when_text: row.when_text,
    where_text: row.where_text,
    why_text: row.why_text,
    how_text: row.how_text ?? null,
    actions_taken: row.actions_taken,
    agency_notified: !!row.agency_notified,
    guard_controllable: row.guard_controllable,
    email_recipients: row.email_recipients,
    reviewer_notes: row.reviewer_notes,
    narrative_rev: Number(row.narrative_rev ?? 0),
  }

  // The McDo part of the approve step (null for any other client's UIR). A hint for the form, never a gate: a failed read
  // just hides the fields and the approval falls back to the rules.
  const mcdoPreview = canEdit && (uir.review_status === 'pending' || uir.review_status === 'for_revision')
    ? await loadApprovePreview(row.id).catch((error) => { console.error('[uir] McDo approve preview failed', { error }); return null })
    : null

  // Roving post (one guard, several McDo stores): which store the report is about. A hint for the page, never a gate (the pick action decides);
  // a failed read just hides the field. The send row is read with the service client (after the scope check above).
  const rovingPick = await (async () => {
    try {
      const entry = (await loadRovingOptions(supabase, [{ id: row.id, detachment_id: row.detachment_id ?? null, store_id: row.store_id ?? null, mcdo_store_id: row.mcdo_store_id ?? null }])).get(row.id)
      if (!entry) return null
      const { data: send, error: sendErr } = await (adminSb as any).from('uir_mcdo_sends').select('state').eq('uir_id', row.id).maybeSingle()
      if (sendErr) throw sendErr   // an unread lock state must not look like "no send row": the catch below hides the field
      const state = (send?.state ?? null) as SendState | null
      const locked = state !== null && (LOCKED_STATES.includes(state) || state === 'sending')
      // A sent report keeps its store after the store leaves the post's list: read that one row so the field can still name the destination.
      let lockedStoreName: string | null = null
      if (locked && entry.stored && !entry.options.some((o) => o.id === entry.stored)) {
        const { data: st, error: stErr } = await (adminSb as any).from('mcdo_stores').select('store_code, store_name').eq('id', entry.stored).maybeSingle()
        if (stErr) throw stErr
        lockedStoreName = st ? [st.store_code, st.store_name].filter(Boolean).join(' · ') || null : null
      }
      return { ...entry, sendState: state, locked, lockedStoreName }
    } catch (error) {
      console.error('[uir] McDo store options failed', { error })
      return null
    }
  })()

  const uirForCopy: UirForCopy = {
    id: row.id,
    uir_ref: row.uir_ref ?? null,
    guard_name: row.guards?.full_name ?? null,
    guard_code: row.guards?.guard_code ?? null,
    location_name: row.detachments?.name ?? row.stores?.name ?? null,
    sa_name: null,
    review_status: row.review_status,
    risk_category: row.risk_category ?? null,
    incident_type: row.incident_type ?? null,
    incident_date: row.incident_date ?? null,
    created_at: row.created_at ?? null,
    who_text: row.who_text ?? null,
    what_text: row.what_text ?? null,
    when_text: row.when_text ?? null,
    where_text: row.where_text ?? null,
    why_text: row.why_text ?? null,
    how_text: row.how_text ?? null,
    actions_taken: row.actions_taken ?? null,
    agency_notified: row.agency_notified ?? null,
    guard_controllable: row.guard_controllable ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    email_recipients: row.email_recipients ?? null,
  }

  return (
    <ReportTextProvider initialRev={uir.narrative_rev} initialValues={pickNarrativeValues(row, UIR_NARRATIVE_FIELDS)}>
      <NarrativeHistoryProvider kind="uir" reportId={uir.id} enabled={aiReviewHint}>
      <div className="p-6 max-w-3xl space-y-6">
        <BreadcrumbName value={id} label={row.uir_ref ?? row.guards?.full_name} />

        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-gray-900">Unusual Incident Report</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {row.guards?.full_name ?? 'Unknown guard'}
              {row.guards?.guard_code ? ` · ${row.guards.guard_code}` : ''}
              {row.stores?.name ? ` · ${row.stores.name}` : ''}
              {' · Submitted '}
              <PhtDateTime value={new Date(row.created_at)} preset="medium" />
            </p>
            {(() => {
              const marker = lateFilingMarker(row.incident_date, row.filed_at, row.created_at)
              if (!marker) return null
              const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`
              return (
                <p className={`mt-1 flex items-center gap-2 text-xs ${marker.kind === 'late' ? 'text-orange-700' : 'text-gray-600'}`}>
                  <FiledLateChip incidentAt={row.incident_date} filedAt={row.filed_at} createdAt={row.created_at} />
                  <span>
                    {marker.kind === 'late'
                      ? <>Filed {days(marker.filedDays)} after the incident{marker.usedServerTime ? ' (time received by the server)' : ''}</>
                      : <>Filed on the phone {days(marker.filedDays)} after the incident, received by the server {days(marker.receivedDays)} after</>}
                  </span>
                </p>
              )
            })()}
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
            <UirDetailCopyButtons uir={uirForCopy} canEdit={canEdit} aiReviewHint={aiReviewHint} />
            {shareLinkLive && <UirLiveLinkChip />}
            <ReportStatusBadge value={row.review_status} />
            {access.isAdmin && <UirReassignButton id={row.id} canEdit={canEdit} />}
            {isSuperAdmin && <UirDeleteButton id={row.id} label={row.uir_ref ?? undefined} />}
          </div>
        </div>

        {viewOnly && (
          <p role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-800">
            Covering — view only. You can read this report because you are covering this site on the incident date; approving, rejecting and editing stay with the site&apos;s own team.
          </p>
        )}

        {rovingPick && (
          <McdoStorePickField
            key={`${rovingPick.stored ?? 'none'}:${rovingPick.picked ?? 'none'}`}   // a changed stored or effective pick remounts the field, so the shown choice and the compare-and-set value stay one read
            uirId={uir.id}
            options={rovingPick.options}
            picked={rovingPick.picked}
            stored={rovingPick.stored}
            canEdit={canEdit}
            locked={rovingPick.locked}
            lockedStoreName={rovingPick.lockedStoreName}
            sendState={rovingPick.sendState}
            isAdmin={access.isAdmin}
          />
        )}

        {/* Review decision — surfaced near the top so a reviewer can Approve /
            Send for Revision / Reject without scrolling past the full report.
            The editable form (UirReviewForm) stays below. */}
        <UirDecisionBar uirId={uir.id} reviewStatus={uir.review_status} canEdit={canEdit} aiReviewHint={aiReviewHint} mcdoPreview={mcdoPreview} />
        {aiReviewHint && uir.review_status === 'pending' && (
          <div id="ai-grammar-panel" role="region" aria-label="AI grammar review" tabIndex={-1} className="scroll-mt-4 empty:hidden focus:outline-none">
            <AiGrammarPanel kind="uir" reportId={uir.id} eligibilityKey={uir.review_status} />
          </div>
        )}

        {photoPublicUrls.length > 0 && (
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs font-medium text-gray-500 mb-2">Photos</p>
            <div className="flex flex-wrap gap-3">
              {photoPublicUrls.map((url, i) => (
                // tap-ok: wraps a 112×112 (w-28 h-28) photo thumbnail — already well over 44px, not a bare text link
                <a key={i} href={url} target="_blank" rel="noopener noreferrer">
                  <Image src={url} alt={`Photo ${i + 1}`} width={112} height={112} className="w-28 h-28 object-cover rounded-lg border border-gray-200" loading="lazy" />
                </a>
              ))}
            </div>
          </div>
        )}

        {row.latitude != null && (
          <p className="text-xs text-gray-500">
            GPS: {Number(row.latitude).toFixed(5)}, {Number(row.longitude).toFixed(5)}
          </p>
        )}

        <UirReviewForm uir={uir} canApprove={access.isAdmin} canEdit={canEdit} />

        <UirSiblingsPanel
          siblings={(siblingsData ?? []) as any[]}
          dutyStart={startSoundoff?.submitted_at ?? null}
          dutyEnd={endSoundoff?.submitted_at ?? null}
        />
        </div>
      </NarrativeHistoryProvider>
    </ReportTextProvider>
  )
}
