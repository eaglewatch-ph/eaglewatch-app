'use client'

import { photoHref } from '@/lib/storage/media-href'
import PhotoImage from '@/components/PhotoImage'
import { useState, useTransition, useActionState, useRef, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import Link from 'next/link'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import PhotoInput from '@/components/reports/PhotoInput'
import PhotoLightbox from '@/components/PhotoLightbox'
import { Textarea } from '@/components/ui/textarea'
import ReviewActions from '@/components/reports/ReviewActions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  reviewSAInspectionDet,
  updateSAInspectionDet,
} from '../actions'
import { softDeleteInspectionsDet } from '@/app/dashboard/admin/reports-trash/actions'
import type { SaInspectionDet } from '@/types/reports'
import { InspectionShareLinkDialog } from '@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog'
import { InspectionLiveLinkChip } from '@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip'
import type { InspectionKind } from '@/lib/inspections/share-kinds'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import VisitSpanFields from '@/components/reports/inspection/VisitSpanFields'
import VisitSpanSummary from '@/components/reports/inspection/VisitSpanSummary'
import { MSG_EDIT_TOO_OLD, MSG_EDIT_PERIOD_LOCKED, MSG_PERIOD_CHECK_FAILED } from '@/lib/sa-inspections/visit-fields'
import type { DetEditBlock } from '@/lib/sa-inspections/det-edit-block'

const EDIT_BLOCK_COPY: Record<NonNullable<DetEditBlock>, string> = {
  too_old: MSG_EDIT_TOO_OLD,
  period_locked: MSG_EDIT_PERIOD_LOCKED,
  unknown: MSG_PERIOD_CHECK_FAILED,
}

type DetRow = SaInspectionDet & {
  detachments: { name: string } | null
  security_assistants: { full_name: string } | null
}

interface Props {
  record: DetRow
  /** Admin tier AND write access to the section — gates the review form only. */
  canReview: boolean
  canEdit: boolean
  detachments: { id: string; name: string }[]
  kind: InspectionKind
  shareLinkLive?: boolean
  /** Admin-tier viewer: may change a dated visit's span or add dates to an undated row. */
  isAdmin?: boolean
  /** Server-provided PHT today (invariant #5: no clock reads in client render). */
  todayPht: string
  /** Why the viewer cannot edit right now (older than 7 days, period submitted/approved, lookup failed); null = allowed. The action stays the authority. */
  editBlock?: DetEditBlock
}

const inputCls = `w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

const CHECKS: { key: keyof SaInspectionDet & string; label: string }[] = [
  { key: 'cellphone_policy_ok',   label: 'Cellphone Policy' },
  { key: 'firearms_policy_ok',    label: 'Firearms Policy' },
  { key: 'uniform_haircut_ok',    label: 'Uniform / Haircut' },
  { key: 'biometrics_ok',         label: 'Biometrics' },
  { key: 'logbook_recording_ok',  label: 'Logbook Recording' },
  { key: 'ddo_license_ok',        label: 'DDO / License' },
  { key: 'guard_post_jd_ok',      label: 'Guard Post JD' },
  { key: 'key_handling_ok',       label: 'Key Handling' },
  { key: 'frisking_policy_ok',    label: 'Frisking Policy' },
  { key: 'guard_mounting_ok',     label: 'Guard Mounting' },
  { key: 'forecast_schedule_ok',  label: 'Forecast Schedule' },
  { key: 'accessibility_form_ok', label: 'Accessibility Form' },
  { key: 'manpower_tracker_ok',   label: 'Manpower Tracker' },
  { key: 'guard_list_ok',         label: 'Guard List' },
  { key: 'post_rotation_ok',      label: 'Post Rotation' },
  { key: 'shift_rotation_ok',     label: 'Shift Rotation' },
  { key: 'mdbdo_ratio_ok',        label: 'MDBDO Ratio' },
  { key: 'vehicle_stat_report_ok',label: 'Vehicle Statistic Report' },
  { key: 'viber_text_formats_ok', label: 'Viber Text Formats' },
  { key: 'client_reports_ok',     label: 'Client Reports' },
  { key: 'egts_chips_ok',         label: 'EGTS Chips' },
  { key: 'motorcycle_standard_ok',label: 'Motorcycle / Vehicle Standard' },
  { key: 'agency_equipment_ok',   label: 'Agency Equipment' },
  { key: 'client_equipment_ok',   label: 'Client Equipment' },
  { key: 'guard_appraisal_done',  label: 'Guard Appraisal Done' },
]

function fmtTime(v: string | null): string {
  return v ? v.slice(0, 5) : '—'
}
function fmtMins(v: number | null): string {
  return v != null ? `${v} min` : '—'
}

function BoolRow({ label, value }: { label: string; value: boolean }) {
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-gray-100">
      <span className="text-sm text-gray-700">{label}</span>
      <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${value ? 'bg-green-100 text-green-800' : 'bg-red-50 text-red-600'}`}>
        {value ? 'Yes' : 'No'}
      </span>
    </div>
  )
}

