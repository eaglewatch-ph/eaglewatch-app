'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import LocationCapture from '@/components/reports/LocationCapture'
import SectionHeading from '@/components/reports/SectionHeading'
import DetachmentPicker from '@/components/reports/DetachmentPicker'
import EagerUploader from '@/components/reports/EagerUploader'
import { Textarea } from '@/components/ui/textarea'
import { submitSAOtherActivity } from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import { computeDurationMins } from '@/lib/sa-other/duration'
import { fmtPhtShifted } from '@/lib/sa-other/format'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { addDaysPHT } from '@/lib/datetime/pht'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

const CATEGORIES = [
  { value: 'critical_incident_handling',     label: 'Critical Incident Handling' },
  { value: 'cctv_review',                    label: 'CCTV Review' },
  { value: 'store_opening',                  label: 'Store Opening' },
  { value: 'guard_recruitment',              label: 'Guard Recruitment' },
  { value: 'errand',                         label: 'Errand' },
  { value: 'police_coordination',            label: 'Police Coordination' },
  { value: 'dtr_encoding',                   label: 'Daily Time Record Encoding' },
  { value: 'client_meeting_online',          label: 'Client Meeting (Online)' },
  { value: 'client_meeting_face_to_face',    label: 'Client Meeting (Face to face)' },
  { value: 'projection_monitoring_encoding', label: 'Projection Monitoring Encoding' },
  { value: 'manpower_handling',              label: 'Manpower Handling' },
  { value: 'other',                          label: 'Other' },
]

