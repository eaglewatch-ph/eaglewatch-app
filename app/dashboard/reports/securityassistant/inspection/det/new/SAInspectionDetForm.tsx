'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import LocationCapture from '@/components/reports/LocationCapture'
import SectionHeading from '@/components/reports/SectionHeading'
import DetachmentPicker from '@/components/reports/DetachmentPicker'
import EagerUploader from '@/components/reports/EagerUploader'
import { Textarea } from '@/components/ui/textarea'
import { submitSAInspectionDet } from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { snapshotKeyOf, stableSubmissionId, type SubmissionMemo } from '@/lib/offline/stable-submission-id'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import VisitSpanFields from '@/components/reports/inspection/VisitSpanFields'
import type { VisitLockData } from '@/lib/sa-payroll/visit-lock'
import { readVisitFormValues, validateVisitFormValues } from '@/lib/sa-inspections/visit-form'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

/**
 * One inspection checkbox as a 44px row — the label is the target and the real
 * checkbox is `sr-only`, matching `CheckRow` in
 * `mcdonalds/inspection/new/SAInspectionSPForm.tsx`.
 *
 * Module level on purpose. Declared inside the form body it would be a new
 * component type on every render, so React would remount every row and drop
 * the ticks — which is what used to happen the moment a photo upload changed
 * `photoState` mid-form.
 */