function VisitDetail({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-base font-semibold text-gray-900 mt-0.5">{value}</p>
    </div>
  )
}

function EditPhotoInput({ currentPhotoUrl }: { currentPhotoUrl: string | null }) {
  const [preview, setPreview] = useState<string | null>(currentPhotoUrl)
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div>
      <PhotoInput
        ref={inputRef}
        name="photo"
        className="sr-only"
        onFilesSelected={(files) => {
          if (files[0]) setPreview(URL.createObjectURL(files[0]))
        }}
      />
      {/* tap-ok: full-width photo trigger — content (preview image / h-40 placeholder box) is already far over 44px tall */}
      <button type="button" onClick={() => inputRef.current?.click()} className="w-full text-left">
        {preview ? (
          <div className="relative">
            <img src={preview} alt="Inspection photo" className="w-full max-h-64 object-cover rounded-xl border border-gray-200" />
            <div className="absolute bottom-2 right-2 bg-black/50 text-white text-xs px-2 py-1 rounded-lg">Tap to replace</div>
          </div>
        ) : (
          <div className="w-full h-40 border-2 border-dashed border-gray-300 rounded-xl bg-gray-50 flex flex-col items-center justify-center gap-2 hover:bg-gray-100 transition-colors">
            <svg className="w-8 h-8 text-gray-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="text-xs text-gray-400">Tap to add photo</span>
          </div>
        )}
      </button>
    </div>
  )
}

