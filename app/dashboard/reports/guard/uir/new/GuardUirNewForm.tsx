'use client'

import { useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import SectionHeading from '@/components/reports/SectionHeading'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import LocationCapture from '@/components/reports/LocationCapture'
import DetachmentPicker, { type DetachmentOption } from '@/components/reports/DetachmentPicker'
import EagerUploader from '@/components/reports/EagerUploader'
import { submitGuardUIR } from '../actions'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { isOnline } from '@/lib/offline/use-online-status'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { joinLocalDateTime } from '@/lib/datetime/split-local'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useConfirmedClockSkewMs } from '@/lib/datetime/today-context'
import { captureFiledAtIso } from '@/lib/uir/late-filing'
import { useFilingReview, fileWithReview } from '@/components/reports/ai-grammar/useFilingReview'
import { formDataSegments, UIR_FILING_FIELDS } from '@/lib/ai-grammar/filing-normalise'
import { useIncidentDateQuestion, IncidentDateHint } from '@/components/reports/uir/useIncidentDateQuestion'

// Page has no layout switch (single-column filing form) → TAP_ALWAYS.
const inputCls = `w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`
// A <select> needs a fixed height (WebKit ignores min-height on it), so it gets its own class instead of inputCls.
const selectCls = `w-full border border-gray-300 rounded-md px-3 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS}`
const LIST_PATH = '/dashboard/reports/guard/uir'

/** Checkbox row whose full padded label is the tap target — copied from the
 * CheckRow pattern in SAInspectionSPForm.tsx. The real checkbox stays in the
 * form (`sr-only`, same name) so `formData.get(name)` is unaffected. */
