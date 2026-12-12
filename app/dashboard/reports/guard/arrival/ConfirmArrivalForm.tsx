'use client'

// Guard verified self-file form for ONE open arrival obligation.
//
// Captures GPS (via LocationCapture's hidden lat/lng inputs) + an OPTIONAL
// photo (EagerUploader — uploaded browser-direct to the same `photos` bucket
// the daily soundoff uses, here under the `deployment-soundoffs` folder), then
// calls recordDeploymentSoundoff. When the caller IS the guard, that action
// auto-derives role='guard'/method='verified' — so we never send role/method.
// soundedOffAt is stamped at tap-time here (sent on both the online call and the
// offline-queue payload) so a queued replay records when the guard tapped, not
// when connectivity returned.
//
// GPS is REQUESTED (auto-capture) and strongly encouraged for a verified
// arrival, but NOT hard-blocking: the action accepts null lat/lng, so if GPS is
// unavailable the guard can still submit (with a visible warning on submit).
// Photo is optional throughout (no draftKey — one-shot confirmation form).
//
// RSC boundary: imports the server action directly; receives only plain data
// props from the server page.

import { useState } from 'react'
import LocationCapture from '@/components/reports/LocationCapture'
import EagerUploader from '@/components/reports/EagerUploader'
import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { alreadyRecordedMessage } from '@/lib/deployment-soundoff/already-recorded'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

type Props = {
  movementId: string
  detachmentName: string | null
  shiftLabel: string
  effectiveDate: string
  deadlineIso: string
  userId: string
}

export default function ConfirmArrivalForm({
  movementId,
  detachmentName,
  shiftLabel,
  effectiveDate,
  deadlineIso,
  userId,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  const startSubmitTelemetry = useSubmitTelemetry('guard-arrival')
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [error, setError] = useState<string | null>(null)
  const [noGpsNotice, setNoGpsNotice] = useState(false)
  const [gpsWarned, setGpsWarned] = useState(false)
  const [done, setDone] = useState(false)
  // The AO already had an arrival (e.g. a supervisor relayed it, or this page
  // was stale): nothing new was saved — say so rather than thank them twice.
  const [already, setAlready] = useState<string | null>(null)
  const [items, setItems] = useState<UploadItem[]>([])
  const [queued, setQueued] = useState(false)

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy || done || queued) return
    setError(null)

    const fd = new FormData(e.currentTarget)
    const latRaw = (fd.get('latitude') as string | null) || ''
    const lngRaw = (fd.get('longitude') as string | null) || ''
    const latitude = latRaw ? Number(latRaw) : null
    const longitude = lngRaw ? Number(lngRaw) : null
    // Soft gate on missing GPS (unchanged): first submit without coords warns.
    if ((latitude == null || longitude == null) && !gpsWarned) {
      setNoGpsNotice(true)
      setGpsWarned(true)
      return
    }
    // Online gate for a photo still uploading / errored is handled by the helper
    // (hasPendingUpload / hasUploadError); offline it stashes the blob instead.
    const photoUrl: string | null = photoState.urls[0] ?? null
    const soundedOffAt = new Date().toISOString()  // tap-time, sent on both paths (not reconnect-time)
    const clientSubmissionId = crypto.randomUUID()

    function buildQueueItem(): BuiltItem {
      const pending = items.filter((i) => i.status !== 'done' && i.file)
      return {
        formId: 'guard-arrival',
        userId,
        kind: 'object',
        payload: { movementId, latitude, longitude, soundedOffAt },
        doneUrls: photoUrl ? [{ field: 'photo_url', multiple: false, urls: [photoUrl] }] : [],
        pendingPhotos: pending.map((i) => ({
          field: 'photo_url', multiple: false, bucket: 'photos' as const,
          folder: 'deployment-soundoffs', name: (i.file as File).name, blob: i.file as File,
        })),
        label: `Arrival — ${detachmentName ?? 'post'}`,
      }
    }

    setBusy(true)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'guard-arrival',
        userId,
        clientSubmissionId,
        hasPendingUpload: photoState.pending,
        hasUploadError: photoState.hasError,
        hasUnsendablePhoto: photoState.hasUnsendableError,
        online: async () => {
          const result = await recordDeploymentSoundoff({
            movementId, latitude, longitude, photoUrl, soundedOffAt, clientSubmissionId,
            revalidate: false, // safeRefresh() below; a queued replay keeps the default
            signedOutThrows: true, // signed out: throw, so this form stays mounted (a returned error would not queue; #2053)
          })
          if ('error' in result && result.error) {
            serverError = true
            setError(result.error)
            return
          }
          if ('ok' in result && result.ok && result.data.alreadyRecorded) {
            setAlready(alreadyRecordedMessage(result.data.alreadyRecorded))
          } else {
            setDone(true)
          }
          void safeRefresh() // online — moves this obligation to "Recently confirmed"
          return { saved: true }
        },
        buildQueueItem,
      })
      if (res.blocked) {
        submit.set('blocked')
        setError('Your photo is still uploading or failed — wait or remove it, then tap Confirm.')
        return
      }
      if (res.queued) { submit.set('queued'); setQueued(true) }
      else if (serverError) submit.set('error')
    } catch (err) {
      submit.set('error')
      setError(offlineSaveErrorMessage(err))
    } finally {
      setBusy(false)
      submit.flush()
    }
  }

  if (already) {
    return (
      <div role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-blue-800">
        <span className="font-medium">✓ {already}</span> Nothing new was sent.
      </div>
    )
  }

  if (done) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 px-3 py-2.5 text-sm text-green-800">
        <span className="font-medium">✓ Arrival confirmed.</span> Thank you — your
        supervisor has been notified.
      </div>
    )
  }

  if (queued) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 px-3 py-2.5 text-sm text-green-800">
        <span className="font-medium">✓ Saved on this phone.</span> Your arrival will
        send automatically when you&apos;re back online.
      </div>
    )
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 pb-24 md:pb-0">
      <p className="text-xs text-gray-500">
        Confirming arrival at{' '}
        <span className="font-medium text-gray-700">{detachmentName ?? 'your post'}</span>{' '}
        ({shiftLabel}, {effectiveDate}). Deadline:{' '}
        <span className="font-medium text-gray-700"><PhtDateTime value={deadlineIso} preset="medium" /></span>.
      </p>

      {/* GPS — auto-captured, encouraged for a verified arrival, not hard-required. */}
      <LocationCapture required={false} />

      {noGpsNotice && (
        <p role="alert" className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
          No location captured. Tap{' '}
          <span className="font-medium">Capture Location</span> above for a
          GPS-verified arrival, or tap <span className="font-medium">Confirm Arrival</span>{' '}
          again to record without GPS.
        </p>
      )}

      {/* Optional photo — uploaded eagerly before submit. */}
      <EagerUploader
        name="photo_url"
        folder="deployment-soundoffs"
        userId={userId}
        sourceFieldName="photo_source"
        label="Photo on post (optional)"
        onStateChange={setPhotoState}
        onItemsChange={setItems}
      />

      {error && (
        <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {error}
        </p>
      )}

      <div className="sticky bottom-0 z-30 -mx-4 mt-0 border-t border-gray-200 bg-white/90 px-4 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none">
        <button
          type="submit"
          disabled={busy || photoState.pending || photoState.hasUnsendableError}
          className={`w-full py-2.5 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 ${TAP_ALWAYS}`}
        >
          {photoState.pending ? 'Finishing photo upload…' : busy ? 'Confirming…' : 'Confirm Arrival'}
        </button>
      </div>
    </form>
  )
}
