'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import EagerUploader from '@/components/reports/EagerUploader'
import { submitAugmentationReport } from '../../actions'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { Textarea } from '@/components/ui/textarea'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'
import DuplicateAugmentationWarning from '@/components/augmentation/DuplicateAugmentationWarning'
import { PORTAL_BASE, portalScopeFormEntries, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { shellFreshNote, useShellFreshToday } from '@/lib/datetime/use-shell-fresh-today'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

export default function AugmentationForm({
  detachmentId, detachmentName, userId, defaultReportDate, defaultEndDate, defaultsToToday, serverNowMs, scope = {},
}: {
  detachmentId: string
  detachmentName: string
  userId: string
  // Server-computed (page.tsx falls back to todayPHT() when the "file another
  // for this site" quick-repeat prefill is absent). Never derive "today" here
  // — a skewed guard phone reading todayPHT() client-side could disagree with
  // the server HTML and fail hydration.
  defaultReportDate: string
  defaultEndDate?: string
  /** True when `defaultReportDate` is just the server's today (no quick-repeat prefill). Only then may a shell saved offline
   *  have its start date corrected from the phone's clock (useShellFreshToday); a prefilled date is never touched. */
  defaultsToToday: boolean
  /** The server render's clock (getRequestNow()). */
  serverNowMs: number
  /** The portal scope from this page's URL. Rides along in the POST body so
   *  the redirect can put it back — see portalScopeFormEntries. */
  scope?: Record<string, string | undefined>
}) {
  const router = useRouter()
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const startSubmitTelemetry = useSubmitTelemetry('augmentation')
  const [queued, setQueued] = useState(false)

  const initialReportDate = defaultReportDate
  const [reportDate, setReportDate] = useState(initialReportDate)
  const [endDate, setEndDate] = useState(defaultEndDate || initialReportDate)
  // A shell saved offline carries the day it was rendered: until a date is touched, the start (and an end that follows it)
  // takes the day the phone says it is, flagged. A touched field is never moved.
  const fresh = useShellFreshToday({ serverToday: defaultReportDate, serverNowMs: defaultsToToday ? serverNowMs : null })
  const [reportDateTouched, setReportDateTouched] = useState(false)
  const reportDateTouchedRef = useRef(false)
  const endDateTouchedRef = useRef(false)
  useEffect(() => {
    // Once the start date is the supervisor's, nothing follows the clock any more (the end date was synced to it by hand).
    if (!defaultsToToday || reportDateTouchedRef.current) return
    setReportDate(fresh.today)
    if (!endDateTouchedRef.current) setEndDate((prev) => (!defaultEndDate || prev < fresh.today ? fresh.today : prev))
  }, [defaultsToToday, defaultEndDate, fresh.today])
  const [augmentingGuardId, setAugmentingGuardId] = useState<string | null>(null)

  // report_kind toggle — 'augmentation' (default) shows the guard pickers as
  // before; 'temporary_reduction' has no guard (augmenting_guard_id is
  // nullable in the DB) and instead asks how many posts to reduce.
  const [reportKind, setReportKind] = useState<'augmentation' | 'temporary_reduction'>('augmentation')
  const [guardsCount, setGuardsCount] = useState('1')

  function handleReportKindChange(kind: 'augmentation' | 'temporary_reduction') {
    setReportKind(kind)
    if (kind === 'temporary_reduction') {
      // Unmounting EmployeePicker below drops its hidden input from the
      // FormData entirely (submits as absent/empty) — clear local state too
      // so the (now-hidden) DuplicateAugmentationWarning can't fire.
      setAugmentingGuardId(null)
    }
  }

  function handleReportDateChange(v: string) {
    reportDateTouchedRef.current = true
    setReportDateTouched(true)
    setReportDate(v)
    // Single-day augmentation is the zero-click default: keep endDate pinned
    // to reportDate unless the user has deliberately pushed it further out.
    setEndDate((prev) => (!prev || prev < v ? v : prev))
  }

  function buildQueueItem(fd: FormData): BuiltItem {
    const done = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pending = items.filter((i) => i.status !== 'done' && i.file)
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_urls') continue
      if (typeof v === 'string') entries.push([k, v])
    }
    return {
      formId: 'augmentation',
      userId,
      kind: 'formdata',
      payload: entries,
      doneUrls: done.length ? [{ field: 'photo_urls', multiple: true, urls: done }] : [],
      pendingPhotos: pending.map((i) => ({
        field: 'photo_urls',
        multiple: true,
        bucket: 'photos' as const,
        folder: 'daily-reports',
        name: (i.file as File).name,
        blob: i.file as File,
      })),
      label: 'Augmentation report',
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    setError(null)
    if (reportKind === 'augmentation' && !augmentingGuardId) {
      setError('Select an augmenting guard.')
      return
    }
    if (reportKind === 'temporary_reduction') {
      const gc = Number(guardsCount)
      if (!Number.isFinite(gc) || gc < 1) {
        setError('Enter how many posts to reduce (at least 1).')
        return
      }
    }
    const fd = new FormData(e.currentTarget)
    fd.set('detachmentId', detachmentId)
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)
    setBusy(true)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'augmentation',
        userId,
        clientSubmissionId,
        hasPendingUpload: photoState.pending,
        hasUploadError: photoState.hasError,
        hasUnsendablePhoto: photoState.hasUnsendableError,
        online: async () => {
          const r = await submitAugmentationReport(fd)
          if (r && !r.ok) { serverError = true; setError(r.error ?? 'Failed') }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) { submit.set('blocked'); setError('Finish or remove the photo first, then submit.'); return }
      if (res.queued) { submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        router.push(portalScopeHref(`${PORTAL_BASE}/daily-reports`, scope, {
          det: detachmentId,
          filed: '1',
          start: reportDate,
          end: endDate,
        }))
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
      <div className="max-w-2xl mx-auto px-6 py-6">
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <p className="font-medium">✓ Saved on this phone.</p>
          <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
        </div>
      </div>
    )
  }

  return (
    <form onSubmit={handleSubmit} className="max-w-2xl mx-auto px-6 py-6 space-y-4">
      <h2 className="text-lg font-semibold text-gray-900">
        New Augmentation Report — <span className="text-gray-500">{detachmentName}</span>
      </h2>

      <input type="hidden" name="report_kind" value={reportKind} />
      {/* Portal scope, carried through the POST so the redirect lands with the
          header's filters intact. The offline queue serialises this FormData
          verbatim (buildQueueItem), so it survives a replay too. */}
      {portalScopeFormEntries(scope).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <div className="block text-sm">
        <span className="text-gray-700 block mb-1">Report type</span>
        <div role="radiogroup" aria-label="Report type" className="flex rounded-lg border border-gray-300 overflow-hidden">
          <button
            type="button"
            role="radio"
            aria-checked={reportKind === 'augmentation'}
            onClick={() => handleReportKindChange('augmentation')}
            className={`flex-1 px-3 py-2 text-sm font-medium transition-colors ${TAP_ALWAYS} ${
              reportKind === 'augmentation' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'
            }`}
          >
            Augmentation
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={reportKind === 'temporary_reduction'}
            onClick={() => handleReportKindChange('temporary_reduction')}
            className={`flex-1 px-3 py-2 text-sm font-medium border-l border-gray-300 transition-colors ${TAP_ALWAYS} ${
              reportKind === 'temporary_reduction' ? 'bg-orange-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'
            }`}
          >
            Temporary reduction
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">
          <span className="text-gray-700">Start date</span>
          <input
            type="date" name="reportDate" required
            value={reportDate}
            onChange={(e) => handleReportDateChange(e.target.value)}
            className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
          {defaultsToToday && shellFreshNote(fresh) && !reportDateTouched && (
            <span id="report_date_device_note" className="mt-1 block text-xs text-amber-700">{shellFreshNote(fresh)}</span>
          )}
        </label>
        <label className="text-sm">
          <span className="text-gray-700">End date</span>
          <input
            type="date" name="endDate" required
            min={reportDate}
            value={endDate}
            onChange={(e) => { endDateTouchedRef.current = true; setEndDate(e.target.value) }}
            className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
          <span className="mt-1 block text-xs text-gray-400">Same-day augmentation? Leave this matching the start date.</span>
        </label>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">
          <span className="text-gray-700">Shift</span>
          <select name="shift" defaultValue="day" className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_SELECT_ALWAYS}`}>
            <option value="day">Day</option>
            <option value="night">Night</option>
          </select>
        </label>
        <label className="text-sm">
          <span className="text-gray-700">Hours per day</span>
          <input type="number" name="hours" step="0.25" min="0.25" max="24" inputMode="decimal" placeholder="12" className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`} />
        </label>
      </div>

      {reportKind === 'augmentation' ? (
        <>
          <div className="block text-sm">
            <span className="text-gray-700 block mb-1">Augmenting guard <span className="text-red-500">*</span></span>
            <EmployeePicker
              name="augmentingGuardId"
              required
              placeholder="Search augmenting guard…"
              searchOpts={{ statusIn: EMPLOYEE_ASSIGNABLE_STATUSES }}
              // Opt in: this page lives under supervisors-portal, and
              // getTrainingWarningsForGuards requires ADMIN `deployment` view
              // access — for a supervisor caller it returns `{ error }` and
              // the badge silently never appears (advisory no-op, not a crash).
              showTrainingBadge
              onChange={(emp) => setAugmentingGuardId(emp?.id ?? null)}
              inlineResults
            />
          </div>

          <div className="block text-sm">
            <span className="text-gray-700 block mb-1">Guard being covered (optional — leave blank for unmanned post)</span>
            <EmployeePicker
              name="coveredGuardId"
              placeholder="Search guard being covered…"
              searchOpts={{ detachmentId }}
              inlineResults
            />
          </div>

          <DuplicateAugmentationWarning
            augmentingGuardId={augmentingGuardId}
            detachmentId={detachmentId}
            startDate={reportDate}
            endDate={endDate}
          />
        </>
      ) : (
        <label className="block text-sm">
          <span className="text-gray-700">Posts to reduce <span className="text-red-500">*</span></span>
          <input
            type="number" name="guards_count" min="1" step="1" required inputMode="numeric"
            value={guardsCount}
            onChange={(e) => setGuardsCount(e.target.value)}
            className={`mt-1 block w-full max-w-[140px] rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
          <span className="mt-1 block text-xs text-gray-400">How many posts at this site are being temporarily reduced.</span>
        </label>
      )}

      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">
          <span className="text-gray-700">Tenant (who requested the guard)</span>
          <input
            type="text" name="tenantName" maxLength={120}
            placeholder="e.g. BDO"
            className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
        </label>
        <label className="text-sm">
          <span className="text-gray-700">JRF signed date</span>
          <input
            type="date" name="jrfSignedOn"
            className={`mt-1 block w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
          />
          <span className="mt-1 block text-xs text-gray-400">Leave blank if this site doesn&apos;t use Job Request Forms.</span>
        </label>
      </div>

      <label className="block text-sm">
        <span className="text-gray-700">Reason</span>
        <Textarea name="reason" required className="mt-1 block w-full rounded" />
      </label>

      <EagerUploader
        name="photo_urls" multiple
        folder="daily-reports" userId={userId}
        accept="image/*" capture={undefined}
        label="Photos (optional)"
        onStateChange={setPhotoState}
        onItemsChange={setItems}
      />

      {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{error}</div>}

      <div className="flex justify-end">
        <button type="submit" disabled={busy || photoState.pending || photoState.hasUnsendableError} className={`text-sm px-4 py-1.5 rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
          {photoState.pending ? 'Finishing photo upload…' : busy ? 'Submitting…' : 'Submit report'}
        </button>
      </div>
    </form>
  )
}