function CheckRow({ name, label }: { name: string; label: string }) {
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

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

export type RovingStoreOption = { id: string; code: string; name: string }

interface Props {
  detachments: DetachmentOption[]
  /** Open stores of each McDo roving post's list, by post id (only posts with at least one). Absent / empty = no picker anywhere. */
  rovingStores?: Record<string, RovingStoreOption[]>
  defaultDetachmentId: string | null
  userId: string
}

export default function GuardUirNewForm({ detachments, defaultDetachmentId, userId, rovingStores = {} }: Props) {
  const router = useRouter()
  const [uploadState, setUploadState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const [selectedDet, setSelectedDet] = useState<DetachmentOption | null>(null)
  const [incidentDay, setIncidentDay] = useState('')
  const [incidentTime, setIncidentTime] = useState('')
  const formRef = useRef<HTMLFormElement>(null)
  const startSubmitTelemetry = useSubmitTelemetry('guard-uir')
  const clockSkewMs = useConfirmedClockSkewMs()
  const filing = useFilingReview({ kind: 'uir', surface: 'uir-submit' })
  const dateQuestion = useIncidentDateQuestion('new')
  const dateHintId = useId()
  const { restoredAt, discard, flush: flushDraft } = useNativeDraft(formRef, {
    storageKey: draftKey('guard-uir', userId),
    // Off once saved on this phone: a waiting autosave would change the draft after it was copied onto the queued report (#776).
    enabled: !queued,
  })

  function buildQueueItem(fd: FormData): BuiltItem {
    const doneUrls = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pending = items.filter((i) => i.status !== 'done' && i.file)
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_urls') continue       // photos owned by doneUrls/pendingPhotos, re-injected by the runner
      if (typeof v !== 'string') continue     // skip any File entries
      entries.push([k, v])
    }
    // Prefer the picker-resolved option (covers an offline-only IDB selection);
    // fall back to the baked prop for the (rare) case the effect hasn't fired.
    const pickedId = fd.get('detachment_id')
    const detName =
      (selectedDet && selectedDet.id === pickedId ? selectedDet.name : undefined) ??
      detachments.find((d) => d.id === pickedId)?.name
    const incidentType = (fd.get('incident_type') as string) || ''
    return {
      formId: 'guard-uir',
      userId,
      kind: 'formdata',
      payload: entries,
      doneUrls: [{ field: 'photo_urls', multiple: true, urls: doneUrls }],
      pendingPhotos: pending.map((i) => ({
        field: 'photo_urls', multiple: true, bucket: 'photos' as const,
        folder: 'uir', name: (i.file as File).name, blob: i.file as File,
      })),
      label: `UIR${incidentType ? ` — ${incidentType}` : ''}${detName ? `, ${detName}` : ''}`,
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || filing.active) return
    setError(null)
    // Online with a failed photo the helper below would answer `blocked` anyway, but only AFTER the AI wording review spent a check and held the guard: answer first. Offline the Blob rides the queue (#2080).
    if (isOnline() && uploadState.hasError) { setError('Finish or remove the photo first, then submit.'); return }
    const fd = new FormData(e.currentTarget)
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)
    // The moment the guard tapped Submit (device clock corrected by a confirmed server offset). It rides in the FormData, so an
    // offline-queued item replays with the ORIGINAL filing time (buildQueueItem copies every string entry); the server validates it.
    const filedAt = captureFiledAtIso(Date.now(), clockSkewMs)
    fd.set('filed_at', filedAt)
    // The lock below (disabled fieldset) makes FormData omit the controls, so write any pending debounced draft edit first.
    flushDraft(true)
    setBusy(true)
    // A date about a day before the tap is usually the shift's start date (#395). Asked before the review and any save or
    // queueing; a corrected date is written into this `fd`, so the offline item carries it and a replay never asks.
    const dated = await dateQuestion.ask({ fd, timeTyped: incidentTime, filedAtIso: filedAt, setDay: setIncidentDay })
    if (dated === 'busy') return
    if (dated === 'cancelled') { setBusy(false); return }
    // AI wording review (3b). Runs BEFORE telemetry so the timing measures only the save, not the writer's think
    // time. The form's own gates (native constraints, the photo-pending disable) already ran: this handler only
    // fires after them. Every auto-skip (offline, Off, timeout, error …) returns 'proceed' with no grammar fields
    // on `fd`; the fields it does add are on the SAME `fd` the online call and the queue item read.
    const filed = await fileWithReview(filing, { fd, context: {}, segments: () => formDataSegments(fd, UIR_FILING_FIELDS) })
    if (filed === 'busy') return                       // a duplicate tap: the first attempt still owns `busy`
    if (filed === 'cancelled') { setBusy(false); return }
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'guard-uir',
        userId,
        clientSubmissionId,
        hasPendingUpload: uploadState.pending,
        hasUploadError: uploadState.hasError,
        hasUnsendablePhoto: uploadState.hasUnsendableError,
        online: async () => {
          const r = await submitGuardUIR({ error: undefined }, fd) // success → throws NEXT_REDIRECT
          if (r?.error) { serverError = true; setError(('message' in r && r.message) || r.error) }   // validation/rate-limit → show (rate-limit: its readable `message`, not the raw code), return
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) {
        submit.set('blocked')
        setError('Finish or remove the photo first, then submit.')
        return
      }
      if (res.queued) {
        filing.reset()
        submit.set('queued')
        setQueued(true) // offline / dropped mid-flight — inline confirmation; runner sends + clears the draft
      }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        router.push(`${LIST_PATH}?flash=uir_submitted`) // online success — navigate + FlashToast clears the draft
        return
      }
      submit.set('error')
      setError(offlineSaveErrorMessage(err))
    } finally {
      setBusy(false)
      submit.flush()
    }
  }

  if (queued) {
    return (
      <div className="p-4 max-w-2xl mx-auto">
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <p className="font-medium">✓ Saved on this phone.</p>
          <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="p-4 max-w-2xl mx-auto space-y-4 pb-24 md:pb-0">
      <div>
        <h1 className="text-xl font-bold text-gray-900">New Unusual Incident Report</h1>
        <p className="text-sm text-gray-500 mt-1">Submit a UIR for your current duty. Complete all fields accurately.</p>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-md p-3 text-sm text-red-700">{error}</div>
      )}

      {/* Hidden while busy: Discard sits outside the locked fieldset and would wipe the draft mid-save. */}
      {restoredAt !== null && !busy && !filing.active && <RestoredDraftBanner savedAt={restoredAt} onDiscard={discard} />}

      <form ref={formRef} onSubmit={handleSubmit} className={cn('space-y-6', dateQuestion.active && 'hidden', filing.active && 'hidden')}>
        {/* Every field is locked from Submit until the save finishes (kinds read, check, review, action): the payload is the
            snapshot taken at Submit, so anything typed afterwards would be dropped. The submit bar sits outside the fieldset, so
            native validation still runs at click time; a failed save unlocks it. */}
        <fieldset disabled={busy} className="min-w-0 border-0 p-0 m-0 space-y-6">
        <Card>
          <CardContent className="pt-4 space-y-4">
            <SectionHeading title="Incident Classification" />
            <div>
              <Label htmlFor="incident_date_day">Date &amp; Time of Incident</Label>
              <input type="hidden" name="incident_date" value={joinLocalDateTime(incidentDay, incidentTime)} />
              <div className="flex flex-col gap-2 mt-1 sm:flex-row">
                <input
                  id="incident_date_day"
                  type="date"
                  required
                  value={incidentDay}
                  onChange={(e) => setIncidentDay(e.target.value)}
                  aria-describedby={dateHintId}
                  className={`${inputCls} min-w-0 sm:flex-1`}
                />
                <input
                  type="time"
                  required
                  value={incidentTime}
                  onChange={(e) => setIncidentTime(e.target.value)}
                  className={`${inputCls} min-w-0 sm:flex-1`}
                />
              </div>
              <IncidentDateHint id={dateHintId} />
            </div>
            <DetachmentPicker
              name="detachment_id"
              detachments={detachments}
              defaultId={defaultDetachmentId}
              required
              onSelectedChange={setSelectedDet}
            />
            {selectedDet && rovingStores[selectedDet.id]?.length ? (
              // Keyed by the post: switching post remounts the select, so one post's store is never filed under another. The field rides the native
              // draft and the offline queue item like every other named control (it is conditional, so a restored draft makes the guard pick again).
              <div key={selectedDet.id}>
                <Label htmlFor="mcdo_store_id">Which store? <span className="text-red-500">*</span></Label>
                <select id="mcdo_store_id" name="mcdo_store_id" required defaultValue="" className={`${selectCls} mt-1 bg-white`}>
                  <option value="">Choose the store…</option>
                  {rovingStores[selectedDet.id].map((s) => (
                    <option key={s.id} value={s.id}>{[s.code, s.name].filter(Boolean).join(' · ')}</option>
                  ))}
                </select>
              </div>
            ) : null}
            <IncidentClassificationSelect />
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-4 space-y-4">
            <SectionHeading title="5W + H of the Incident" />
            {(['who', 'what', 'when', 'where', 'why', 'how'] as const).map((w) => (
              <div key={w}>
                <Label htmlFor={`${w}_text`} className="capitalize">
                  {w} <span className="text-red-500">*</span>
                </Label>
                <Textarea id={`${w}_text`} name={`${w}_text`} required className="mt-1"
                  placeholder={`Describe the ${w} of this incident`} />
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-4 space-y-4">
            <SectionHeading title="Response & Notification" />
            <div>
              <Label htmlFor="actions_taken">Actions Taken</Label>
              <Textarea id="actions_taken" name="actions_taken" className="mt-1"
                placeholder="What actions did you take in response to this incident?" />
            </div>
            <div className="flex flex-col gap-2">
              <CheckRow name="agency_notified" label="Agency was notified" />
              <CheckRow name="guard_controllable" label="Incident was guard-controllable" />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="pt-4 space-y-4">
            <SectionHeading title="Photos" />
            <EagerUploader
              name="photo_urls"
              folder="uir"
              userId={userId}
              multiple
              label="Upload Photos (optional)"
              draftKey={draftKey('guard-uir', userId) + ':photos'}
              onStateChange={setUploadState}
              onItemsChange={setItems}
            />
            <LocationCapture />
          </CardContent>
        </Card>
        </fieldset>

        <div className="sticky bottom-0 z-30 -mx-4 mt-4 border-t border-gray-200 bg-white/90 px-4 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none">
          <Button type="submit" disabled={busy || uploadState.pending || uploadState.hasUnsendableError} className={`w-full ${TAP_ALWAYS}`}>
            {uploadState.pending ? 'Finishing photo upload…' : busy ? 'Submitting…' : 'Submit UIR'}
          </Button>
        </div>
      </form>
      {dateQuestion.step}
      {filing.step}
    </div>
  )
}
