'use client'

import PhotoImage from '@/components/PhotoImage'
import { useState, useRef, useTransition, useEffect } from 'react'
import { useActionState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import RatingSelector from '@/components/reports/RatingSelector'
import StatusActions from '@/components/reports/StatusActions'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import EagerUploader from '@/components/reports/EagerUploader'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import ResendEmailForm from '@/components/reports/ResendEmailForm'
import { Textarea } from '@/components/ui/textarea'
import {
  RISK_CATEGORY_LABELS,
  RISK_BAND_HEX,
  INCIDENT_RATING_SCALES,
  INCIDENT_RATING_ANCHORS,
  type SaCriticalIncident,
  type RiskCategory,
  type IncidentStatus,
} from '@/types/reports'
import type { RecipientGroupData } from '../RecipientGroupToggles'
import type { RecipientPrefs, FixLinkKey } from '@/lib/reports/incident-recipients'
import {
  updateSACriticalIncident,
  updateIncidentStatus,
  resendIncidentEmail,
  resendIncidentEmailToLastRecipients,
  reassignIncidents,
  getIncidentDeliveryStatus,
} from '../actions'
import { softDeleteIncidents } from '@/app/dashboard/admin/reports-trash/actions'
import { toast } from 'sonner'
import ReassignDialog from '@/components/admin/bulk/ReassignDialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { CiShareLinkDialog } from '../CiShareLinkDialog'
import { CiLiveLinkChip } from '../CiLiveLinkChip'
import { CiNudgeButton } from '../CiNudgeButton'
import type { CiNudgeStatus } from '../nudge-actions'
import CiPreviewEmailButton from '@/components/reports/CiPreviewEmailButton'
import { DeliveryBadge, type DeliveryInfo } from '../DeliveryBadge'
import { isoToPhtLocal } from '@/lib/datetime/pht'
import { TAP_ALWAYS, TAP_MD, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import AssignOwnerDialog from '@/components/reports/AssignOwnerDialog'
import UirsBeforeCard from '@/components/reports/UirsBeforeCard'
import { ownerLabel } from '@/lib/critical-incidents/owner'
import { assignIncident, setIncidentSharedAudience, type AssignableUser, type UirsBeforeResult, type SharedAudience } from '../assign-actions'
import { useNarrativeForm, NarrativeConflictNotice } from '@/components/reports/narrative-form'
import { CI_NARRATIVE_FIELDS, pickNarrativeValues, type NarrativeField } from '@/lib/reports/narrative-fields'
import AiGrammarPanel from '@/components/reports/ai-grammar/AiGrammarPanel'
import { useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'
import { useNarrativeBridge } from '@/components/reports/ai-grammar/useNarrativeBridge'
import { useAiNudgeCount } from '@/components/reports/ai-grammar/useAiNudgeCount'
import { focusAiPanel } from '@/components/reports/ai-grammar/focus-ai-panel'
import { NarrativeHistoryLink } from '@/components/reports/ai-grammar/NarrativeHistory'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

const SHARED_AUDIENCE_LABELS: Record<Exclude<SharedAudience, null>, string> = {
  admins_sa: 'Admins and SAs',
  admins_sa_supervisors: 'Admins, SAs and supervisors',
}

// Who can read a case shared at this tier — the body of the Share confirm dialog.
function sharedAudienceDescription(tier: Exclude<SharedAudience, null>): string {
  const audienceDesc = tier === 'admins_sa'
    ? 'every admin and Security Assistant'
    : 'every admin, Security Assistant, and supervisor'
  return `${audienceDesc[0].toUpperCase()}${audienceDesc.slice(1)} will be able to read this case, even if it is not theirs — not just a public link, actual visibility inside the app. Use this to publish an example case for training or reference.`
}

interface Props {
  incident: SaCriticalIncident & {
    detachments: { name: string } | null
    security_assistants: { full_name: string } | null
    owner: { full_name: string | null } | null
  }
  assignableUsers: AssignableUser[]
  uirsBefore: UirsBeforeResult
  photoUrls: string[]
  videoUrls: string[]
  cctvFormUrl: string | null
  canEdit: boolean
  /** When true (and canEdit), open the report directly in edit mode — set by a
   *  ?edit=1 deep link from the list's Action column "Edit" button. */
  initialEditing?: boolean
  canResolve: boolean
  isAdmin: boolean
  /** Lets a non-admin "take" an unowned/other's case (assignMode) — false for
   *  a viewer who is neither SA nor admin (a supervisor reading a case shared
   *  at the admins_sa_supervisors tier, D15b). */
  isSa: boolean
  isSuperAdmin?: boolean
  notificationEmails: string
  notificationCc: string
  notificationBcc: string
  /** Resolved auto-added To recipients (reporting SA + ops mailbox). */
  alwaysToRecipients: string[]
  /** Resolved client-level CI email recipients (site override → client fallback). Read-only preview. */
  clientRecipients: string[]
  /** Structured auto-recipient group data for RecipientGroupToggles (admin only). */
  autoRecipientData?: RecipientGroupData
  /** Remembered recipient group preferences (which groups are on/off, To vs CC). */
  recipientPrefs?: RecipientPrefs
  /** Deep-links to fix a missing/invalid address per category. */
  recipientFixLinks?: Partial<Record<FixLinkKey, string>>
  /** Display name (or email) of the admin who last emailed this incident. */
  lastEmailedByName: string | null
  /** Error from the most recent email send (null = last send OK). */
  lastEmailError: string | null
  userId: string
  /** Whether a live (unrevoked, unexpired) public share link exists for this CI. */
  shareLinkLive?: boolean
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration.
  nowMs: number
  /** Server hint: the ci_review switch admits this viewer. Mounts the AI panel (no hint = no panel, no review call). */
  aiReviewHint?: boolean
  /** Server hint (ciRatesAudience): show the header's "Coaching →" link to this SA's CI coaching page. */
  showSaCoaching?: boolean
  /** The latest "Nudge owner" reminder on this incident (admins only), read by the page for the "Nudged Xh ago" chip. */
  nudgeStatus?: CiNudgeStatus
}

const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_ALWAYS}`
const labelCls = 'block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1'

/** A checkbox whose wrapping `<label>` is the 44px target — the `CheckRow`
 *  idiom (`mcdonalds/inspection/new/SAInspectionSPForm.tsx`), seeded from
 *  `defaultChecked` since this form is submitted via `FormData` on save
 *  (uncontrolled elsewhere in the page), not `useActionState`-controlled. */
function CctvCheckRow({
  name, label, defaultChecked, color, onChange,
}: { name: string; label: string; defaultChecked: boolean; color: 'blue' | 'green'; onChange?: (checked: boolean) => void }) {
  const [checked, setChecked] = useState(defaultChecked)
  const checkedLabelCls = color === 'blue' ? 'bg-blue-50 border-blue-200' : 'bg-green-50 border-green-200'
  const checkedGlyphCls = color === 'blue' ? 'bg-blue-600 border-blue-600' : 'bg-green-600 border-green-600'
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? checkedLabelCls : 'bg-gray-50 border-gray-200'
    }`}>
      <input type="checkbox" name={name} value="true" checked={checked}
        onChange={(e) => { setChecked(e.target.checked); onChange?.(e.target.checked) }} className="sr-only" />
      <span className={`flex-shrink-0 w-5 h-5 rounded border-2 flex items-center justify-center transition-colors ${
        checked ? checkedGlyphCls : 'border-gray-300 bg-white'
      }`}>
        {checked && (
          <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
      <span className="text-sm text-gray-700">{label}</span>
    </label>
  )
}

function RatingDisplay({ value }: { value: number | null | undefined }) {
  if (!value) return <p className="text-sm text-gray-400">—</p>
  return (
    <div className="flex items-center gap-2 mt-0.5">
      <div className="flex gap-1">
        {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
          <span
            key={n}
            className={`w-6 h-6 flex items-center justify-center rounded text-xs font-semibold ${
              n === value
                ? 'bg-blue-600 text-white'
                : n < value
                ? 'bg-blue-100 text-blue-400'
                : 'bg-gray-100 text-gray-300'
            }`}
          >
            {n}
          </span>
        ))}
      </div>
      <span className="text-sm font-semibold text-gray-700">{value}/10</span>
    </div>
  )
}