export default function OtherActivityForm({
  detachments,
  lastSubmittedAt,
  userId,
  nowMs: initialNowMs,
}: {
  detachments: { id: string; name: string }[]
  lastSubmittedAt: string | null
  userId: string
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration. Seeds a ticking
  // client clock below.
  nowMs: number
}) {
  const router = useRouter()
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Set once the server accepted the report and we are navigating away. Unlike `busy` it is
  // never reset: router.push is a soft navigation, so this form stays mounted (and
  // re-submittable, each tap minting a NEW client_submission_id the server cannot dedupe)
  // until the next page has loaded. 195 prod rows were 65 reports filed 2-5 times this way.
  const [submitted, setSubmitted] = useState(false)
  const submittedRef = useRef(false)
  const [queued, setQueued] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const { restoredAt, discard, flush: flushDraft } = useNativeDraft(formRef, {
    storageKey: draftKey('sa-other-activity', userId),
    exclude: ['activity_date', 'end_date', 'time_in', 'time_out'],
    // Off once saved on this phone: a waiting autosave would change the draft after it was copied onto the queued report (#776).
    enabled: !queued,
  })
  const online = useOnlineStatus()
  const startSubmitTelemetry = useSubmitTelemetry('sa-other-activity')

  const [clockMs, setClockMs] = useState(() => initialNowMs)
  const now = new Date(clockMs + 8 * 3600 * 1000)
  const todayIso = now.toISOString().split('T')[0]
  const [activityDate, setActivityDate] = useState(todayIso)
  const [endDate, setEndDate] = useState(todayIso)
  const [endDateTouched, setEndDateTouched] = useState(false)
  const [timeIn, setTimeIn] = useState('')
  const [timeOut, setTimeOut] = useState('')

  useEffect(() => {
    const t = setInterval(() => setClockMs(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  // Keep end_date locked to activity_date until the user explicitly edits
  // either it or enters an overnight time pair.
  useEffect(() => {
    if (!endDateTouched) setEndDate(activityDate)
  }, [activityDate, endDateTouched])

  // Auto-bump end_date to activity_date + 1 when user enters time_out
  // earlier than time_in (the overnight signal). Only auto-bump if the
  // user hasn't manually overridden end_date yet.
  useEffect(() => {
    if (endDateTouched) return
    if (!timeIn || !timeOut || !activityDate) return
    if (timeOut < timeIn) {
      setEndDate(addDaysPHT(activityDate, 1))
    } else {
      setEndDate(activityDate)
    }
  }, [timeIn, timeOut, activityDate, endDateTouched])

  const sinceLastMins =
    online && lastSubmittedAt
      ? Math.max(0, Math.round((clockMs - new Date(lastSubmittedAt).getTime()) / 60_000))
      : null

  const actualSpentMins: number | null = (() => {
    if (!activityDate || !timeIn) return null
    const startMs = new Date(`${activityDate}T${timeIn}:00+08:00`).getTime()
    return Math.max(0, Math.round((clockMs - startMs) / 60_000))
  })()

  const durationMins: number | null = (() => {
    if (!activityDate || !endDate || !timeIn || !timeOut) return null
    return computeDurationMins({ activity_date: activityDate, end_date: endDate, time_in: timeIn, time_out: timeOut })
  })()
  const overnight = endDate > activityDate

  function buildQueueItem(fd: FormData): BuiltItem {
    const doneUrls = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pending = items.filter((i) => i.status !== 'done' && i.file)
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_url') continue
      if (typeof v === 'string') entries.push([k, v])
    }
    return {
      formId: 'sa-other-activity',
      userId,
      kind: 'formdata',
      payload: entries,
      doneUrls: doneUrls.length ? [{ field: 'photo_url', multiple: false, urls: doneUrls }] : [],
      pendingPhotos: pending.map((i) => ({
        field: 'photo_url', multiple: false, bucket: 'photos' as const,
        folder: 'sa-other-activities', name: (i.file as File).name, blob: i.file as File,
      })),
      label: 'Other SA activity',
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || submittedRef.current) return
    setError(null)
    const fd = new FormData(e.currentTarget)
    flushDraft() // a pending debounced edit is written now, so the copy taken if this is queued holds what is sent (#776)
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)
    setBusy(true)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'sa-other-activity',
        userId,
        clientSubmissionId,
        hasPendingUpload: photoState.pending,
        hasUploadError: photoState.hasError,
        hasUnsendablePhoto: photoState.hasUnsendableError,
        online: async () => {
          const r = await submitSAOtherActivity({ error: undefined }, fd)
          if (r?.error) { serverError = true; setError(r.error) }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) { submit.set('blocked'); setError('Finish or remove the photo first, then submit.'); return }
      if (res.queued) { submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        submittedRef.current = true
        setSubmitted(true)
        router.push('/dashboard/reports/securityassistant/inspection/other?flash=sa_other_activity_submitted')
        return
      }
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
      <form ref={formRef} onSubmit={handleSubmit} className="space-y-8 max-w-2xl">
      {error && (
        isAccountNotLinkedError(error)
          ? <AccountNotLinkedNotice message={error} />
          : <div className="rounded-md bg-red-50 border border-red-200 p-4 text-sm text-red-700">{error}</div>
      )}
      <SectionHeading title="Activity" />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Category <span className="text-red-500">*</span>
          </label>
          <select name="category" required defaultValue="" className={`${inputCls} ${TAP_SELECT_ALWAYS}`}>
            <option value="" disabled>— Select a category —</option>
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Activity Date <span className="text-red-500">*</span>
          </label>
          <input
            type="date"
            name="activity_date"
            required
            value={activityDate}
            onChange={(e) => setActivityDate(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            End Date <span className="text-red-500">*</span>
          </label>
          <input
            type="date"
            name="end_date"
            required
            min={activityDate}
            value={endDate}
            onChange={(e) => { setEndDateTouched(true); setEndDate(e.target.value) }}
            className={inputCls}
          />
          {overnight && (
            <p className="text-xs text-amber-700 mt-1">
              Overnight activity — ends the next calendar day.
            </p>
          )}
        </div>
        <div className="sm:col-span-2">
          <DetachmentPicker
            name="detachment_id"
            label="Detachment (if applicable)"
            detachments={detachments}
          />
        </div>
      </div>

      <SectionHeading title="Time" />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2 bg-blue-50 border border-blue-200 rounded-lg p-4 space-y-3">
          <div>
            <p className="text-xs font-medium text-blue-700 mb-0.5">Date / Time Submitted</p>
            <p className="text-sm font-mono text-blue-900">{fmtPhtShifted(now)}</p>
            <p className="text-xs text-blue-500 mt-0.5">Captured automatically when you submit.</p>
          </div>
          <div>
            <p className="text-xs font-medium text-blue-700 mb-0.5">Time Since Last Activity (minutes)</p>
            <p className="text-sm font-mono text-blue-900">
              {sinceLastMins === null ? 'First activity' : `${sinceLastMins} min`}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-blue-700 mb-0.5">Form Delay (minutes)</p>
            <p className="text-sm font-mono text-blue-900">
              {actualSpentMins === null ? '—' : `${actualSpentMins} min`}
            </p>
            <p className="text-xs text-blue-500 mt-0.5">
              Minutes between Time Start and when you submit. Submitting before you finish the activity will record a low number, which flags the entry for review.
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-blue-700 mb-0.5">Duration (Start → End)</p>
            <p className="text-sm font-mono text-blue-900">
              {durationMins === null
                ? '—'
                : `${Math.floor(durationMins / 60)}h ${durationMins % 60}m${overnight ? ' (overnight)' : ''}`}
            </p>
            <p className="text-xs text-blue-500 mt-0.5">
              Live preview of the time span between Time Start and Time End across the selected dates.
            </p>
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Time Start <span className="text-red-500">*</span>
          </label>
          <input
            type="time"
            name="time_in"
            required
            value={timeIn}
            onChange={(e) => setTimeIn(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Time End <span className="text-red-500">*</span>
          </label>
          <input
            type="time"
            name="time_out"
            required
            value={timeOut}
            onChange={(e) => setTimeOut(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Estimated Travel Time (minutes)</label>
          <input type="number" name="travel_time_mins" min="0" className={inputCls} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Estimated Time Spent (minutes)</label>
          <input type="number" name="time_spent_mins" min="0" className={inputCls} />
        </div>
      </div>

      <SectionHeading title="Narrative" />
      <div className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Description</label>
          <Textarea name="description" className={inputCls} placeholder="What was done?" />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Findings / Notes</label>
          <Textarea name="findings" className={inputCls} placeholder="Outcome, notes, follow-ups…" />
        </div>
      </div>

      <SectionHeading title="Photo + Location" />
      <div className="space-y-4">
        <EagerUploader
          name="photo_url"
          folder="sa-other-activities"
          userId={userId}
          label="Photo (optional)"
          draftKey={draftKey('sa-other-activity', userId) + ':photos'}
          onStateChange={setPhotoState}
          onItemsChange={setItems}
        />
        <LocationCapture />
      </div>

      <div className="flex gap-3 pt-4 border-t border-gray-100">
        <button
          type="submit"
          disabled={busy || submitted || photoState.pending || photoState.hasUnsendableError}
          className={`px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
        >
          {photoState.pending ? 'Finishing photo upload…' : busy || submitted ? 'Submitting…' : 'Submit Activity'}
        </button>
        <Link
          href="/dashboard/reports/securityassistant/inspection/other"
          className={`px-4 py-2 text-sm text-gray-600 hover:text-gray-900 inline-flex items-center ${TAP_ALWAYS}`}
        >
          Cancel
        </Link>
      </div>
    </form>
    </>
  )
}