function CheckItem({ name, label }: { name: string; label: string }) {
  const [checked, setChecked] = useState(false)
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'
    }`}>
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
      <span className="text-sm font-medium">{label}</span>
    </label>
  )
}

export default function SAInspectionDetForm({
  detachments,
  userId,
  todayPht,
  isAdmin,
  visitLock,
}: {
  detachments: { id: string; name: string }[]
  userId: string
  /** Server-provided PHT today: the Visit Date defaults to it (invariant #5, no clock reads in client code). */
  todayPht: string
  isAdmin: boolean
  /** The SA's locked payroll periods near today (or unknown); null/absent = no banner (admin tier, no SA record). */
  visitLock?: VisitLockData | null
}) {
  const router = useRouter()
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  // Set once the server accepted the filing and we are navigating away. Unlike `busy` it is never reset: router.push is a soft
  // navigation, so this form stays mounted (and re-submittable) until the next page has loaded; every extra tap used to mint a NEW
  // client_submission_id the server could not dedupe (#2327). Same fix as OtherActivityForm.
  const [submitted, setSubmitted] = useState(false)
  const submittedRef = useRef(false)
  const submissionRef = useRef<SubmissionMemo | null>(null)
  const startSubmitTelemetry = useSubmitTelemetry('sa-inspection-det-mcdo')
  const formRef = useRef<HTMLFormElement>(null)
  const { restoredAt, discard, flush: flushDraft } = useNativeDraft(formRef, {
    storageKey: draftKey('sa-inspection-det-mcdo', userId),
    // Off once saved on this phone: a waiting autosave would change the draft after it was copied onto the queued report (#776).
    enabled: !queued,
  })

  function buildQueueItem(fd: FormData): BuiltItem {
    const doneUrls = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pending = items.filter((i) => i.status !== 'done' && i.file)
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_url') continue
      if (typeof v === 'string') entries.push([k, v])
    }
    return {
      formId: 'sa-inspection-det-mcdo',
      userId,
      kind: 'formdata',
      payload: entries,
      doneUrls: doneUrls.length ? [{ field: 'photo_url', multiple: false, urls: doneUrls }] : [],
      pendingPhotos: pending.map((i) => ({
        field: 'photo_url', multiple: false, bucket: 'photos' as const,
        folder: 'sa-inspections-det', name: (i.file as File).name, blob: i.file as File,
      })),
      label: 'Detachment inspection',
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || submittedRef.current) return
    setError(null)
    // Dates + times: all four required, a valid span (<= 12 h), within the 7-day window, and a ticked confirmation above 6 h.
    const visitErr = validateVisitFormValues(
      readVisitFormValues(e.currentTarget.elements, { start: 'time_in', end: 'time_out' }),
      { todayPht, enforceWindow: !isAdmin },
    )
    if (visitErr) { setError(visitErr); return }
    const fd = new FormData(e.currentTarget)
    flushDraft() // a pending debounced edit is written now, so the copy taken if this is queued holds what is sent (#776)
    // One id per UNCHANGED payload (double tap / unchanged retry reuse it; an edit mints a new one): lib/offline/stable-submission-id.ts.
    const pendingPhotos = items.filter((i) => i.status !== 'done' && i.file).map((i) => ({ name: (i.file as File).name, size: (i.file as File).size, lastModified: (i.file as File).lastModified }))
    const clientSubmissionId = stableSubmissionId(submissionRef, `${draftKey('sa-inspection-det-mcdo', userId)}:submission`, snapshotKeyOf(fd, pendingPhotos), Date.now())
    fd.set('client_submission_id', clientSubmissionId)
    setBusy(true)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'sa-inspection-det-mcdo',
        userId,
        clientSubmissionId,
        hasPendingUpload: photoState.pending,
        hasUploadError: photoState.hasError,
        hasUnsendablePhoto: photoState.hasUnsendableError,
        online: async () => {
          const r = await submitSAInspectionDet({ error: undefined }, fd)
          if (r?.error) { serverError = true; setError(r.error) }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) { submit.set('blocked'); setError('Finish or remove the photo first, then submit.'); return }
      if (res.queued) { submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) { submittedRef.current = true; setSubmitted(true); router.push('/dashboard/reports/securityassistant/inspection/det?flash=sa_insp_det_mcdo_submitted'); return }
      submit.set('error')
      setError(offlineSaveErrorMessage(err))
    } finally {
      setBusy(false)
      submit.flush()
    }
  }

  const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`



  if (queued) {
    return (
      <div className="space-y-8 max-w-2xl">
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <p className="font-medium">✓ Saved on this phone.</p>
          <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
        </div>
      </div>
    )
  }

  return (
    <>
      {restoredAt !== null && <RestoredDraftBanner savedAt={restoredAt} onDiscard={discard} />}
      <form ref={formRef} onSubmit={handleSubmit} className="space-y-8 max-w-2xl pb-24 md:pb-0">
      {error && (
        isAccountNotLinkedError(error)
          ? <AccountNotLinkedNotice message={error} />
          : <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">{error}</div>
      )}
      <SectionHeading title="Detachment" />
      <div>
        <DetachmentPicker
          name="detachment_id"
          label="Detachment"
          detachments={detachments}
          clientScoped
          required
        />
        <p className="text-xs text-gray-500 mt-1">
          Only detachments classified as <strong>Detachment</strong> are listed.
        </p>
      </div>

      <SectionHeading title="Time" />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Visit Date / End Date / Time Start / Time End. Payroll credits this typed span; the Time Spent box is gone (derived from the span). */}
        <VisitSpanFields
          mode="new" todayPht={todayPht} isAdmin={isAdmin} visitLock={visitLock} startName="time_in" endName="time_out"
          inputCls={inputCls} labelCls="block text-sm font-medium text-gray-700 mb-1"
        />
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Travel Time (minutes)</label>
          <input type="number" name="travel_time_mins" min="0" className={inputCls} />
        </div>
      </div>

      <SectionHeading title="I. Standards" />
      <div className="space-y-2">
        {[
          { name: 'cellphone_policy_ok',  label: 'Cellphone policy compliant' },
          { name: 'firearms_policy_ok',   label: 'Firearms policy compliant' },
          { name: 'uniform_haircut_ok',   label: 'Uniform / haircut standard met' },
          { name: 'biometrics_ok',        label: 'Biometrics recorded' },
          { name: 'logbook_recording_ok', label: 'Logbook recording compliant' },
          { name: 'ddo_license_ok',       label: 'DDO / firearm / security license OK' },
          { name: 'guard_post_jd_ok',     label: 'Guard post job description posted' },
          { name: 'key_handling_ok',      label: 'Key handling compliant' },
          { name: 'frisking_policy_ok',   label: 'Frisking policy followed' },
          { name: 'guard_mounting_ok',    label: 'Guard mounting compliant' },
        ].map((item) => <CheckItem key={item.name} {...item} />)}
      </div>

      <SectionHeading title="II. Manpower" />
      <div className="space-y-2">
        {[
          { name: 'forecast_schedule_ok',    label: 'Forecast schedule updated' },
          { name: 'accessibility_form_ok',   label: 'Accessibility form on file' },
          { name: 'manpower_tracker_ok',     label: 'Manpower tracker updated' },
          { name: 'guard_list_ok',           label: 'Guard list updated' },
          { name: 'post_rotation_ok',        label: 'Post rotation followed' },
          { name: 'shift_rotation_ok',       label: 'Shift rotation followed' },
          { name: 'mdbdo_ratio_ok',          label: 'Current MDBDO ratio met' },
        ].map((item) => <CheckItem key={item.name} {...item} />)}
      </div>

      <SectionHeading title="III. Reporting" />
      <div className="space-y-2">
        {[
          { name: 'vehicle_stat_report_ok', label: 'Vehicle statistic report submitted' },
          { name: 'viber_text_formats_ok',  label: 'Viber text formats followed' },
          { name: 'client_reports_ok',      label: 'Daily / weekly / quarterly / yearly client reports submitted' },
        ].map((item) => <CheckItem key={item.name} {...item} />)}
      </div>

      <SectionHeading title="IV. Equipment" />
      <div className="space-y-2">
        {[
          { name: 'egts_chips_ok',         label: 'EGTS chips / status OK' },
          { name: 'motorcycle_standard_ok', label: 'Motorcycle / vehicle meets standard' },
          { name: 'agency_equipment_ok',   label: 'Agency equipment audit (IEI) passed' },
          { name: 'client_equipment_ok',   label: 'Client equipment request fulfilled' },
        ].map((item) => <CheckItem key={item.name} {...item} />)}
      </div>

      <SectionHeading title="Operational" />
      <div className="space-y-4">
        <CheckItem name="guard_appraisal_done" label="Guard forced ranking / appraisal completed" />
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Security Hazards (5W&apos;s)</label>
          <Textarea name="security_hazards_notes" className={inputCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Total Violations Observed</label>
          <input type="number" name="total_violations" min="0" defaultValue="0" className={inputCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Remarks</label>
          <Textarea name="remarks" className={inputCls} />
        </div>
      </div>

      <SectionHeading title="Photo + Location" />
      <div className="space-y-4">
        <EagerUploader
          name="photo_url"
          folder="sa-inspections-det"
          userId={userId}
          label="Photo (optional)"
          draftKey={draftKey('sa-inspection-det-mcdo', userId) + ':photos'}
          onStateChange={setPhotoState}
          onItemsChange={setItems}
        />
        <LocationCapture />
      </div>

      <div className="sticky bottom-0 z-30 -mx-6 mt-4 border-t border-gray-200 bg-white/90 px-6 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none">
        <div className="flex gap-3">
          <button type="submit" disabled={busy || submitted || photoState.pending || photoState.hasUnsendableError}
            className={`px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
            {photoState.pending ? 'Finishing photo upload…' : busy || submitted ? 'Submitting…' : 'Submit Inspection'}
          </button>
          <Link href="/dashboard/reports/securityassistant/inspection/det"
            className={`px-4 py-2 text-sm text-gray-600 hover:text-gray-900 inline-flex items-center ${TAP_ALWAYS}`}>Cancel</Link>
        </div>
      </div>
    </form>
    </>
  )
}
