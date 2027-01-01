// components/reports/IncidentViewSheet.tsx
'use client'

import PhotoImage from '@/components/PhotoImage'
import { photoHref } from '@/lib/storage/media-href'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import PhotoLightbox from '@/components/PhotoLightbox'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import StatusActions from '@/components/reports/StatusActions'
import { useCiPendingCount } from '@/components/reports/ai-grammar/useCiPendingCount'
import ResendEmailForm from '@/components/reports/ResendEmailForm'
import CiPreviewEmailButton from '@/components/reports/CiPreviewEmailButton'
import { createClient } from '@/lib/supabase/client'
import { buildIncidentSummaryText } from '@/lib/reports/incident-summary'
import { incidentShareUrl } from '@/lib/reports/incident-deeplink'
import {
  updateIncidentStatus,
  resendIncidentEmail,
  getIncidentAutoRecipients,
  getIncidentDeliveryStatus,
} from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import type { RecipientGroupData } from '@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles'
import { normalizeRecipientPrefs, type RecipientPrefs } from '@/lib/reports/incident-recipients'
import {
  RISK_CATEGORY_COLORS, RISK_CATEGORY_LABELS,
  type RiskCategory, type IncidentStatus,
} from '@/types/reports'
import type { IncidentRow } from './IncidentTable'
import { CiShareLinkDialog } from '@/app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog'
import { CiLiveLinkChip } from '@/app/dashboard/reports/securityassistant/critical-incident/CiLiveLinkChip'
import { CiNudgeButton } from '@/app/dashboard/reports/securityassistant/critical-incident/CiNudgeButton'
import { DeliveryBadge, type DeliveryInfo } from '@/app/dashboard/reports/securityassistant/critical-incident/DeliveryBadge'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { profileName } from '@/lib/profiles/profile-names'

const BASE = '/dashboard/reports/securityassistant/critical-incident'

type IncidentFull = {
  id: string
  who_text: string | null; what_text: string | null; when_text: string | null
  where_text: string | null; why_text: string | null; how_text: string | null
  investigation_result: string | null; actions_taken: string | null; recommendation: string | null
  criticality_rating: number | null; agency_rating: number | null; guard_rating: number | null
  cctv_requested: boolean | null; cctv_given_to_police: boolean | null; cctv_form_url: string | null
  photo_urls: string[] | null; video_urls: string[] | null
  latitude: number | null; longitude: number | null
  resolution_notes: string | null; reviewer_notes: string | null; email_recipients: string | null
  last_emailed_at: string | null
  last_emailed_by: string | null
  last_email_recipients: { to?: string[]; cc?: string[]; bcc?: string[] } | null
  last_email_error: string | null
}

function daysBetween(from: string, now: number, to?: string | null): number {
  const end = to ? new Date(to).getTime() : now
  return Math.max(0, Math.floor((end - new Date(from).getTime()) / 86_400_000))
}
function fmtDays(n: number): string { return n === 0 ? 'Today' : n === 1 ? '1 day' : `${n} days` }