function Field({ label, value, historyField }: { label: string; value: string | null | undefined; historyField?: NarrativeField }) {
  if (!value) return null
  return (
    <div>
      <p className={labelCls}>{label}</p>
      <p className="text-sm text-gray-900 whitespace-pre-wrap">{value}</p>
      {historyField && <NarrativeHistoryLink field={historyField} />}
    </div>
  )
}

function RiskBadge({ category }: { category: RiskCategory }) {
  const colors: Record<RiskCategory, string> = {
    blue: 'bg-blue-100 text-blue-800 border-blue-200',
    red: 'bg-red-100 text-red-800 border-red-200',
    orange: 'bg-orange-100 text-orange-800 border-orange-200',
    green: 'bg-green-100 text-green-800 border-green-200',
  }
  return (
    <span className={`inline-flex px-2.5 py-1 rounded-lg text-xs font-semibold border ${colors[category]}`}>
      {RISK_CATEGORY_LABELS[category]}
    </span>
  )
}

export default function CriticalIncidentDetail({
  incident, photoUrls, videoUrls, cctvFormUrl, canEdit, initialEditing, canResolve, isAdmin, isSa, isSuperAdmin, notificationEmails, notificationCc, notificationBcc, alwaysToRecipients, clientRecipients, autoRecipientData, recipientPrefs, recipientFixLinks, lastEmailedByName, lastEmailError, userId, shareLinkLive = false, assignableUsers, uirsBefore, nowMs, aiReviewHint = false, showSaCoaching = false, nudgeStatus = null,
}: Props) {
  const [isEditing, setIsEditing] = useState(!!initialEditing)
  const [shareOpen, setShareOpen] = useState(false)
  const [resendingLast, setResendingLast] = useState(false)
  const [editState, editAction, isPending] = useActionState(
    updateSACriticalIncident.bind(null, incident.id),
    {}
  )
  // One source of truth for the narrative on this page (spec §5.2): the AI
  // panel's applies, conflicts and this form's saves all land here.
  const reportText = useReportText()
  const aiNudgeCount = useAiNudgeCount(aiReviewHint)   // 0 (and the provider count reset) once the review switch is off
  const narrativeValue = (f: NarrativeField): string | null => {
    const v = reportText ? reportText.values[f] : undefined
    return v !== undefined ? v : ((incident as unknown as Record<string, string | null>)[f] ?? null)
  }
  const narrative = useNarrativeForm({
    fields: CI_NARRATIVE_FIELDS,
    initial: reportText
      ? { rev: reportText.rev, values: reportText.values }
      : { rev: Number(incident.narrative_rev ?? 0), values: pickNarrativeValues(incident, CI_NARRATIVE_FIELDS) },
    saveState: editState,
    pending: isPending,
  })
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const formRef = useRef<HTMLFormElement>(null)
  const [, startTransition] = useTransition()
  const [isDeleting, startDelete] = useTransition()
  const [addPhotoState, setAddPhotoState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })
  const [cctvState, setCctvState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })
  const [reassignOpen, setReassignOpen] = useState(false)
  const [sharePending, startShareTransition] = useTransition()
  const [deleteOpen, setDeleteOpen] = useState(false)
  // Share-with-staff confirm: `open` and the captured tier are separate so the dialog copy does not
  // blank while Radix animates it closed (the tier is only overwritten on the next open).
  const [audienceConfirmOpen, setAudienceConfirmOpen] = useState(false)
  const [audienceTarget, setAudienceTarget] = useState<Exclude<SharedAudience, null> | null>(null)
  const [delivery, setDelivery] = useState<Record<string, DeliveryInfo> | null>(null)
  const [cctvReqOn, setCctvReqOn] = useState(incident.cctv_requested)
  const [cctvGivenOn, setCctvGivenOn] = useState(incident.cctv_given_to_police)
  // The owner as SHOWN. assignIncident deliberately skips revalidatePath ("the list page
  // is heavy"), so the only thing that used to bring the new owner back was the
  // un-awaited router.refresh() in onAssign below — a whole force-dynamic re-render, five
  // queries, while the dialog had already closed on a success toast. The label sat on
  // "Unowned" for the duration (e2e/critical-incident-owner.spec.ts:75 hard-failed on it
  // for three nightlies). Paint from the action's own response instead; the refresh still
  // runs and this reconciles to the server's copy when it lands.
  const [owner, setOwner] = useState<{ assignedTo: string | null; ownerName: string | null }>({
    assignedTo: incident.assigned_to,
    ownerName: incident.owner?.full_name ?? null,
  })
  const serverOwnerName = incident.owner?.full_name ?? null
  useEffect(() => {
    setOwner({ assignedTo: incident.assigned_to, ownerName: serverOwnerName })
  }, [incident.assigned_to, serverOwnerName])
  // The sharing audience, painted the same way: setIncidentSharedAudience revalidates nothing, so a saved change shows from the action's result even when
  // the safe refresh's probe fails and the page keeps its old props; reconciled to the server's copy on every fresh incident payload (even one with the same audience as the server's last copy).
  const [sharedAudience, setSharedAudience] = useState<SharedAudience>(incident.shared_audience ?? null)
  useEffect(() => { setSharedAudience(incident.shared_audience ?? null) }, [incident])

  useEffect(() => {
    if (!isAdmin || !incident.last_emailed_at) return
    let cancelled = false
    setDelivery(null) // clear the previous send's badges before the fresh fetch lands
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? undefined : getIncidentDeliveryStatus(incident.id)))
      .then((r) => { if (!cancelled && r !== undefined) setDelivery(r) })
      .catch((e) => { console.error('[ci-delivery] status fetch failed', e); if (!cancelled) setDelivery(null) })
    return () => { cancelled = true }
  }, [isAdmin, incident.id, incident.last_emailed_at])

  // On save success, exit edit mode. This MUST be an effect, not a render-phase
  // `if (state.success) { setIsEditing(false); router.refresh() }`: calling
  // router.refresh() while rendering starts a second RSC fetch inside the
  // action's own transition, so `isPending` never settles — the button sits on
  // "Saving…" and the edit form stays open long after the action returned 200
  // (React also warns "Cannot update a component while rendering a different
  // component"). The action already calls revalidatePath, so its response
  // carries the fresh page data; no extra refresh is needed.
  useEffect(() => {
    if (editState.success) setIsEditing(false)
  }, [editState])

  // A successful save pushes ITS text + rev into the shared text, and the form is reconciled to the provider's newer text after a delayed
  // save reply (R13: Keep mine + an older reply must not leave it behind).
  useNarrativeBridge(reportText, editState, narrative, CI_NARRATIVE_FIELDS)

  // StatusActions' action. updateIncidentStatus no longer revalidatePath()s, so this is the
  // page's only repaint — and it runs in `finally`, not just on success: a failed review
  // send rolls back and returns { error, wrote } after writing last_emailed_*, so an { error } —
  // or a lost response — can still leave the "Last Emailed" card stale. A rejection must not escape
  // (it feeds useActionState), so it becomes an error state. Runs after the action settles,
  // never during render (see the effect note above).
  const statusAction = async (prev: { error?: string; success?: boolean; wrote?: boolean }, fd: FormData) => {
    // Every repaint goes through the safe refresh (probe first): a rejection and a result that came back (ok or a returned error) alike.
    let rejected = false
    let signedOut = false // a signed-out rejection skips the re-read: a signed-out page GET redirects to /login and drops the typed form
    try {
      const res = await updateIncidentStatus(incident.id, prev, fd)
      noteServerReached()
      return res
    } catch (e) {
      rejected = true
      signedOut = isSignedOutRejection(e)
      addBreadcrumbLazy('action.rejected', 'ci-detail:status')
      return { error: actionFailureText(e, 'Status change failed — check your connection and try again.') }
    } finally {
      if (rejected) { if (!signedOut) void safeRefresh() }
      else void safeRefresh()
    }
  }

  // Feeds ResendEmailForm's useActionState. resendIncidentEmail has no revalidatePath and writes
  // notification_settings + last_emailed_*, so this page's server-rendered "Last emailed" info is
  // stale until a refresh: repaint ONCE on every settled call that may have written —
  // success (incl. emailError), a returned { error, wrote } (after the settings upsert) and a
  // rejection. A pre-write refusal (auth / admin / section gate: { error } without `wrote`)
  // wrote nothing: no refresh. A rejection comes back as an error STATE — thrown, it would
  // reach the error boundary and replace the page.
  const resendFormAction = async (prev: { error?: string; success?: boolean; emailError?: string }, fd: FormData) => {
    let res: Awaited<ReturnType<typeof resendIncidentEmail>>
    try {
      res = await resendIncidentEmail(incident.id, prev, fd)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'ci-detail:resend-form')
      if (!isSignedOutRejection(e)) void safeRefresh()
      return { error: actionFailureText(e, 'Resend failed — check your connection and try again. The email may already have been sent.') }
    }
    // The server answered. A pre-write refusal repaints nothing, so a refresh owed from an earlier rejection runs now.
    const owed = noteServerReached()
    if (res?.success || res?.wrote) void safeRefresh()
    else if (owed) void safeRefresh()
    return res
  }

  function handleEditSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    // The Save button is already disabled on all four conditions, but pressing
    // Enter inside a text field still fires onSubmit — so these two guards are
    // reachable and must say why nothing happened instead of returning silently.
    // (EagerUploader's onStateChange carries no error message, so the upload
    // toast can say a file failed but not why.)
    if (addPhotoState.hasError || cctvState.hasError) {
      toast.error('A file failed to upload. Remove or retry it before saving.')
      return
    }
    if (addPhotoState.pending || cctvState.pending) {
      toast.error('Wait for the upload to finish.')
      return
    }
    const fd = new FormData(e.currentTarget)
    startTransition(() => { editAction(fd) })
  }

  function runDelete() {
    startDelete(async () => {
      try {
        const res = await softDeleteIncidents([incident.id])
        // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (!res.ok) { if (owed) void safeRefresh(); toast.error(`Delete failed: ${res.error}`); return }
        // Toast, then push. The action revalidates on success (reports-trash), which keeps Back/Forward
        // fresh on Next 16; the push is the only router call (no refresh).
        toast.success('Critical incident moved to Trash')
        router.push('/dashboard/reports/securityassistant/critical-incident')
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'incident:delete')
        // The call rejected, so the delete may have landed: refresh once so the page shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  // Picking any non-null tier widens who can read the case beyond the
  // owner/filer — confirm in the in-app dialog (the tier is captured in state
  // at change time). Picking "Not shared" (null) only narrows visibility again,
  // so it runs directly with no prompt. The <select> is controlled, so Cancel
  // needs no reset: it keeps showing the server's value.
  function handleSetAudience(next: SharedAudience) {
    if (next !== null) {
      setAudienceTarget(next)
      setAudienceConfirmOpen(true)
      return
    }
    runSetAudience(null)
  }

  function runSetAudience(next: SharedAudience) {
    startShareTransition(async () => {
      try {
        const res = await setIncidentSharedAudience(incident.id, next)
        const owed = noteServerReached() // the server answered; a returned error repaints nothing, so run a refresh owed from an earlier rejection
        if ('error' in res) { if (owed) void safeRefresh(); toast.error(res.error); return }
        setSharedAudience(next)
        toast.success(next ? `Shared: ${SHARED_AUDIENCE_LABELS[next]}` : 'Stopped sharing with staff')
        await safeRefresh({ startTransition: startShareTransition })
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'ci-detail:share')
        // The call itself rejected (network drop, deploy). It is a single write that may
        // have landed with only the response lost, so repaint once to show the truth.
        toast.error(actionFailureText(e, 'Sharing change failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setAudienceConfirmOpen(false)
      }
    })
  }

  const daysBetween = (from: string, to?: string | null) => {
    const end = to ? new Date(to).getTime() : nowMs
    return Math.max(0, Math.floor((end - new Date(from).getTime()) / (1000 * 60 * 60 * 24)))
  }
  const fmtDays = (n: number) => n === 0 ? 'Today' : n === 1 ? '1 day' : `${n} days`

  const isResolved = incident.status === 'resolved' || incident.status === 'email_sent'
  const openDays   = isResolved
    ? daysBetween(incident.created_at, incident.resolved_at)
    : daysBetween(incident.created_at)

  const mapSrc = incident.latitude != null
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${incident.longitude! - 0.005},${incident.latitude - 0.005},${incident.longitude! + 0.005},${incident.latitude + 0.005}&layer=mapnik&marker=${incident.latitude},${incident.longitude}`
    : null

  return (
    <div className="p-6 max-w-3xl space-y-6">

      {/* Header card — the risk band is the card's own top strip (same colour +
          wording the emailed copy carries, so the report reads as one document
          in the app and in the client's inbox). Band and title live in ONE
          bordered card rather than as two free-floating blocks pulled together
          with a negative margin, which let the title collide with the band. */}
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
        <div
          className="px-4 py-2"
          style={{ backgroundColor: RISK_BAND_HEX[incident.risk_category as RiskCategory] ?? '#334155' }}
        >
          <p className="text-[13px] font-bold leading-5 tracking-wide text-white">
            {RISK_CATEGORY_LABELS[incident.risk_category as RiskCategory]?.toUpperCase() ?? String(incident.risk_category).toUpperCase()}
          </p>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold leading-7 text-gray-900">Critical Incident Report</h1>
              {incident.incident_ref && (
                <span className="text-xs font-mono font-semibold text-gray-400 bg-gray-100 px-2 py-0.5 rounded">
                  {incident.incident_ref}
                </span>
              )}
            </div>
            <p className="text-sm text-gray-500 mt-1">
              <PhtDateTime value={incident.created_at} preset="long" />
              {' · '}
              {incident.security_assistants?.full_name ?? 'Unknown SA'}
              {showSaCoaching && incident.sa_id && (
                <Link
                  href={`/dashboard/reports/securityassistant/critical-incident/stats/sa/${incident.sa_id}/coaching`}
                  className={`ml-2 inline-flex items-center text-xs font-medium text-blue-600 hover:text-blue-700 ${TAP_MD}`}
                >
                  Coaching →<span className="sr-only"> for {incident.security_assistants?.full_name ?? 'this SA'}</span>
                </Link>
              )}
              {' · '}
              <span title="Case owner">Owner: <span className="font-medium text-gray-700">{ownerLabel(owner, userId)}</span></span>
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ReportStatusBadge value={incident.status as IncidentStatus} />
            {sharedAudience && (
              // Visible to EVERYONE who can see the case (not just admins) — so a
              // supervisor/SA reading a published example understands why they can
              // see it, and which tier it was shared to. Internal staff visibility
              // only — distinct from the client-facing "🌐 Share with client…" link
              // below.
              <span
                className="inline-flex px-2.5 py-1 rounded-lg text-xs font-semibold border bg-emerald-100 text-emerald-800 border-emerald-200"
                title={incident.shared_at && sharedAudience === incident.shared_audience ? `Shared on ${formatPhtDateTime(incident.shared_at, 'long')}` : undefined}
              >
                Shared: {SHARED_AUDIENCE_LABELS[sharedAudience]}
              </span>
            )}
            {isAdmin && !isEditing && (
              <CiPreviewEmailButton
                incidentId={incident.id}
                toRaw={notificationEmails}
                ccRaw={notificationCc}
                bccRaw={notificationBcc}
                groups={recipientPrefs}
                className={`px-3 py-1.5 font-medium rounded-lg transition-colors ${TAP_ALWAYS}`}
              />
            )}
            {isAdmin && !isEditing && incident.status === 'unresolved' && (
              <CiNudgeButton incidentId={incident.id} initialStatus={nudgeStatus} />
            )}
            {!isEditing && (
              <>
                {shareLinkLive && <CiLiveLinkChip />}
                <button
                  type="button"
                  onClick={() => setShareOpen(true)}
                  className={`px-3 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}
                >
                  🌐 Share with client…
                </button>
              </>
            )}
            {canEdit && !isEditing && (
              <button
                onClick={() => setIsEditing(true)}
                className={`px-3 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}
              >
                Edit
              </button>
            )}
            {!isEditing && (
              <AssignOwnerDialog
                ids={[incident.id]}
                assignedTo={owner.assignedTo}
                viewerId={userId}
                isAdmin={isAdmin}
                isSa={isSa}
                submittedBy={incident.submitted_by}
                users={assignableUsers}
                onAssign={async (ids, uid) => {
                  const res = await assignIncident(ids[0], uid)
                  const owed = noteServerReached() // a returned error repaints nothing: run a refresh owed from an earlier rejection
                  if (!('ok' in res) && owed) void safeRefresh()
                  if ('ok' in res) {
                    // The picker's own list is where the name comes from — no extra
                    // round-trip, and a self-assign never needs it (ownerLabel returns
                    // "You" off the id alone).
                    setOwner({
                      assignedTo: res.assignedTo,
                      ownerName: res.assignedTo ? (assignableUsers.find((u) => u.id === res.assignedTo)?.name ?? null) : null,
                    })
                    toast.success(uid ? 'Owner updated' : 'Owner cleared')
                    void safeRefresh()
                  }
                  return res
                }}
              />
            )}
            {isAdmin && !isEditing && (
              <button type="button" onClick={() => setReassignOpen(true)}
                className={`px-3 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}>
                Reassign
              </button>
            )}
            {isAdmin && !isEditing && (
              // Four-state audience choice, not a toggle — "Not shared" and each of
              // the three tiers are mutually exclusive, which a <select> models
              // directly. sharePending disables it during the transition so a second
              // change can't race the first.
              <select
                aria-label="Share with staff"
                value={sharedAudience ?? ''}
                disabled={sharePending}
                onChange={(e) => handleSetAudience(e.target.value === '' ? null : e.target.value as SharedAudience)}
                className={`px-2 text-xs font-medium border rounded-lg transition-colors disabled:opacity-50 bg-white ${
                  sharedAudience
                    ? 'text-emerald-700 border-emerald-300 bg-emerald-50'
                    : 'text-gray-600 border-gray-300'
                } ${TAP_SELECT_ALWAYS}`}>
                <option value="">Not shared</option>
                <option value="admins_sa">Admins and SAs</option>
                <option value="admins_sa_supervisors">Admins, SAs and supervisors</option>
              </select>
            )}
            {isSuperAdmin && !isEditing && (
              <button type="button" onClick={() => setDeleteOpen(true)} disabled={isDeleting}
                className={`px-3 py-1.5 text-xs font-medium text-red-700 border border-red-300 bg-white rounded-md hover:bg-red-50 disabled:opacity-50 ${TAP_ALWAYS}`}>
                {isDeleting ? 'Deleting…' : 'Delete'}
              </button>
            )}
          </div>
        </div>
      </div>

      {isEditing ? (
        /* ── EDIT MODE ── */
        <form ref={formRef} onSubmit={handleEditSubmit} className="space-y-6">
          {narrative.baseInputs}
          <NarrativeConflictNotice form={narrative} />
          <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 text-xs text-blue-700 font-medium">
            Editing incident report
          </div>

          {/* Detachment */}
          <div>
            <label className={labelCls}>Detachment</label>
            <DetachmentPicker
              name="detachment_id"
              searchOpts={{ activeOnly: false }}
              defaultValue={incident.detachment_id ?? ''}
              defaultLabel={incident.detachments?.name ?? ''}
              placeholder="Search detachment…"
              className="mt-0.5"
            />
          </div>

          {/* Incident Date */}
          <div>
            <label className={labelCls}>Incident Date & Time <span className="text-red-500">*</span></label>
            <input type="datetime-local" name="incident_date" required
              defaultValue={isoToPhtLocal(incident.incident_date)}
              className={inputCls} />
          </div>

          {/* Time Spent */}
          <div>
            <label className={labelCls}>Time Spent (minutes)</label>
            <input type="number" name="time_spent_mins" min="0" defaultValue={incident.time_spent_mins ?? ''} className={inputCls} />
          </div>

          {/* Risk Classification */}
          <IncidentClassificationSelect
            defaultCategory={incident.risk_category}
            defaultType={incident.incident_type}
          />

          {/* Facts of the Case + Response */}
          {[
            { name: 'who_text', label: 'WHO' },
            { name: 'what_text', label: 'WHAT' },
            { name: 'when_text', label: 'WHEN' },
            { name: 'where_text', label: 'WHERE' },
            { name: 'why_text', label: 'WHY' },
            { name: 'how_text', label: 'HOW' },
            { name: 'investigation_result', label: 'Result of Investigation' },
            { name: 'actions_taken', label: 'Actions Taken' },
            { name: 'recommendation', label: 'Recommendation' },
          ].map(({ name, label }) => (
            <div key={name}>
              <label className={labelCls}>{label} <span className="text-red-500">*</span></label>
              <Textarea {...narrative.field(name as NarrativeField)} required className={inputCls} />
            </div>
          ))}

          {/* Ratings */}
          <div className="space-y-5">
            <RatingSelector
              name="criticality_rating"
              label={INCIDENT_RATING_SCALES.criticality.label}
              sublabel={INCIDENT_RATING_SCALES.criticality.scale}
              anchors={INCIDENT_RATING_ANCHORS.criticality}
              defaultValue={incident.criticality_rating}
              required
            />
            <RatingSelector
              name="agency_rating"
              label={INCIDENT_RATING_SCALES.agency.label}
              sublabel={INCIDENT_RATING_SCALES.agency.scale}
              anchors={INCIDENT_RATING_ANCHORS.agency}
              defaultValue={incident.agency_rating}
              required
            />
            <RatingSelector
              name="guard_rating"
              label={INCIDENT_RATING_SCALES.guard.label}
              sublabel={INCIDENT_RATING_SCALES.guard.scale}
              anchors={INCIDENT_RATING_ANCHORS.guard}
              defaultValue={incident.guard_rating}
              required
            />
          </div>

          {/* Email Recipients */}
          <div>
            <label className={labelCls}>Email Recipients</label>
            <input type="text" name="email_recipients"
              defaultValue={incident.email_recipients ?? ''}
              placeholder="comma-separated emails"
              className={inputCls} />
          </div>

          {/* CCTV */}
          <div className="space-y-3">
            <label className={labelCls}>CCTV</label>
            <CctvCheckRow name="cctv_requested" label="CCTV Record Requested"
              defaultChecked={incident.cctv_requested} color="blue" onChange={setCctvReqOn} />
            {cctvReqOn && (
              <label className="block text-xs text-gray-600">
                Requested on <span className="text-gray-400">(blank = date unknown)</span>
                <input type="datetime-local" name="cctv_requested_at" defaultValue={isoToPhtLocal(incident.cctv_requested_at)} className={`${inputCls} mt-1`} />
              </label>
            )}
            <CctvCheckRow name="cctv_given_to_police" label="CCTV Record Given to Police"
              defaultChecked={incident.cctv_given_to_police} color="green" onChange={setCctvGivenOn} />
            {cctvGivenOn && (
              <label className="block text-xs text-gray-600">
                Given to police on <span className="text-gray-400">(blank = date unknown)</span>
                <input type="datetime-local" name="cctv_given_at" defaultValue={isoToPhtLocal(incident.cctv_given_at)} className={`${inputCls} mt-1`} />
              </label>
            )}
            <div>
              <EagerUploader
                name="cctv_form_url"
                folder="incidents/cctv" userId={userId}
                accept=".pdf,image/*"
                label="Replace CCTV Request Form"
                onStateChange={setCctvState}
              />
              {incident.cctv_form_url && (
                <>
                  <p className="text-xs text-gray-400 mt-1">Existing file will be replaced if a new one is selected.</p>
                  <label className="mt-2 block text-xs text-gray-600">
                    Form uploaded on <span className="text-gray-400">(blank = date unknown)</span>
                    <input type="datetime-local" name="cctv_form_uploaded_at" defaultValue={isoToPhtLocal(incident.cctv_form_uploaded_at)} className={`${inputCls} mt-1`} />
                  </label>
                </>
              )}
            </div>
          </div>

          {/* Add Photos */}
          <div>
            <p className="text-xs text-gray-500 mb-1">Existing photos are kept — only new uploads are appended.</p>
            <EagerUploader
              name="photo_urls" multiple
              folder="incidents" userId={userId}
              label="Add more photos"
              onStateChange={setAddPhotoState}
            />
          </div>

          {editState.error && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
              {editState.error}
            </p>
          )}

          <div className="flex gap-3 pt-2 border-t border-gray-100">
            <button type="submit"
              disabled={isPending || addPhotoState.pending || cctvState.pending || addPhotoState.hasError || cctvState.hasError}
              className={`px-5 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors ${TAP_ALWAYS}`}>
              {isPending ? 'Saving…' : (addPhotoState.pending || cctvState.pending) ? 'Uploading…' : 'Save Changes'}
            </button>
            <button type="button" onClick={() => { narrative.discardEdits(); setIsEditing(false) }}
              className={`px-5 py-2.5 text-sm text-gray-600 rounded-xl hover:bg-gray-100 transition-colors ${TAP_ALWAYS}`}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        /* ── VIEW MODE ── */
        <>
          {/* Time-spent nudge — payroll wants this field, but it must never block resolving. */}
          {incident.time_spent_mins == null && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span className="font-semibold">Time spent is missing.</span> Payroll reads this field —{' '}
              {canEdit ? <button type="button" onClick={() => setIsEditing(true)} className={`underline ${TAP_ALWAYS}`}>add the minutes</button> : 'ask the filing SA to add the minutes'}.
              Resolving is not blocked.
            </div>
          )}

          {/* Status / Resolve — surfaced up top so SAs can act without scrolling the full report (esp. on mobile) */}
          {(isAdmin || canResolve) && (
            <StatusActions
              currentStatus={incident.status as IncidentStatus}
              isAdmin={isAdmin}
              incidentId={incident.id}
              canResolve={canResolve}
              notificationEmails={notificationEmails}
              notificationCc={notificationCc}
              notificationBcc={notificationBcc}
              alwaysToRecipients={alwaysToRecipients}
              autoRecipientData={autoRecipientData}
              recipientPrefs={recipientPrefs}
              recipientFixLinks={recipientFixLinks}
              reviewerNotes={incident.reviewer_notes}
              action={statusAction}
              aiPendingCount={aiNudgeCount}
              onReviewAi={focusAiPanel}
            />
          )}

          {/* Resend Email — admin only, when already email_sent */}
          {isAdmin && incident.status === 'email_sent' && (
            <ResendEmailForm
              incidentId={incident.id}
              notificationEmails={notificationEmails}
              notificationCc={notificationCc}
              notificationBcc={notificationBcc}
              alwaysToRecipients={alwaysToRecipients}
              autoRecipientData={autoRecipientData}
              recipientPrefs={recipientPrefs}
              recipientFixLinks={recipientFixLinks}
              action={resendFormAction}
            />
          )}

          {/* Client recipients preview — admin-only, read-only.
              Shows which client/site emails will be added to the To line
              on the next send so a reviewer can verify before triggering. */}
          {isAdmin && (
            <div className="text-xs text-green-800 bg-green-100/60 border border-green-200 rounded-md px-2.5 py-1.5">
              <span className="font-semibold">Client recipients (site/inherited):</span>{' '}
              {clientRecipients.length > 0
                ? clientRecipients.join(', ')
                : <span className="text-green-700">None configured for this site.</span>
              }
            </div>
          )}

          {/* Basic Info Card */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <p className={labelCls}>Risk Classification</p>
                <RiskBadge category={incident.risk_category as RiskCategory} />
              </div>
              <div>
                <p className={labelCls}>Incident Type</p>
                <p className="text-sm text-gray-900 font-medium">{incident.incident_type ?? '—'}</p>
              </div>
              <div>
                <p className={labelCls}>Incident Date</p>
                <p className="text-sm text-gray-900"><PhtDateTime value={incident.incident_date} preset="long" /></p>
              </div>
              <div>
                <p className={labelCls}>Time Spent</p>
                <p className="text-sm text-gray-900">{incident.time_spent_mins != null ? `${incident.time_spent_mins} min` : '—'}</p>
              </div>
              <div>
                <p className={labelCls}>Owner</p>
                <p className="text-sm text-gray-900">{ownerLabel(owner, userId)}</p>
              </div>
              <div>
                <p className={labelCls}>Detachment</p>
                <p className="text-sm text-gray-900">{incident.detachments?.name ?? '—'}</p>
              </div>
              <div>
                <p className={labelCls}>Date Reported</p>
                <p className="text-sm text-gray-900"><PhtDateTime value={incident.created_at} preset="long" /></p>
              </div>
              <div>
                <p className={labelCls}>{isResolved ? 'Days Before Closed' : 'Open Days'}</p>
                <p className={`text-sm font-semibold ${isResolved ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {fmtDays(openDays)}
                </p>
              </div>
              {isResolved && incident.resolved_at && (
                <div className="col-span-2">
                  <p className={labelCls}>Date Resolved</p>
                  <p className="text-sm text-gray-900"><PhtDateTime value={incident.resolved_at} preset="long" /></p>
                </div>
              )}
            </div>

            {/* Ratings — full width rows */}
            <div className="border-t border-gray-100 pt-4 space-y-4">
              <div>
                <p className={labelCls}>{INCIDENT_RATING_SCALES.criticality.label}</p>
                <RatingDisplay value={incident.criticality_rating} />
              </div>
              <div>
                <p className={labelCls}>{INCIDENT_RATING_SCALES.agency.label}</p>
                <RatingDisplay value={incident.agency_rating} />
              </div>
              <div>
                <p className={labelCls}>{INCIDENT_RATING_SCALES.guard.label}</p>
                <RatingDisplay value={incident.guard_rating} />
              </div>
              {incident.email_recipients && (
                <div>
                  <p className={labelCls}>Email Recipients</p>
                  <p className="text-sm text-gray-900">{incident.email_recipients}</p>
                </div>
              )}
            </div>
          </div>

          {/* AI grammar review — view mode only (spec §16.2). The wrapper collapses
              (empty:hidden) when the panel renders nothing (switch Off / not eligible).
              eligibilityKey = status so resolve / email / reopen re-ask the server. */}
          {aiReviewHint && (
            <div id="ai-grammar-panel" role="region" aria-label="AI grammar review" tabIndex={-1} className="scroll-mt-20 empty:hidden focus:outline-none">
              <AiGrammarPanel kind="ci" reportId={incident.id} eligibilityKey={incident.status} />
            </div>
          )}

          {/* Narrative Card */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide border-b border-gray-100 pb-2">Incident Narrative</p>
            <Field label="WHO" value={narrativeValue('who_text')} historyField="who_text" />
            <Field label="WHAT" value={narrativeValue('what_text')} historyField="what_text" />
            <Field label="WHEN" value={narrativeValue('when_text')} historyField="when_text" />
            <Field label="WHERE" value={narrativeValue('where_text')} historyField="where_text" />
            <Field label="WHY" value={narrativeValue('why_text')} historyField="why_text" />
            <Field label="HOW" value={narrativeValue('how_text')} historyField="how_text" />
            <Field label="Result of Investigation" value={narrativeValue('investigation_result')} historyField="investigation_result" />
            <Field label="Actions Taken" value={narrativeValue('actions_taken')} historyField="actions_taken" />
            <Field label="Recommendation" value={narrativeValue('recommendation')} historyField="recommendation" />
          </div>

          {/* Photos */}
          {photoUrls.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
                Photos & Attachments ({photoUrls.length})
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {photoUrls.map((url, i) => (
                  // tap-ok: the aspect-square grid cell is already far over 44px in both axes;
                  // the absolute inset-0 hover overlay inside it is non-interactive decoration.
                  <a key={i} href={url} target="_blank" rel="noopener noreferrer"
                    className="group relative block aspect-square rounded-xl overflow-hidden border border-gray-200">
                    <PhotoImage src={url} alt={`Photo ${i + 1}`} width={112} height={112}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200" loading="lazy" />
                    <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center">
                      <svg className="w-6 h-6 text-white opacity-0 group-hover:opacity-100 transition-opacity drop-shadow" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                      </svg>
                    </div>
                    <div className="absolute bottom-1.5 right-1.5 bg-black/50 text-white text-xs px-1.5 py-0.5 rounded">
                      {i + 1}/{photoUrls.length}
                    </div>
                  </a>
                ))}
              </div>
            </div>
          )}

          {/* Videos */}
          {videoUrls.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
                Videos ({videoUrls.length})
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {videoUrls.map((url, i) => (
                  <video key={i} src={url} controls preload="metadata"
                    className="w-full rounded-xl border border-gray-200 bg-black" />
                ))}
              </div>
            </div>
          )}

          {/* Map */}
          {mapSrc && (
            <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="px-5 pt-4 pb-2">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">GPS Location</p>
                <p className="text-xs text-gray-400 mt-0.5">
                  {incident.latitude!.toFixed(5)}, {incident.longitude!.toFixed(5)}
                </p>
              </div>
              <iframe
                src={mapSrc}
                width="100%"
                height="280"
                className="block border-t border-gray-100"
                loading="lazy"
                title="Incident location"
              />
            </div>
          )}

          {/* CCTV */}
          {incident.cctv_requested && (
            <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide border-b border-gray-100 pb-2">CCTV</p>
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-blue-500 flex-shrink-0" />
                <p className="text-sm text-gray-700 font-medium">
                  CCTV record requested
                  <span className="ml-2 text-xs text-gray-500">{incident.cctv_requested_at ? formatPhtDateTime(incident.cctv_requested_at, 'long') : 'date unknown'}</span>
                </p>
              </div>
              {incident.cctv_form_url && (
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-blue-400 flex-shrink-0" />
                  <p className="text-sm text-gray-700">
                    Request form on file
                    <span className="ml-2 text-xs text-gray-500">{incident.cctv_form_uploaded_at ? formatPhtDateTime(incident.cctv_form_uploaded_at, 'long') : 'date unknown'}</span>
                  </p>
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${incident.cctv_given_to_police ? 'bg-green-500' : 'bg-red-400'}`} />
                <p className="text-sm text-gray-700">
                  Given to police: <strong>{incident.cctv_given_to_police ? 'Yes' : 'No'}</strong>
                  {incident.cctv_given_to_police && <span className="ml-2 text-xs text-gray-500">{incident.cctv_given_at ? formatPhtDateTime(incident.cctv_given_at, 'long') : 'date unknown'}</span>}
                </p>
              </div>
              {cctvFormUrl && (
                <a
                  href={cctvFormUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1.5 text-sm text-blue-600 hover:text-blue-800 font-medium ${TAP_ALWAYS}`}
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                  View CCTV Request Form
                </a>
              )}
            </div>
          )}

          <UirsBeforeCard result={uirsBefore} siteName={incident.detachments?.name ?? null} />

          {/* Resolution Notes */}
          {incident.resolution_notes && (
            <div className="bg-yellow-50 rounded-xl border border-yellow-200 p-4">
              <p className="text-xs font-medium text-yellow-700 uppercase tracking-wide mb-1">Resolution Notes</p>
              <p className="text-sm text-gray-900 whitespace-pre-wrap">{incident.resolution_notes}</p>
            </div>
          )}

          {/* Reviewer Notes */}
          {incident.reviewer_notes && (
            <div className="bg-gray-50 rounded-xl border border-gray-200 p-4">
              <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Reviewer Notes</p>
              <p className="text-sm text-gray-900 whitespace-pre-wrap">{incident.reviewer_notes}</p>
            </div>
          )}

          {/* Last Emailed — recipient snapshot / audit trail (admin only) */}
          {isAdmin && incident.last_emailed_at && (
            <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Last Emailed</p>
                <p className="text-xs text-gray-500">
                  <PhtDateTime value={incident.last_emailed_at} preset="long" />{lastEmailedByName ? ` · by ${lastEmailedByName}` : ''}
                </p>
              </div>
              {lastEmailError ? (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
                  <svg className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-red-800">Email delivery failed</p>
                    <p className="text-xs text-red-700 break-words">{lastEmailError}</p>
                    <p className="text-[11px] text-red-600 mt-0.5">The recipients below were <strong>not</strong> notified. Use “Resend Email” above to try again.</p>
                  </div>
                </div>
              ) : null}
              {incident.last_email_recipients?.to?.length ? (
                <div>
                  <p className={labelCls}>To</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {incident.last_email_recipients.to.map((addr) => (
                      <span key={addr} className="inline-flex items-center gap-1.5 text-sm text-gray-900 break-all">
                        {addr}
                        <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {incident.last_email_recipients?.cc?.length ? (
                <div>
                  <p className={labelCls}>CC</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {incident.last_email_recipients.cc.map((addr) => (
                      <span key={addr} className="inline-flex items-center gap-1.5 text-sm text-gray-900 break-all">
                        {addr}
                        <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {incident.last_email_recipients?.bcc?.length ? (
                <div>
                  <p className={labelCls}>BCC</p>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {incident.last_email_recipients.bcc.map((addr) => (
                      <span key={addr} className="inline-flex items-center gap-1.5 text-sm text-gray-900 break-all">
                        {addr}
                        <DeliveryBadge info={delivery?.[addr.toLowerCase()]} />
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {delivery && Object.values(delivery).some((d) => ['bounced', 'complained', 'failed'].includes(d.status)) ? (
                <p className="text-[11px] text-red-700">
                  One or more addresses did not receive this email — hover a red badge for the reason, and fix the address before the next send.
                </p>
              ) : null}
              {incident.last_email_recipients?.shareLink ? (
                <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2">
                  <span aria-hidden className="text-sm leading-5">🌐</span>
                  <p className="text-xs text-emerald-800">
                    A public client link was included in this email — it expires on{' '}
                    <strong><PhtDateTime value={incident.last_email_recipients.shareLink.expires_at} preset="long" /></strong>.
                    {' '}Revoke it from “Share link” above, or from{' '}
                    {/* tap-ok: bare inline link mid-sentence in prose — growing it breaks the line box */}
                    <Link href="/dashboard/admin/reports/share-links?tab=ci" className="underline hover:text-emerald-900">
                      Share Links
                    </Link>
                    , to cut off access immediately.
                  </p>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1">
                <Link
                  href={`/dashboard/admin/audit-log?resource=sa_critical_incident:${incident.id}&q=critical_incident.email_sent`}
                  className={`inline-flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 font-medium ${TAP_ALWAYS}`}
                >
                  View email history →
                </Link>
                <button
                  type="button"
                  disabled={resendingLast}
                  onClick={async () => {
                    setResendingLast(true)
                    // resendIncidentEmailToLastRecipients no longer revalidatePath()s: refresh
                    // exactly once in `finally` — a lost response can follow a send that went out.
                    let rejected = false
                    let signedOut = false
                    try {
                      const res = await resendIncidentEmailToLastRecipients(incident.id)
                      noteServerReached()
                      if (res.error) toast.error(res.error)
                      else if (res.emailError) toast.error(`Resend could not be delivered: ${res.emailError}`)
                      else toast.success(`Resent to ${res.to?.length ?? 0} recipient(s)`)
                    } catch (e) {
                      rejected = true
                      signedOut = isSignedOutRejection(e)
                      addBreadcrumbLazy('action.rejected', 'ci-detail:resend-email')
                      toast.error(actionFailureText(e, 'Resend failed — check your connection and try again. The email may already have been sent.'))
                    } finally {
                      setResendingLast(false)
                      if (rejected) { if (!signedOut) void safeRefresh() }
                      else void safeRefresh()
                    }
                  }}
                  className={`inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
                >
                  {resendingLast ? 'Resending…' : 'Resend to these same recipients →'}
                </button>
              </div>
            </div>
          )}

        </>
      )}

      <ReassignDialog
        open={reassignOpen}
        count={1}
        withSa
        onConfirm={async (r) => {
          // reassignIncidents no longer revalidatePath()s. It writes in chunks of 50, so it can
          // return { updated > 0, error } (a later chunk failed): repaint whenever anything was
          // written, success toasts only when nothing failed. A rejection may follow committed
          // chunks, so it repaints too.
          try {
            const res = await reassignIncidents([incident.id], r)
            const owed = noteServerReached()
            if (res.error) toast.error(res.error)
            else {
              toast.success('Reassigned')
              if (res.ownershipSkipped) {
                toast.warning('The new SA has no login yet — case ownership was not transferred (detachment/SA still updated).')
              }
            }
            if (res.updated > 0) void safeRefresh()
            else if (owed) void safeRefresh()
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'ci-detail:reassign')
            toast.error(actionFailureText(e, 'Reassign failed — check your connection and try again. Some changes may already be applied.'))
            if (!isSignedOutRejection(e)) void safeRefresh()
          } finally {
            setReassignOpen(false)
          }
        }}
        onClose={() => setReassignOpen(false)}
      />

      <CiShareLinkDialog
        ciId={incident.id}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete this critical incident${incident.incident_ref ? ` (${incident.incident_ref})` : ''}?`}
        description="It moves to Trash — a super-admin can restore it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />

      <ConfirmActionDialog
        open={audienceConfirmOpen}
        onOpenChange={setAudienceConfirmOpen}
        title={audienceTarget ? `Share this case with ${SHARED_AUDIENCE_LABELS[audienceTarget].toLowerCase()}?` : ''}
        description={audienceTarget ? sharedAudienceDescription(audienceTarget) : ''}
        confirmLabel="Share"
        pendingLabel="Sharing…"
        pending={sharePending}
        onConfirm={() => { if (audienceTarget) runSetAudience(audienceTarget) }}
      />
    </div>
  )
}
