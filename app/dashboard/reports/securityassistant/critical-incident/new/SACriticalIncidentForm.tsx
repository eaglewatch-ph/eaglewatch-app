'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { submitSACriticalIncident } from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import RatingSelector from '@/components/reports/RatingSelector'
import LocationCapture from '@/components/reports/LocationCapture'
import SectionHeading from '@/components/reports/SectionHeading'
import DetachmentPicker, { type DetachmentOption } from '@/components/reports/DetachmentPicker'
import EagerUploader from '@/components/reports/EagerUploader'
import { Textarea } from '@/components/ui/textarea'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { draftKey, readDraft } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { isOnline } from '@/lib/offline/use-online-status'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { joinLocalDateTime } from '@/lib/datetime/split-local'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useFilingReview, fileWithReview } from '@/components/reports/ai-grammar/useFilingReview'
import { formDataSegments, CI_FILING_FIELDS } from '@/lib/ai-grammar/filing-normalise'
import { INCIDENT_RATING_SCALES, INCIDENT_RATING_ANCHORS } from '@/types/reports'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

interface Props { detachments: DetachmentOption[]; userId: string }

const inputCls = `w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`


export default function SACriticalIncidentForm({ detachments, userId }: Props) {
  const router = useRouter()
  const [cctvRequested, setCctvRequested] = useState(false)
  const [cctvGiven, setCctvGiven] = useState(false)
  const [timeSpent, setTimeSpent] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const startSubmitTelemetry = useSubmitTelemetry('sa-critical-incident')
  const filing = useFilingReview({ kind: 'ci', surface: 'ci-submit' })
  const [incidentDay, setIncidentDay] = useState('')
  const [incidentTime, setIncidentTime] = useState('')
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [cctvState, setCctvState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [videoState, setVideoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [photoItems, setPhotoItems] = useState<UploadItem[]>([])
  const [cctvItems, setCctvItems] = useState<UploadItem[]>([])
  const [videoItems, setVideoItems] = useState<UploadItem[]>([])
  const anyPending = photoState.pending || cctvState.pending || videoState.pending
  const anyError = photoState.hasError || cctvState.hasError || videoState.hasError
  const anyUnsendable = photoState.hasUnsendableError || cctvState.hasUnsendableError || videoState.hasUnsendableError
  const formRef = useRef<HTMLFormElement>(null)
  const { restoredAt, discard, flush: flushDraft } = useNativeDraft(formRef, {
    storageKey: draftKey('sa-critical-incident', userId),
    // Off once saved on this phone: a waiting autosave would change the draft after it was copied onto the queued report (#776).
    enabled: !queued,
  })
  // time_spent_mins is a React-controlled input (required for the chips to
  // drive it), so useNativeDraft's DOM-only restore (spec §2 hard contract:
  // "must NOT be pointed at React-controlled inputs — setting .value does
  // not update React state") cannot seed it — the next re-render would wipe
  // the manually-set DOM value right back to the (still-'') controlled
  // state. Seed the controlled state directly from the same stored draft,
  // once, on mount.
  useEffect(() => {
    const draft = readDraft(draftKey('sa-critical-incident', userId))
    const v = draft?.data.time_spent_mins
    if (typeof v === 'string' && v !== '') setTimeSpent(v)
  }, [userId])

  function groupItems(
    its: UploadItem[],
    field: string,
    multiple: boolean,
    bucket: 'photos' | 'videos',
    folder: string,
  ) {
    const done = its.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pend = its.filter((i) => i.status !== 'done' && i.file)
    return {
      done: done.length ? [{ field, multiple, urls: done }] : [],
      pending: pend.map((i) => ({
        field,
        multiple,
        bucket,
        folder,
        name: (i.file as File).name,
        blob: i.file as File,
      })),
    }
  }

  function buildQueueItem(fd: FormData): BuiltItem {
    const g1 = groupItems(photoItems, 'photo_urls', true, 'photos', 'incidents')
    const g2 = groupItems(cctvItems, 'cctv_form_url', false, 'photos', 'incidents/cctv')
    const g3 = groupItems(videoItems, 'video_urls', true, 'videos', 'incidents/video')
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_urls' || k === 'cctv_form_url' || k === 'video_urls') continue
      if (typeof v === 'string') entries.push([k, v])
    }
    return {
      formId: 'sa-critical-incident',
      userId,
      kind: 'formdata',
      payload: entries,
      doneUrls: [...g1.done, ...g2.done, ...g3.done],
      pendingPhotos: [...g1.pending, ...g2.pending, ...g3.pending],
      label: 'Critical incident',
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || filing.active) return
    setError(null)
    // Online with a failed photo the helper below would answer `blocked` anyway, but only AFTER the AI wording review spent a check and held the guard: answer first. Offline the Blob rides the queue (#2080).
    if (isOnline() && anyError) { setError('Finish or remove the photo first, then submit.'); return }
    const fd = new FormData(e.currentTarget)
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)
    // The lock below (disabled fieldset) makes FormData omit the controls, so write any pending debounced draft edit first.
    flushDraft(true)
    setBusy(true)
    // AI wording review (3b). Runs BEFORE telemetry so the timing measures only the save, not the writer's think
    // time. The form's own gates (native constraints, the photo-pending disable) already ran: this handler only
    // fires after them. Every auto-skip (offline, Off, timeout, error …) returns 'proceed' with no grammar fields
    // on `fd`; the fields it does add are on the SAME `fd` the online call and the queue item read.
    const filed = await fileWithReview(filing, { fd, context: {}, segments: () => formDataSegments(fd, CI_FILING_FIELDS) })
    if (filed === 'busy') return                       // a duplicate tap: the first attempt still owns `busy`
    if (filed === 'cancelled') { setBusy(false); return }
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'sa-critical-incident',
        userId,
        clientSubmissionId,
        hasPendingUpload: anyPending,
        hasUploadError: anyError,
        hasUnsendablePhoto: anyUnsendable,
        online: async () => {
          const r = await submitSACriticalIncident({ error: undefined }, fd)
          if (r?.error) { serverError = true; setError(r.error) }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) { submit.set('blocked'); setError('Finish or remove the photo first, then submit.'); return }
      if (res.queued) { filing.reset(); submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        router.push('/dashboard/reports/securityassistant/critical-incident?flash=critical_incident_submitted')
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
      {/* Hidden while busy: Discard sits outside the locked fieldset and would wipe the draft mid-save. */}
      {restoredAt !== null && !busy && !filing.active && <RestoredDraftBanner savedAt={restoredAt} onDiscard={discard} />}
      <form ref={formRef} onSubmit={handleSubmit} className={cn('space-y-8 max-w-2xl pb-24 md:pb-0', filing.active && 'hidden')}>
      {error && (
        isAccountNotLinkedError(error)
          ? <AccountNotLinkedNotice message={error} />
          : <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">
              {error}
            </div>
      )}

      {/* Every field is locked from Submit until the save finishes (kinds read, check, review, action): the payload is the
          snapshot taken at Submit, so anything typed afterwards would be dropped. The submit bar sits outside the fieldset, so
          native validation still runs at click time; a failed save unlocks it. */}
      <fieldset disabled={busy} className="min-w-0 border-0 p-0 m-0 space-y-8">
      <SectionHeading title="Incident Overview" />

      <div className="grid gap-4">
        <DetachmentPicker
          name="detachment_id"
          label="Detachment Target"
          detachments={detachments}
          required
        />

        <div>
          <label htmlFor="incident_date_day" className="block text-sm font-medium text-gray-700 mb-1">
            Date &amp; Time of Incident <span className="text-red-500">*</span>
          </label>
          <input type="hidden" name="incident_date" value={joinLocalDateTime(incidentDay, incidentTime)} />
          <div className="grid grid-cols-2 gap-2">
            <input
              id="incident_date_day"
              type="date"
              required
              value={incidentDay}
              onChange={(e) => setIncidentDay(e.target.value)}
              className={inputCls}
            />
            <input
              type="time"
              required
              value={incidentTime}
              onChange={(e) => setIncidentTime(e.target.value)}
              className={inputCls}
            />
          </div>
        </div>

        <div>
          <label htmlFor="time_spent_mins" className="block text-sm font-medium text-gray-700 mb-1">
            Time spent (minutes) <span className="text-red-500">*</span>
          </label>
          <div className="flex flex-wrap gap-1.5 mb-2">
            {[30, 60, 90, 120, 180, 240].map((m) => (
              <button key={m} type="button" onClick={() => setTimeSpent(String(m))}
                aria-pressed={timeSpent === String(m)}
                className={`rounded-full border px-3 text-sm ${TAP_ALWAYS} ${timeSpent === String(m) ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-gray-300 text-gray-700 hover:border-blue-300'}`}>
                {m} min
              </button>
            ))}
          </div>
          <input
            id="time_spent_mins"
            type="number"
            name="time_spent_mins"
            inputMode="numeric"
            min={1}
            step={1}
            required
            value={timeSpent}
            onChange={(e) => setTimeSpent(e.target.value)}
            className={inputCls}
          />
          <p className="text-xs text-gray-400 mt-1">Minutes you spent responding. Payroll reads this.</p>
        </div>
      </div>

      <IncidentClassificationSelect />

      <SectionHeading title="Facts of the Case" />

      {(['who', 'what', 'when', 'where', 'why', 'how'] as const).map((w) => (
        <div key={w}>
          <label htmlFor={`${w}_text`} className="block text-sm font-medium text-gray-700 mb-1 capitalize">
            {w.charAt(0).toUpperCase() + w.slice(1)} <span className="text-red-500">*</span>
          </label>
          <Textarea id={`${w}_text`} name={`${w}_text`} required className={inputCls} />
        </div>
      ))}

      <SectionHeading title="Response & Notification" />

      <div>
        <label htmlFor="investigation_result" className="block text-sm font-medium text-gray-700 mb-1">
          Result of Investigation <span className="text-red-500">*</span>
        </label>
        <Textarea
          id="investigation_result"
          name="investigation_result"
          required
          placeholder="Findings from the fact-finding inquiry — confirmed cause, parties involved, evidence reviewed."
          className={inputCls}
        />
      </div>

      <div>
        <label htmlFor="actions_taken" className="block text-sm font-medium text-gray-700 mb-1">
          Actions Taken <span className="text-red-500">*</span>
        </label>
        <Textarea id="actions_taken" name="actions_taken" required className={inputCls} />
      </div>

      <div>
        <label htmlFor="recommendation" className="block text-sm font-medium text-gray-700 mb-1">
          Recommendation <span className="text-red-500">*</span>
        </label>
        <Textarea
          id="recommendation"
          name="recommendation"
          required
          placeholder="Suggested follow-up — procedure changes, training, escalation, etc."
          className={inputCls}
        />
      </div>

      <div className="space-y-5">
        <RatingSelector
          name="criticality_rating"
          label={INCIDENT_RATING_SCALES.criticality.label}
          sublabel={INCIDENT_RATING_SCALES.criticality.scale}
          anchors={INCIDENT_RATING_ANCHORS.criticality}
          required
        />
        <RatingSelector
          name="agency_rating"
          label={INCIDENT_RATING_SCALES.agency.label}
          sublabel={INCIDENT_RATING_SCALES.agency.scale}
          anchors={INCIDENT_RATING_ANCHORS.agency}
          required
        />
        <RatingSelector
          name="guard_rating"
          label={INCIDENT_RATING_SCALES.guard.label}
          sublabel={INCIDENT_RATING_SCALES.guard.scale}
          anchors={INCIDENT_RATING_ANCHORS.guard}
          required
        />
      </div>


      <SectionHeading title="CCTV" />

      {/* CCTV hidden inputs for boolean values */}
      <input type="hidden" name="cctv_requested" value={cctvRequested ? 'true' : 'false'} />
      <input type="hidden" name="cctv_given_to_police" value={cctvGiven ? 'true' : 'false'} />

      <div className="space-y-4">
        <label className="flex items-center gap-3 cursor-pointer group">
          {/* tap-ok: iOS-style toggle switch with fixed w-10 h-6 — resizing breaks the switch metaphor */}
          <button
            type="button"
            onClick={() => { setCctvRequested(v => !v); if (cctvRequested) setCctvGiven(false) }}
            data-tap-ok="iOS-style toggle switch — the fixed w-10 h-6 pill IS the metaphor; resizing it makes it stop reading as a switch"
              className={`w-10 h-6 rounded-full transition-colors flex-shrink-0 ${cctvRequested ? 'bg-blue-600' : 'bg-gray-300'}`}
          >
            <span className={`block w-4 h-4 rounded-full bg-white mx-1 transition-transform ${cctvRequested ? 'translate-x-4' : ''}`} />
          </button>
          <span className="text-sm font-medium text-gray-700">CCTV Record Requested</span>
        </label>

        {cctvRequested && (
          <div className="ml-13 space-y-4 pl-4 border-l-2 border-blue-200">
            <label className="flex items-center gap-3 cursor-pointer">
              {/* tap-ok: iOS-style toggle switch with fixed w-10 h-6 — resizing breaks the switch metaphor */}
              <button
                type="button"
                onClick={() => setCctvGiven(v => !v)}
                data-tap-ok="iOS-style toggle switch — the fixed w-10 h-6 pill IS the metaphor; resizing it makes it stop reading as a switch"
              className={`w-10 h-6 rounded-full transition-colors flex-shrink-0 ${cctvGiven ? 'bg-green-600' : 'bg-gray-300'}`}
              >
                <span className={`block w-4 h-4 rounded-full bg-white mx-1 transition-transform ${cctvGiven ? 'translate-x-4' : ''}`} />
              </button>
              <span className="text-sm font-medium text-gray-700">CCTV Record Given to Police</span>
            </label>

            <div>
              <EagerUploader
                name="cctv_form_url"
                folder="incidents/cctv" userId={userId}
                accept=".pdf,image/*"
                capture={undefined}
                label="CCTV request form (optional)"
                draftKey={draftKey('sa-critical-incident', userId) + ':cctv'}
                onStateChange={setCctvState}
                onItemsChange={setCctvItems}
              />
            </div>
          </div>
        )}
      </div>

      <SectionHeading title="Photos" />

      <EagerUploader
        name="photo_urls" multiple
        folder="incidents" userId={userId}
        label="Photos (optional)"
        draftKey={draftKey('sa-critical-incident', userId) + ':photos'}
        onStateChange={setPhotoState}
        onItemsChange={setPhotoItems}
      />

      <SectionHeading title="Videos" />

      <EagerUploader
        name="video_urls" multiple
        bucket="videos" folder="incidents/video" userId={userId}
        accept="video/*" capture={undefined}
        maxBytes={50 * 1024 * 1024}
        label="Videos (optional, up to 50 MB each)"
        draftKey={draftKey('sa-critical-incident', userId) + ':videos'}
        onStateChange={setVideoState}
        onItemsChange={setVideoItems}
      />

      <SectionHeading title="GPS Location" />
      <LocationCapture />
      </fieldset>

      <div className="sticky bottom-0 z-30 -mx-6 mt-4 border-t border-gray-200 bg-white/90 px-6 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none">
        <div className="flex gap-3">
          <button type="submit" disabled={busy || anyPending || anyUnsendable}
            className={`flex-1 bg-red-600 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}>
            {anyPending ? 'Finishing upload…' : busy ? 'Submitting…' : 'Submit Incident Report'}
          </button>
          <Link href="/dashboard/reports/securityassistant/critical-incident"
            className={`px-4 py-2 text-sm text-gray-600 hover:text-gray-900 inline-flex items-center ${TAP_ALWAYS}`}>Cancel</Link>
        </div>
      </div>
    </form>
    {filing.step && <div className="max-w-2xl">{filing.step}</div>}
    </>
  )
}