function RiskPill({ value }: { value: string | null }) {
  if (!value) {
    return <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-gray-200 text-[11px] text-gray-400">No risk code</span>
  }
  const v = value as RiskCategory
  const color = RISK_CATEGORY_COLORS[v] ?? 'bg-gray-100 border-gray-300 text-gray-700'
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-semibold ${color}`}>{RISK_CATEGORY_LABELS[v] ?? value}</span>
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-3 py-1.5 border-b border-gray-100 last:border-b-0">
      <p className="text-[11px] uppercase tracking-wide text-gray-500 font-medium">{label}</p>
      <div className="text-sm text-gray-800 break-words whitespace-pre-wrap">{children}</div>
    </div>
  )
}
function Txt({ value }: { value: string | null }) {
  return value ? <>{value}</> : <span className="text-gray-400">—</span>
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The live summary row (looked up from the parent list by id). */
  row: IncidentRow | null
  /** Snapshot of the section's ordered ids, for prev/next + auto-advance. */
  orderedIds: string[]
  onNavigate: (id: string) => void
  isAdmin: boolean
  /** Viewer's auth id — with the row's submitted_by, decides the sheet's "Edit"
   *  button (matches the detail gate: isAdmin || userId === submitted_by). */
  userId: string
  notificationEmails: string
  notificationCc?: string
  notificationBcc?: string
  /** Remembered recipient group preferences — passed from the page that owns the prefs row.
   *  If absent, defaults to all-on/To so the toggles still work correctly. */
  recipientPrefs?: RecipientPrefs
  /** Whether a live (unrevoked, unexpired) public share link exists for this CI. */
  shareLinkLive?: boolean
  /** Server-computed (Date.now()) — never derive from the device clock here.
   *  A `?view=` deep link can open this sheet on the very FIRST render (no
   *  user click needed), so the server HTML and the device clock can disagree
   *  and fail hydration if this read Date.now() directly. */
  nowMs: number
  /** Server hint (CI AI switch admits the viewer + reports-sa edit axis): without
   *  it the sheet never looks up the AI pending count. Default false = fail closed. */
  aiNudgeHint?: boolean
}

export default function IncidentViewSheet({
  open, onOpenChange, row, orderedIds, onNavigate, isAdmin, userId, notificationEmails, notificationCc = '', notificationBcc = '', recipientPrefs, shareLinkLive = false, nowMs, aiNudgeHint = false,
}: Props) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="sm:max-w-md w-full overflow-y-auto">
        {row && (
          <IncidentSheetBody
            key={row.id}
            row={row}
            orderedIds={orderedIds}
            onNavigate={onNavigate}
            onClose={() => onOpenChange(false)}
            isAdmin={isAdmin}
            canEdit={isAdmin || row.submitted_by === userId}
            notificationEmails={notificationEmails}
            notificationCc={notificationCc}
            notificationBcc={notificationBcc}
            recipientPrefs={recipientPrefs}
            shareLinkLive={shareLinkLive}
            nowMs={nowMs}
            aiNudgeHint={aiNudgeHint}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

function IncidentSheetBody({
  row, orderedIds, onNavigate, onClose, isAdmin, canEdit, notificationEmails, notificationCc, notificationBcc, recipientPrefs, shareLinkLive, nowMs, aiNudgeHint,
}: {
  row: IncidentRow; orderedIds: string[]; onNavigate: (id: string) => void
  onClose: () => void; isAdmin: boolean; canEdit: boolean; notificationEmails: string; notificationCc: string; notificationBcc: string
  recipientPrefs?: RecipientPrefs
  shareLinkLive: boolean
  nowMs: number
  aiNudgeHint: boolean
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  // Read-only count (never mounts the AI panel: that would make a paid model call
  // per opened row) for the send-email nudge. (3a)
  const aiPending = useCiPendingCount(row.id, aiNudgeHint && isAdmin && row.status === 'resolved')
  const [data, setData] = useState<IncidentFull | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [autoTo, setAutoTo] = useState<string[] | undefined>(undefined)
  const [autoData, setAutoData] = useState<RecipientGroupData | null>(null)
  const [lastEmailedByName, setLastEmailedByName] = useState<string | null>(null)
  const [shareOpen, setShareOpen] = useState(false)
  const [delivery, setDelivery] = useState<Record<string, DeliveryInfo> | null>(null)
  // Bumped after a resend that may have written: re-reads the incident (the "Last Emailed"
  // block is client-fetched, so router.refresh() alone never reaches it). The re-read is
  // quiet (see quietReloadRef) so the resend form and its result message stay mounted.
  const [reloadTick, setReloadTick] = useState(0)
  const quietReloadRef = useRef(false)

  // Lazy-load full detail on mount (the body is re-keyed by row.id, so a
  // prev/next navigation remounts and refetches cleanly).
  useEffect(() => {
    let cancelled = false
    const quiet = quietReloadRef.current
    quietReloadRef.current = false
    if (!quiet) { setLoading(true); setError(null) }
    const supabase = createClient()
    ;(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: full, error: err } = await (supabase as any)
        .from('sa_critical_incidents')
        .select('id, who_text, what_text, when_text, where_text, why_text, how_text, investigation_result, actions_taken, recommendation, criticality_rating, agency_rating, guard_rating, cctv_requested, cctv_given_to_police, cctv_form_url, photo_urls, video_urls, latitude, longitude, resolution_notes, reviewer_notes, email_recipients, last_emailed_at, last_emailed_by, last_email_recipients, last_email_error')
        .eq('id', row.id)
        .is('deleted_at', null)
        .maybeSingle()
      if (cancelled) return
      // A failed quiet re-read keeps what is on screen rather than replacing it with an error.
      if (quiet && (err || !full)) return
      if (err) { setError(err.message); setLoading(false); return }
      if (!full) { setError('Incident not found (or you do not have access).'); setLoading(false); return }
      setData(full as IncidentFull); setLoading(false)
      // Resolve the sender's display name for the "Last Emailed" line (admin only).
      const emailedBy = (full as IncidentFull).last_emailed_by
      if (isAdmin && emailedBy) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: by } = await (supabase as any)
          .from('profiles').select('full_name, first_name, last_name').eq('id', emailedBy).maybeSingle()
        if (!cancelled) setLastEmailedByName(profileName(by))
      }
      // Per-address delivery status for the "Last Emailed" section (admin only).
      if (isAdmin && (full as IncidentFull).last_emailed_at) {
        // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
        await whenStreamSettled()
        if (cancelled) return
        getIncidentDeliveryStatus(row.id)
          .then((r) => { if (!cancelled) setDelivery(r) })
          .catch((e) => { console.error('[ci-delivery] status fetch failed', e); if (!cancelled) setDelivery(null) })
      }
    })()
    return () => { cancelled = true }
  }, [row.id, isAdmin, reloadTick])

  // Resolve the auto-added To recipients (SA + ops mailbox) and the bounce
  // warnings server-side so the send/resend panel previews exactly who will be
  // copied. Re-read with the incident after a send that may have written
  // (reloadTick): a bounce from that send must show up. The body is keyed by
  // row.id, so a tick > 0 is always the SAME incident — that read keeps the
  // current groups on screen (no flash, the form stays mounted) and a failure
  // keeps them too.
  useEffect(() => {
    if (!isAdmin) return
    let cancelled = false
    const reread = reloadTick > 0
    if (!reread) { setAutoTo(undefined); setAutoData(null) }
    // // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : getIncidentAutoRecipients(row.id)))
      .then((r) => {
        if (!cancelled && r) {
          setAutoTo(r.to)
          setAutoData({ detachmentEmail: r.detachmentEmail, clientRecipients: r.clientRecipients, clientCc: r.clientCc, clientBcc: r.clientBcc, saOps: r.saOps, invalid: r.invalid, bounced: r.bounced, bounceCheckFailed: r.bounceCheckFailed })
        }
      })
      .catch((e) => {
        if (cancelled) return
        if (reread) { console.error('[delivery-status] auto-recipient re-read failed', e); return }
        setAutoTo(undefined); setAutoData(null)
      })
    return () => { cancelled = true }
  }, [row.id, isAdmin, reloadTick])

  const idx = orderedIds.indexOf(row.id)
  const prevId = idx > 0 ? orderedIds[idx - 1] : null
  const nextId = idx >= 0 && idx < orderedIds.length - 1 ? orderedIds[idx + 1] : null

  // Arrow keys step through the section snapshot (← prev / → next). Arrows are not
  // character keys, so they work with single-key shortcuts off. Ignore modifier
  // combos (Shift included) and keystrokes aimed at a form field. This surface IS
  // a dialog, so its own SheetContent is exempt from the open-modal check, but a
  // dialog opened OVER it (email preview, also opened from the inline resend form; status confirm; share link) suspends
  // stepping: moving would unmount that dialog. Menu / already-handled stay off.
  // The body is re-keyed by row.id, so prevId/nextId stay fresh.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (shouldIgnoreShortcutKey(e, { blockShift: true, ignoreMenus: false, ownModalSelector: '[data-slot="sheet-content"]', ignoreDefaultPrevented: false })) return
      if (e.key === 'ArrowLeft' && prevId) { e.preventDefault(); onNavigate(prevId) }
      else if (e.key === 'ArrowRight' && nextId) { e.preventDefault(); onNavigate(nextId) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [prevId, nextId, onNavigate])

  useShortcutSection(
    prevId || nextId
      ? { title: 'This incident', items: [{ keys: ['←', '→'], label: 'Previous / next incident in the section' }] }
      : null,
  )

  const isResolved = row.status === 'resolved' || row.status === 'email_sent'
  const openDays = isResolved ? daysBetween(row.created_at, nowMs, row.resolved_at) : daysBetween(row.created_at, nowMs)

  // Client-related fix links open the specific client's edit form (?client=<id>)
  // when we know the client id; fall back to the bare list when we don't (never
  // emit `?client=undefined`).
  const clientCompanyUrl = row.detachments?.client_id
    ? `/dashboard/admin/clients/companies?client=${row.detachments.client_id}`
    : '/dashboard/admin/clients/companies'
  const recipientFixLinks = {
    detachment_email: row.detachment_id ? `/dashboard/admin/clients/detachments/${row.detachment_id}` : undefined,
    client_recipients: clientCompanyUrl,
    client_cc: clientCompanyUrl,
    client_bcc: clientCompanyUrl,
  }
  const resolvedPrefs = recipientPrefs ?? normalizeRecipientPrefs({})

  const readable = (url: string | null): url is string => url !== null
  const photoUrls = (data?.photo_urls ?? []).map((p) => photoHref(p)).filter(readable)
  const videoUrls = (data?.video_urls ?? []).map((p) => photoHref(p, 'videos')).filter(readable)
  const cctvUrl = photoHref(data?.cctv_form_url)

  function handleCopy() {
    const text = buildIncidentSummaryText({
      incident_type: row.incident_type,
      who_text: data?.who_text ?? null, what_text: data?.what_text ?? null,
      when_text: data?.when_text ?? null, where_text: data?.where_text ?? null,
      why_text: data?.why_text ?? null, how_text: data?.how_text ?? null,
    })
    navigator.clipboard.writeText(text)
      .then(() => toast.success('Summary copied'))
      .catch(() => toast.error('Copy failed'))
  }

  function handleCopyLink() {
    const url = incidentShareUrl(window.location.origin, row.id)
    navigator.clipboard.writeText(url)
      .then(() => toast.success('Link copied'))
      .catch(() => toast.error('Copy failed'))
  }

  // ONE repaint for a settled call that may have written: refresh the server-rendered list AND
  // quietly re-read this sheet's own client-fetched detail (the list refresh alone never reaches it).
  // The list refresh goes through the safe refresh, which probes first so an unreachable server shows the connection toast instead of hard-reloading
  // the page (h34). Not awaited: nothing here holds a lock (the form's own pending state ends with the action).
  const repaint = () => {
    void safeRefresh()
    quietReloadRef.current = true
    setReloadTick((t) => t + 1)
  }

  // The same repaint after a REJECTED call (the write may have landed), or a returned refusal that owes a recovery refresh.
  const repaintSafely = () => {
    void safeRefresh()
    quietReloadRef.current = true
    setReloadTick((t) => t + 1)
  }

  // After a successful status change: refresh the list, then auto-advance to
  // the next incident in the snapshot (or close if this was the last one). With no status change
  // the sheet stays on this incident, so its client-fetched detail is re-read as well.
  function afterStatusChange(changed: boolean) {
    if (!changed) { repaint(); return }
    void safeRefresh()
    if (nextId) onNavigate(nextId)
    else if (prevId) onNavigate(prevId)
    else onClose()
  }

  const wrappedStatusAction = async (
    prev: { error?: string; success?: boolean; wrote?: boolean }, fd: FormData,
  ) => {
    // updateIncidentStatus no longer revalidatePath()s. This feeds useActionState, so a rejection
    // (network drop, deploy) must come back as an error STATE — thrown, it would reach the error
    // boundary. A failed review send rolls the incident back and returns `{ error, wrote }` — rows
    // changed, so repaint, but stay on this incident. A rejection may follow a real write (only the
    // response lost): repaint once, but do not navigate away.
    let res: Awaited<ReturnType<typeof updateIncidentStatus>>
    try {
      res = await updateIncidentStatus(row.id, prev, fd)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'incident-sheet:status')
      if (!isSignedOutRejection(e)) repaintSafely()
      return { error: actionFailureText(e, 'Status change failed — check your connection and try again.') }
    }
    const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
    if (res?.success) {
      const changed = (fd.get('new_status') as string) !== row.status
      toast.success(changed ? 'Status updated.' : 'Saved.')
      afterStatusChange(changed)
    } else if (res?.wrote) {
      // Claimed, the send failed, and the incident was handed back to Resolved:
      // repaint the list and this sheet's own client-fetched data; no navigation.
      repaint()
    } else if (owed) {
      repaintSafely() // a returned refusal wrote and revalidated nothing: run the owed recovery refresh
    }
    return res
  }
  const wrappedResendAction = async (
    prev: { error?: string; success?: boolean }, fd: FormData,
  ) => {
    // This feeds ResendEmailForm's useActionState, so a rejection (network drop, deploy) must
    // come back as an error STATE — thrown, it would reach the error boundary and replace the
    // sheet. resendIncidentEmail writes before it can fail (it saves the notification defaults,
    // then the send writes last_emailed_*), so the write may have landed with only the response
    // lost. The action has no revalidatePath, so EVERY settled call that may have written repaints
    // once: success (incl. emailError), a rejection, and a returned { error, wrote } (after the
    // settings upsert). A pre-write refusal ({ error } with no `wrote`) writes nothing: no refresh.
    // Success / wrote also re-read this sheet's own "Last Emailed" data (client-fetched).
    let res: Awaited<ReturnType<typeof resendIncidentEmail>>
    try {
      res = await resendIncidentEmail(row.id, prev, fd)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'incident-sheet:resend')
      if (!isSignedOutRejection(e)) repaintSafely()
      return { error: actionFailureText(e, 'Resend failed — check your connection and try again. The email may already have been sent.') }
    }
    const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
    if (res?.success || res?.wrote) repaint()
    else if (owed) repaintSafely() // a pre-write refusal revalidated nothing: run the owed recovery refresh
    if (res?.success) {
      if (res.emailError) toast.error(`Resend could not be delivered: ${res.emailError}`)
      else toast.success('Email resent.')
    }
    return res
  }

  return (
    <>
      <SheetHeader>
        <div className="flex items-center gap-2 flex-wrap">
          <ReportStatusBadge value={row.status as IncidentStatus} />
          <RiskPill value={row.risk_category} />
        </div>
        <SheetTitle className="text-base mt-1">{row.incident_type ?? 'Critical Incident'}</SheetTitle>
        <SheetDescription>
          {row.incident_ref && <span className="font-mono">{row.incident_ref} · </span>}
          {row.detachments?.name ?? '—'}
          {row.security_assistants?.full_name ? ` · ${row.security_assistants.full_name}` : ''}
        </SheetDescription>
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <button type="button" onClick={() => prevId && onNavigate(prevId)} disabled={!prevId}
            title="Previous incident (←)" aria-keyshortcuts="ArrowLeft"
            className={`px-2 py-1 text-xs rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}>← Prev</button>
          <span className="text-[11px] text-gray-400 tabular-nums">{idx >= 0 ? idx + 1 : '—'} of {orderedIds.length}</span>
          <button type="button" onClick={() => nextId && onNavigate(nextId)} disabled={!nextId}
            title="Next incident (→)" aria-keyshortcuts="ArrowRight"
            className={`px-2 py-1 text-xs rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}>Next →</button>
          <div className="ml-auto flex items-center gap-2">
            {isAdmin && (
              <CiPreviewEmailButton
                incidentId={row.id}
                toRaw={notificationEmails}
                ccRaw={notificationCc}
                bccRaw={notificationBcc}
                groups={recipientPrefs}
              />
            )}
            <button type="button" onClick={handleCopyLink}
              title="Copy a shareable link to this incident"
              className={`px-2 py-1 text-xs rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 ${TAP_MD}`}>Copy link</button>
            <button type="button" onClick={handleCopy} disabled={loading || !data}
              className={`px-2 py-1 text-xs rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}>Copy summary</button>
          </div>
        </div>
      </SheetHeader>

      <div className="px-4 pb-4 space-y-4">
        {isAdmin && row.status === 'unresolved' && <CiNudgeButton incidentId={row.id} />}
        {loading && <p className="text-sm text-gray-500 py-6">Loading…</p>}
        {error && <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</p>}
        {data && (
          <>
            {isAdmin && (
              row.status === 'email_sent'
                ? <ResendEmailForm
                    incidentId={row.id}
                    notificationEmails={notificationEmails}
                    notificationCc={notificationCc}
                    notificationBcc={notificationBcc}
                    alwaysToRecipients={autoTo}
                    autoRecipientData={autoData ?? undefined}
                    recipientPrefs={autoData ? resolvedPrefs : undefined}
                    recipientFixLinks={recipientFixLinks}
                    action={wrappedResendAction}
                  />
                : <StatusActions
                    currentStatus={row.status as IncidentStatus}
                    isAdmin
                    incidentId={row.id}
                    canResolve
                    notificationEmails={notificationEmails}
                    notificationCc={notificationCc}
                    notificationBcc={notificationBcc}
                    alwaysToRecipients={autoTo}
                    autoRecipientData={autoData ?? undefined}
                    recipientPrefs={autoData ? resolvedPrefs : undefined}
                    recipientFixLinks={recipientFixLinks}
                    reviewerNotes={data.reviewer_notes}
                    action={wrappedStatusAction}
                    aiPendingCount={aiPending}
                    onReviewAi={() => router.push(`/dashboard/reports/securityassistant/critical-incident/${row.id}`)}
                  />
            )}

            <section>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Incident</h3>
              <FieldRow label="Type"><Txt value={row.incident_type} /></FieldRow>
              <FieldRow label="Date / Time"><PhtDateTime value={row.incident_date} preset="medium" /></FieldRow>
              <FieldRow label="Reported"><PhtDateTime value={row.created_at} preset="medium" /></FieldRow>
              <FieldRow label={isResolved ? 'Days to close' : 'Days open'}>{fmtDays(openDays)}</FieldRow>
            </section>

            <section>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">5W + H</h3>
              <FieldRow label="WHO"><Txt value={data.who_text} /></FieldRow>
              <FieldRow label="WHAT"><Txt value={data.what_text} /></FieldRow>
              <FieldRow label="WHEN"><Txt value={data.when_text} /></FieldRow>
              <FieldRow label="WHERE"><Txt value={data.where_text} /></FieldRow>
              <FieldRow label="WHY"><Txt value={data.why_text} /></FieldRow>
              <FieldRow label="HOW"><Txt value={data.how_text} /></FieldRow>
            </section>

            <section>
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Assessment</h3>
              <FieldRow label="Criticality">{data.criticality_rating != null ? `${data.criticality_rating}/10` : '—'}</FieldRow>
              <FieldRow label="Agency ctrl.">{data.agency_rating != null ? `${data.agency_rating}/10` : '—'}</FieldRow>
              <FieldRow label="Guard ctrl.">{data.guard_rating != null ? `${data.guard_rating}/10` : '—'}</FieldRow>
              <FieldRow label="Investigation"><Txt value={data.investigation_result} /></FieldRow>
              <FieldRow label="Actions"><Txt value={data.actions_taken} /></FieldRow>
              <FieldRow label="Recommend"><Txt value={data.recommendation} /></FieldRow>
            </section>

            {(data.cctv_requested || cctvUrl) && (
              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">CCTV</h3>
                <FieldRow label="Requested">{data.cctv_requested ? 'Yes' : 'No'}</FieldRow>
                <FieldRow label="To police">{data.cctv_given_to_police ? 'Yes' : 'No'}</FieldRow>
                {cctvUrl && <FieldRow label="Form"><a href={cctvUrl} target="_blank" rel="noopener noreferrer" className={`text-blue-600 hover:underline inline-flex items-center md:inline ${TAP_MD}`}>View CCTV form →</a></FieldRow>}
              </section>
            )}

            {photoUrls.length > 0 && (
              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Photos ({photoUrls.length})</h3>
                <div className="flex flex-wrap gap-2">
                  {photoUrls.map((url, i) => (
                    <PhotoLightbox key={i} src={url} alt={`Photo ${i + 1}`} className="w-20 h-20">
                      <PhotoImage src={url} alt={`Photo ${i + 1}`} width={80} height={80}
                        className="w-20 h-20 object-cover rounded-md border border-gray-200" loading="lazy" unoptimized />
                    </PhotoLightbox>
                  ))}
                </div>
              </section>
            )}

            {videoUrls.length > 0 && (
              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Videos ({videoUrls.length})</h3>
                <div className="space-y-2">
                  {videoUrls.map((url, i) => (
                    <video key={i} src={url} controls preload="metadata" className="w-full rounded-md border border-gray-200 bg-black" />
                  ))}
                </div>
              </section>
            )}

            {(data.resolution_notes || data.reviewer_notes) && (
              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Resolution &amp; Review</h3>
                {data.resolution_notes && <FieldRow label="Resolution"><Txt value={data.resolution_notes} /></FieldRow>}
                {data.reviewer_notes && <FieldRow label="Reviewer"><Txt value={data.reviewer_notes} /></FieldRow>}
              </section>
            )}

            {isAdmin && data.last_emailed_at && (
              <section>
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Last Emailed</h3>
                <FieldRow label="When">
                  <PhtDateTime value={data.last_emailed_at} preset="medium" />{lastEmailedByName ? ` · by ${lastEmailedByName}` : ''}
                </FieldRow>
                {data.last_email_error ? (
                  <div className="my-1.5 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                    <svg className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-red-800">Email delivery failed</p>
                      <p className="text-xs text-red-700 break-words">{data.last_email_error}</p>
                      <p className="text-[11px] text-red-600 mt-0.5">Recipients were <strong>not</strong> notified — resend to try again.</p>
                    </div>
                  </div>
                ) : null}
                {data.last_email_recipients?.to?.length ? (
                  <FieldRow label="To">
                    <div className="flex flex-wrap gap-x-2 gap-y-1">
                      {data.last_email_recipients.to.map((addr) => (
                        <span key={addr} className="inline-flex items-center gap-1 break-all">
                          {addr}
                          <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                        </span>
                      ))}
                    </div>
                  </FieldRow>
                ) : null}
                {data.last_email_recipients?.cc?.length ? (
                  <FieldRow label="CC">
                    <div className="flex flex-wrap gap-x-2 gap-y-1">
                      {data.last_email_recipients.cc.map((addr) => (
                        <span key={addr} className="inline-flex items-center gap-1 break-all">
                          {addr}
                          <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                        </span>
                      ))}
                    </div>
                  </FieldRow>
                ) : null}
                {data.last_email_recipients?.bcc?.length ? (
                  <FieldRow label="BCC">
                    <div className="flex flex-wrap gap-x-2 gap-y-1">
                      {data.last_email_recipients.bcc.map((addr) => (
                        <span key={addr} className="inline-flex items-center gap-1 break-all">
                          {addr}
                          <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                        </span>
                      ))}
                    </div>
                  </FieldRow>
                ) : null}
                {delivery && Object.values(delivery).some((d) => ['bounced', 'complained', 'failed'].includes(d.status)) ? (
                  <p className="text-[11px] text-red-700 mt-1">
                    One or more addresses did not receive this email — hover a red badge for the reason, and fix the address before the next send.
                  </p>
                ) : null}
                <Link
                  href={`/dashboard/admin/audit-log?resource=sa_critical_incident:${row.id}&q=critical_incident.email_sent`}
                  className={`inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 font-medium mt-1 ${TAP_MD}`}
                >
                  View email history →
                </Link>
              </section>
            )}
          </>
        )}
      </div>

      <div className="mt-auto border-t border-gray-200 p-4 space-y-2">
        <div className="flex items-center gap-2">
          {shareLinkLive && <CiLiveLinkChip className="ml-1" />}
          <button
            type="button"
            onClick={() => setShareOpen(true)}
            className={`flex-1 px-3 py-2 text-xs font-medium text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors ${TAP_MD}`}
          >
            🌐 Share with client…
          </button>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" className={`flex-1 ${TAP_MD}`} onClick={onClose}>Close</Button>
          {canEdit ? (
            <>
              <Button asChild variant="outline" className={`flex-1 ${TAP_MD}`}>
                {/* Button's asChild merges its className onto this Link at render (Radix
                    Slot), but the guard reads source text — repeat the class so it's
                    greppable directly on the tag that ends up in the DOM. */}
                <Link href={`${BASE}/${row.id}`} className={TAP_MD}>Open</Link>
              </Button>
              <Button asChild className={`flex-1 ${TAP_MD}`}>
                {/* Button's asChild merges its className onto this Link at render (Radix
                    Slot), but the guard reads source text — repeat the class so it's
                    greppable directly on the tag that ends up in the DOM. */}
                <Link href={`${BASE}/${row.id}?edit=1`} className={TAP_MD}>Edit</Link>
              </Button>
            </>
          ) : (
            <Button asChild className={`flex-1 ${TAP_MD}`}>
              {/* Button's asChild merges its className onto this Link at render (Radix
                  Slot), but the guard reads source text — repeat the class so it's
                  greppable directly on the tag that ends up in the DOM. */}
              <Link href={`${BASE}/${row.id}`} className={TAP_MD}>Open Full Editor</Link>
            </Button>
          )}
        </div>
      </div>

      <CiShareLinkDialog
        ciId={row.id}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />
    </>
  )
}