function EditCheckRow({ name, label, defaultChecked }: { name: string; label: string; defaultChecked: boolean }) {
  const [checked, setChecked] = useState(defaultChecked)
  return (
    <label className="flex items-center justify-between gap-3 py-3 border-b border-gray-100 cursor-pointer">
      <span className="text-sm text-gray-700">{label}</span>
      <input type="checkbox" name={name} checked={checked}
        onChange={(e) => setChecked(e.target.checked)} className="sr-only" />
      <span className={`flex-shrink-0 w-5 h-5 rounded border-2 flex items-center justify-center transition-colors ${
        checked ? 'bg-green-500 border-green-500' : 'border-gray-300 bg-white'
      }`}>
        {checked && (
          <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
    </label>
  )
}

export default function InspectionDetDetail({ record: r, canReview, canEdit, detachments, kind, shareLinkLive = false, isAdmin = false, todayPht, editBlock = null }: Props) {
  const canEditNow = canEdit && !editBlock
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [isEditing, setIsEditing] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()

  const boundUpdate = updateSAInspectionDet.bind(null, r.id)
  const [updateState, updateAction, updatePending] = useActionState(boundUpdate, {})

  // On save success, exit edit mode. Must be an effect, not a render-phase
  // `if (state.success) { setIsEditing(false); router.refresh() }`: refreshing
  // during render starts a second RSC fetch inside the action's own transition,
  // so `isPending` never settles — the button sticks on "Saving…" and the form
  // stays open long after the action returned. The action already calls
  // revalidatePath, so its response carries the fresh data.
  useEffect(() => {
    if (updateState.success) setIsEditing(false)
  }, [updateState])

  function runDelete() {
    startDelete(async () => {
      try {
        const res = await softDeleteInspectionsDet([r.id])
        // The server answered: a returned refusal revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if (!res.ok) { if (owed) void safeRefresh(); toast.error(`Delete failed: ${res.error}`); return }
        if (res.count === 0) { if (owed) void safeRefresh(); toast.error('You do not have permission to delete this inspection.'); return }
        // Toast, then push. The action revalidates on success (reports-trash), which keeps Back/Forward
        // fresh on Next 16; the push is the only router call (no refresh).
        toast.success('Inspection moved to Trash')
        router.push('/dashboard/reports/securityassistant/inspection/det')
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'inspection-det:delete')
        // The call rejected, so the delete may have landed: refresh once so the page shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  // ─── EDIT MODE ────────────────────────────────────────────────────────
  if (isEditing) {
    return (
      <div className="p-6 max-w-3xl">
        <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 mb-6">
          <span className="text-sm font-medium text-blue-800">Editing inspection</span>
          <span className="text-xs text-blue-600 ml-auto">{r.detachments?.name ?? '—'}</span>
        </div>

        <form action={updateAction} className="space-y-6">
          <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-3">
            <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Detachment & Time</h3>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Detachment</label>
              <select name="detachment_id" defaultValue={r.detachment_id ?? ''} className={`${inputCls} ${TAP_SELECT_ALWAYS}`}>
                <option value="">— Select detachment —</option>
                {detachments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            {/* Visit Date / End Date / Time In / Time Out: payroll credits this typed span. The Time Spent box is gone (derived from the span). */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <VisitSpanFields
                mode="edit" todayPht={todayPht} isAdmin={isAdmin} startName="time_in" endName="time_out"
                initial={{ visit_date: r.visit_date, end_date: r.end_date, start_time: r.time_in, end_time: r.time_out }}
                inputCls={inputCls} labelCls="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1"
              />
              <div>
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Travel Time (mins)</label>
                <input type="number" name="travel_time_mins" defaultValue={r.travel_time_mins ?? ''} min="0" className={inputCls} />
              </div>
            </div>
          </div>

          <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-1">
            <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-3">Checks</h3>
            {CHECKS.map(({ key, label }) => (
              <EditCheckRow key={key} name={key} label={label} defaultChecked={r[key] as boolean} />
            ))}
          </div>

          <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-3">
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Security Hazards (5W&apos;s)</label>
              <Textarea name="security_hazards_notes" defaultValue={r.security_hazards_notes ?? ''} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Total Violations Observed</label>
              <input type="number" name="total_violations" min="0" defaultValue={r.total_violations} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Remarks</label>
              <Textarea name="remarks" defaultValue={r.remarks ?? ''} className={inputCls} />
            </div>
          </div>

          <div className="bg-white rounded-xl border border-blue-200 p-5">
            <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">Photo</h3>
            <EditPhotoInput currentPhotoUrl={photoHref(r.photo_url)} />
          </div>

          {updateState.error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">{updateState.error}</p>}

          <div className="flex gap-3 pt-2 border-t border-gray-100">
            <button type="submit" disabled={updatePending}
              className={`px-5 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors ${TAP_ALWAYS}`}>
              {updatePending ? 'Saving…' : 'Save Changes'}
            </button>
            <button type="button" onClick={() => setIsEditing(false)}
              className={`px-5 py-2.5 text-sm text-gray-600 hover:text-gray-900 rounded-xl hover:bg-gray-100 transition-colors ${TAP_ALWAYS}`}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    )
  }

  // ─── VIEW MODE ────────────────────────────────────────────────────────
  return (
    <div className="p-6 max-w-3xl space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 break-words">
          <h1 className="text-xl font-bold text-gray-900">SA Inspection — Detachment</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            <PhtDateTime value={new Date(r.submitted_at)} preset="medium" />
            {' · '}
            {r.security_assistants?.full_name ?? 'Unknown SA'}
            {' · '}
            {r.detachments?.name ?? 'Unknown Detachment'}
          </p>
        </div>
        <div className="flex min-w-0 max-w-full flex-col items-start sm:items-end gap-2">
          <ReportStatusBadge value={r.review_status} />
          <div className="flex items-center gap-2 mt-1 flex-wrap sm:justify-end">
            {shareLinkLive && <InspectionLiveLinkChip />}
            {canEdit && (
              <button
                type="button"
                onClick={() => setShareOpen(true)}
                className={`text-xs font-medium text-gray-600 border border-gray-300 bg-white px-3 py-1.5 rounded-lg hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}
              >
                🌐 Share with client…
              </button>
            )}
            {canEditNow && (
              <button onClick={() => setIsEditing(true)}
                className={`text-xs font-medium text-blue-700 border border-blue-300 bg-white px-3 py-1 rounded-md hover:bg-blue-50 ${TAP_ALWAYS}`}>
                Edit
              </button>
            )}
            {canEdit && (
              <button onClick={() => setDeleteOpen(true)} disabled={isDeleting}
                className={`text-xs font-medium text-red-700 border border-red-300 bg-white px-3 py-1 rounded-md hover:bg-red-50 disabled:opacity-50 ${TAP_ALWAYS}`}>
                {isDeleting ? 'Deleting…' : 'Delete'}
              </button>
            )}
          </div>
        </div>
      </div>

      {canEdit && editBlock && (
        <p role="status" data-testid="edit-blocked" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {EDIT_BLOCK_COPY[editBlock]}
        </p>
      )}

      {/* Review action — surfaced up top so the reviewer can act without scrolling the full report (esp. on mobile) */}
      {canReview && (
        <ReviewActions
          currentStatus={r.review_status}
          action={reviewSAInspectionDet.bind(null, r.id)}
        />
      )}

      <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-1">
        {CHECKS.map(({ key, label }) => (
          <BoolRow key={key} label={label} value={r[key] as boolean} />
        ))}
      </div>

      {r.security_hazards_notes && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-1">Security Hazards</p>
          <p className="text-sm text-gray-900 whitespace-pre-line">{r.security_hazards_notes}</p>
        </div>
      )}

      {r.remarks && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-1">Remarks</p>
          <p className="text-sm text-gray-900 whitespace-pre-line">{r.remarks}</p>
        </div>
      )}

      {r.reviewer_notes && (
        <div className="bg-white rounded-xl border border-amber-200 bg-amber-50 p-5">
          <p className="text-xs font-medium text-amber-700 mb-1">Reviewer notes</p>
          <p className="text-sm text-amber-900 whitespace-pre-line">{r.reviewer_notes}</p>
        </div>
      )}

      {(r.visit_date || r.time_in || r.time_out || r.travel_time_mins != null || r.time_spent_mins != null) && (
        <div>
          <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Visit details</p>
          {r.visit_date && r.end_date ? (
            <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
              <p className="text-xs text-gray-500">Visit</p>
              <p className="text-base font-semibold text-gray-900 mt-0.5" data-testid="visit-span">
                <VisitSpanSummary row={{ visit_date: r.visit_date, end_date: r.end_date, start_time: r.time_in, end_time: r.time_out }} />
              </p>
            </div>
          ) : (
            <p className="text-xs text-gray-500 mb-2" data-testid="visit-undated">Date not recorded</p>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            {!(r.visit_date && r.end_date) && <VisitDetail label="Time In" value={fmtTime(r.time_in)} />}
            {!(r.visit_date && r.end_date) && <VisitDetail label="Time Out" value={fmtTime(r.time_out)} />}
            <VisitDetail label="Travel Time" value={fmtMins(r.travel_time_mins)} />
            <VisitDetail label="Time Spent" value={fmtMins(r.time_spent_mins)} />
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="bg-white rounded-xl border border-gray-200 p-4">
          <p className="text-xs text-gray-500">Total Violations</p>
          <p className="text-2xl font-bold text-gray-900">{r.total_violations}</p>
        </div>
      </div>

      {photoHref(r.photo_url) && (
        <div>
          <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Photo</p>
          <PhotoLightbox src={photoHref(r.photo_url) ?? ''} alt="Inspection photo">
            <div className="relative w-full h-80 rounded-2xl overflow-hidden border border-gray-200 shadow-sm">
              <PhotoImage src={photoHref(r.photo_url) ?? ''} alt="Inspection photo" fill className="object-cover" sizes="(max-width: 640px) 100vw, 672px" loading="lazy" />
            </div>
          </PhotoLightbox>
        </div>
      )}

      <div className="pt-4">
        <Link href="/dashboard/reports/securityassistant/inspection/det" className={`text-xs text-gray-500 hover:text-gray-700 inline-flex items-center ${TAP_ALWAYS}`}>
          ← Back to list
        </Link>
      </div>

      <InspectionShareLinkDialog
        kind={kind}
        inspectionId={r.id}
        open={shareOpen}
        onOpenChange={setShareOpen}
      />

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this inspection?"
        description="It moves to Trash — a super-admin can restore it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
    </div>
  )
}
