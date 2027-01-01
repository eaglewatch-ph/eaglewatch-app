'use client'

import { useState, useRef, useEffect, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import LocationCapture from '@/components/reports/LocationCapture'
import EagerUploader from '@/components/reports/EagerUploader'
import { useIsSuperAdmin } from '@/lib/use-is-super-admin'
import { submitSASoundoff, checkCurrentDutyInspections, deleteSASoundoff } from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isOnline, useOnlineStatus } from '@/lib/offline/use-online-status'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import { idbGetAll } from '@/lib/offline/idb'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import type { OpenSaStart } from '../open-start'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { INSPECTION_DETAIL_BASE } from '@/lib/soundoff/soundoff-inspection-routes'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

type SubmitSAResult = {
  error?: string
  duplicate?: { id: string; type: string; shift: string | null; submitted_at: string }
  open_session?: { id: string; submitted_at: string; shift: string | null }
  already_ended?: { id: string; submitted_at: string; shift: string | null }
  // Day-off blocked because a duty is still open (mirrors guard-side #578).
  day_off_open_duty?: { id: string; submitted_at: string; shift: string | null }
  // Start filed minutes after the previous End — confirm before splitting the day.
  quick_restart?: { id: string; submitted_at: string; shift: string | null; minutes: number }
  // The server cannot tell whether this End is the open duty's: ask, then resubmit naming that Start.
  confirm_start?: { id: string; submitted_at: string }
}

const TYPES = [
  { value: 'start',   label: 'Start of Duty' },
  { value: 'end',     label: 'End of Duty' },
  { value: 'day_off', label: 'Day-Off' },
]

export default function NewSASoundoffForm({ cities, userId, openDuty = null }: { cities: string[]; userId: string; openDuty?: OpenSaStart | null }) {
  const router = useRouter()
  const [state, setState] = useState<SubmitSAResult>({})
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const [type, setType] = useState('')
  // False on a page opened offline: an old cached copy whose openDuty may be long closed, so its End names no Start.
  const [liveRender] = useState(isOnline)
  const [isDeleting, startDeleteTransition] = useTransition()
  // "Delete & refile" confirm: the target id is captured at click time and kept in
  // its own state, `open` is driven separately. Cancel only closes the dialog —
  // the form's typed values live in this component's own state and are untouched.
  const [deleteDupId, setDeleteDupId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[]; compressing?: boolean }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])

  // ?end_for={start_id} arrives from the open-session banner — pre-select End
  // so the SA can close the dangling Start without manual radio-button toggling.
  const searchParams = useSearchParams()
  const endForId = searchParams?.get('end_for')
  useEffect(() => {
    if (endForId && !type) {
      selectEnd()
    }
  }, [endForId, type])
  const [selectedCities, setSelectedCities] = useState<Set<string>>(new Set())
  const [citySearch, setCitySearch] = useState('')
  const [otherEnabled, setOtherEnabled] = useState(false)
  const [otherCity, setOtherCity] = useState('')

  // Draft auto-save (PWA PR4) — controlled path. Only `otherCity` is a
  // free-text draftable field. `type` and `otherEnabled` are gating scalars
  // that must be restored to re-show the conditional `otherCity` input.
  // Draft cleared by FlashToast on ?flash=sa_soundoff_submitted landing.
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { type, otherEnabled, otherCity },
    { storageKey: draftKey('sa-soundoff', userId) },
  )
  useEffect(() => {
    if (!restored) return
    if (restored.type === 'start' || restored.type === 'end' || restored.type === 'day_off') {
      setType(restored.type)
      const radio = document.querySelector<HTMLInputElement>(
        `input[name="entry_type"][value="${restored.type}"]`
      )
      if (radio) radio.checked = true
    }
    if (typeof restored.otherEnabled === 'boolean') setOtherEnabled(restored.otherEnabled)
    if (typeof restored.otherCity === 'string') setOtherCity(restored.otherCity)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setType('')
    confirmedStartRef.current = null
    setOtherEnabled(false)
    setOtherCity('')
    setDraftDismissed(true)
  }

  const [validationError, setValidationError] = useState<string | null>(null)
  const [showNoInspectionAlert, setShowNoInspectionAlert] = useState(false)
  const [isCheckingInspections, setIsCheckingInspections] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const skipInspectionCheckRef = useRef(false)
  // Set by "Start a new duty anyway" on the quick-restart panel; read once.
  const confirmQuickRestartRef = useRef(false)
  // The SA's "yes" to confirm_start. Void once the type changes or a live render shows another open Start than it did then.
  const liveStartId = liveRender ? (openDuty?.id ?? null) : null
  const confirmedStartRef = useRef<{ id: string; seen: string | null } | null>(null)
  const isSuperAdmin = useIsSuperAdmin()
  const online = useOnlineStatus()
  const startSubmitTelemetry = useSubmitTelemetry('sa-soundoff')
  const [cachedCities, setCachedCities] = useState<string[]>([])
  useEffect(() => {
    // Load the IDB detachment cache and derive distinct cities whenever the baked
    // list is empty OR we're offline (cold-open with a possibly-stale baked list).
    if (cities.length > 0 && online) return
    let alive = true
    idbGetAll<{ city: string | null }>('detachments').then((rows) => {
      if (!alive) return
      const distinct = [...new Set(rows.map((r) => r.city).filter((c): c is string => !!c && c.trim() !== ''))].sort()
      setCachedCities(distinct)
    })
    return () => {
      alive = false
    }
  }, [cities.length, online])
  // Offline → prefer the IDB-derived list; online with a baked list → trust it.
  const cityPool = (!online || cities.length === 0) && cachedCities.length > 0 ? cachedCities : cities

  const isDayOff = type === 'day_off'
  const requirePhoto = type === 'start' || type === 'end'

  function selectEnd() {
    setType('end')
    const radio = document.querySelector<HTMLInputElement>('input[name="entry_type"][value="end"]')
    if (radio) radio.checked = true
  }

  function toggleCity(city: string) {
    setSelectedCities((prev) => {
      const next = new Set(prev)
      if (next.has(city)) next.delete(city)
      else next.add(city)
      return next
    })
  }

  // #2186: with no signal a picked photo that has no finished upload yet (still uploading, or errored for a connection reason)
  // rides the offline queue as a Blob and uploads on reconnect. Needs a photo whose upload actually started (never one still
  // compressing, nor while a pick is being compressed: its File is the uncompressed original, which replay could reject as too large), and no permanent refusal.
  function photoRidesQueue(onlineNow: boolean): boolean {
    return !onlineNow && !photoState.hasUnsendableError
      && items.some((i) => i.status !== 'done' && i.file)
      && !items.some((i) => i.status === 'compressing')
      && !photoState.compressing   // PhotoInput's select-time compression has no item yet: a replacement photo B would be dropped when A queues
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return

    if (!isDayOff) {
      // Validate GPS (super admin bypasses — Chrome on the admin's desktop
      // often fails to deliver coords even with permission granted).
      const lat = (e.currentTarget.elements.namedItem('latitude') as HTMLInputElement)?.value
      if (!lat && !isSuperAdmin) {
        setValidationError('GPS location is required. Please allow location access and try again.')
        return
      }

      // Validate photo for start/end (via EagerUploader state)
      if (requirePhoto) {
        const ridesQueue = photoRidesQueue(isOnline())
        if (photoState.pending && !ridesQueue) {
          setValidationError('Your photo is still uploading — wait, then tap Submit.')
          return
        }
        if ((photoState.hasError || photoState.urls.length === 0) && !ridesQueue) {
          setValidationError('A photo on duty is required. Add a photo and let it finish uploading.')
          return
        }
      }
    }

    // Check inspections before submitting End of Duty — ONLY when online.
    // Offline, skip the round-trip and fall through to enqueue.
    if (isOnline() && type === 'end' && !skipInspectionCheckRef.current) {
      setIsCheckingInspections(true)
      let count = 0
      try {
        count = await checkCurrentDutyInspections()
      } catch (err) {
        // Don't let a server-action throw bubble unhandled — that's what
        // produces the generic "Application error" client-side exception
        // page. Treat as zero inspections so the user can confirm and
        // proceed; the actual submission still goes through the action.
        console.error('checkCurrentDutyInspections failed', err)
        count = 0
      } finally {
        setIsCheckingInspections(false)
      }
      if (count === 0) {
        setShowNoInspectionAlert(true)
      } else {
        skipInspectionCheckRef.current = true
        formRef.current?.requestSubmit()
      }
      return
    }

    // All checks passed — intercept and dispatch through offline-aware helper
    // so the server action receives the eager-uploaded URL (not a raw File).
    skipInspectionCheckRef.current = false
    setValidationError(null)
    setState({})
    const fd = new FormData(e.currentTarget)
    if (!isDayOff && photoState.urls[0]) fd.set('photo_url', photoState.urls[0])
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)
    if (confirmQuickRestartRef.current) fd.set('confirm_quick_restart', '1')
    confirmQuickRestartRef.current = false
    const confirmed = confirmedStartRef.current
    if (type === 'end' && confirmed && confirmed.seen === liveStartId) fd.set('expected_start_id', confirmed.id)

    function buildQueueItem(): BuiltItem {
      const done = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
      const pending = items.filter((i) => i.status !== 'done' && i.file)
      const entries: Array<[string, string]> = []
      for (const [k, v] of fd.entries()) {
        if (k === 'photo_url') continue
        if (typeof v === 'string') entries.push([k, v])
      }
      return {
        formId: 'sa-soundoff',
        userId,
        kind: 'formdata',
        payload: entries,
        doneUrls: !isDayOff && done.length ? [{ field: 'photo_url', multiple: false, urls: done }] : [],
        pendingPhotos: !isDayOff
          ? pending.map((i) => ({
              field: 'photo_url',
              multiple: false,
              bucket: 'photos' as const,
              folder: 'sa-soundoffs',
              name: (i.file as File).name,
              blob: i.file as File,
            }))
          : [],
        label: 'SA sound-off',
      }
    }

    setBusy(true)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'sa-soundoff',
        userId,
        clientSubmissionId,
        hasPendingUpload: !isDayOff && photoState.pending,
        hasUploadError: !isDayOff && photoState.hasError,
        hasUnsendablePhoto: !isDayOff && photoState.hasUnsendableError,
        online: async () => {
          const r = await submitSASoundoff({}, fd)
          // Route duplicate/open_session/already_ended/day_off_open_duty/error
          // into the existing state-driven UI
          if (r?.error || r?.duplicate || r?.open_session || r?.already_ended || r?.day_off_open_duty || r?.quick_restart) {
            serverError = true
            setState(r)
          }
        },
        buildQueueItem,
      })
      if (res.blocked) {
        submit.set('blocked')
        setValidationError('Your photo is still uploading or failed — wait or remove it, then submit.')
        return
      }
      if (res.queued) { submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err) {
      if (isNextRedirect(err)) {
        router.push('/dashboard/reports/securityassistant/soundoff?flash=sa_soundoff_submitted')
        return
      }
      submit.set('error')
      setValidationError(offlineSaveErrorMessage(err))
    } finally {
      setBusy(false)
      submit.flush()
    }
  }

  function runDeleteDuplicate() {
    const id = deleteDupId
    if (!id) return
    startDeleteTransition(async () => {
      try {
        // deleteSASoundoff only ever ends in a redirect (success, or the payroll
        // refusal), so the happy path arrives here as a NEXT_REDIRECT rejection.
        await deleteSASoundoff(id, '/dashboard/reports/securityassistant/soundoff/new?flash=deleted')
      } catch (e) {
        // Navigation is already under way (the destination shows its own flash): no toast.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'sa-soundoff:delete-duplicate')
        // Fixed wording, never the caught text (a production-redacted server throw reads the same: it may have
        // thrown after the write). The delete may have landed, and the warning is local state a refresh cannot
        // repaint: drop it (keeping the typed values) so the next submit re-runs the server's duplicate check.
        setState((s) => ({ ...s, duplicate: undefined }))
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
      } finally {
        // Closed even after a redirect: the destination is this same route, so the
        // form can stay mounted and a still-open, still-pending modal would trap the SA.
        setDeleteOpen(false)
      }
    })
  }

  function handleConfirmNoInspection() {
    setShowNoInspectionAlert(false)
    skipInspectionCheckRef.current = true
    formRef.current?.requestSubmit()
  }

  if (queued) {
    return (
      <div className="p-6 max-w-md">
        <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <p className="font-medium">✓ Saved on this phone.</p>
          <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="p-6 max-w-md">
      <h1 className="text-xl font-bold text-gray-900 mb-1">SA Sound-off</h1>
      <p className="text-sm text-gray-500 mb-6">Record your attendance status.</p>

      {restoredAt !== null && !draftDismissed && (
        <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
      )}

      {openDuty && type !== 'end' && type !== 'day_off' && !state?.open_session && !state?.day_off_open_duty && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2 mb-5">
          <p className="font-semibold">⏱ You have an open duty.</p>
          <p className="text-amber-800">
            Started <PhtDateTime value={new Date(openDuty.submitted_at)} preset="medium" />
            {openDuty.shift ? ` (${openDuty.shift})` : ''} — don&apos;t forget to file End of Duty.
            Open duties count 0 payroll hours until closed.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={selectEnd}
              className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
            >
              File End of Duty →
            </button>
            <Link
              href={`/dashboard/reports/securityassistant/soundoff/${openDuty.id}/edit`}
              className={cn('inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700', TAP_ALWAYS)}
            >
              Edit the open Start →
            </Link>
          </div>
        </div>
      )}

      <form ref={formRef} onSubmit={handleSubmit} className="space-y-5">

        {/* Type */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Type <span className="text-red-500">*</span>
          </label>
          <div className="flex flex-col gap-2">
            {TYPES.map((opt) => (
              <label key={opt.value}
                className="flex items-center gap-3 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                {/* tap-ok: the wrapping label is the real target — px-4 py-3 +
                    text-sm line-height already reaches 44px, matching the file's
                    own "already 44-48px, but only by arithmetic" precedent below */}
                <input
                  type="radio"
                  name="entry_type"
                  value={opt.value}
                  required
                  className="text-blue-600"
                  onChange={() => { setType(opt.value); setValidationError(null); confirmedStartRef.current = null }}
                />
                <span className="text-sm font-medium text-gray-700">{opt.label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* The Start this End was filed against, kept in the offline queue payload: it proves which duty a queued End closes (#761). */}
        {type === 'end' && openDuty && liveRender && <input type="hidden" name="expected_start_id" value={openDuty.id} />}

        {isDayOff && openDuty && !state?.day_off_open_duty && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <p className="font-semibold">⚠ Heads up — you still have an open duty.</p>
            <p className="text-amber-800 mt-1">
              A Day-Off can&apos;t be filed while a duty is open. File End of Duty for the session started{' '}
              <PhtDateTime value={new Date(openDuty.submitted_at)} preset="medium" /> first.
            </p>
          </div>
        )}

        {/* Shift — hide for Day-Off */}
        {!isDayOff && (
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Shift <span className="text-red-500">*</span>
            </label>
            <div className="grid grid-cols-2 gap-3">
              {[
                { value: 'DS', label: 'Day Shift (DS)' },
                { value: 'NS', label: 'Night Shift (NS)' },
              ].map((opt) => (
                <label key={opt.value}
                  className="flex items-center gap-2 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                  {/* tap-ok: the wrapping label is the real target — px-4 py-3
                      already reaches 44px, mirrors the Type row above */}
                  <input type="radio" name="shift" value={opt.value} required={!isDayOff}
                    className="text-blue-600" />
                  <span className="text-sm font-medium text-gray-700">{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        {/* City — multi-select from detachments, hide for Day-Off */}
        {!isDayOff && (
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-sm font-medium text-gray-700">
                City <span className="text-red-500">*</span>
              </label>
              {(() => {
                const total = selectedCities.size + (otherEnabled && otherCity.trim() ? 1 : 0)
                return total > 0 ? (
                  <span className="text-xs text-blue-600 font-medium">
                    {total} selected
                  </span>
                ) : null
              })()}
            </div>

            {/* Hidden inputs — one per selected city, read by server action.
                The custom "Other" value, if any, is submitted alongside. */}
            {[...selectedCities].map((city) => (
              <input key={city} type="hidden" name="cities" value={city} />
            ))}
            {otherEnabled && otherCity.trim() && (
              <input type="hidden" name="cities" value={otherCity.trim()} />
            )}

            <div className="border border-gray-300 rounded-xl overflow-hidden">
              {/* Search box */}
              <div className="relative border-b border-gray-200">
                <svg
                  className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
                  fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
                </svg>
                <input
                  type="text"
                  enterKeyHint="search"
                  value={citySearch}
                  onChange={(e) => setCitySearch(e.target.value)}
                  placeholder="Search city…"
                  className={cn('w-full pl-9 pr-9 py-2.5 text-base focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
                />
                {citySearch && (
                  <button
                    type="button"
                    onClick={() => setCitySearch('')}
                    className={cn('absolute right-2 top-1/2 -translate-y-1/2 flex items-center justify-center text-gray-400 hover:text-gray-600', TAP_ICON_ALWAYS)}
                    aria-label="Clear search"
                  >
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>

              <div className="max-h-52 overflow-y-auto divide-y divide-gray-100">
                {(() => {
                  const q = citySearch.trim().toLowerCase()
                  const filtered = q ? cityPool.filter((c) => c.toLowerCase().includes(q)) : cityPool
                  if (filtered.length === 0) {
                    return (
                      <p className="px-4 py-3 text-sm text-gray-400">No matching cities.</p>
                    )
                  }
                  return filtered.map((city) => {
                    const checked = selectedCities.has(city)
                    return (
                      <label
                        key={city}
                        className={`flex items-center gap-3 px-4 py-3 cursor-pointer transition-colors ${
                          checked ? 'bg-blue-50' : 'hover:bg-gray-50'
                        }`}
                      >
                        {/* tap-ok: the wrapping label is the real target — bumped to
                            py-3 (was py-2.5, ~40px) to clear 44px */}
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCity(city)}
                          className="w-4 h-4 text-blue-600 rounded border-gray-300"
                        />
                        <span className={`text-sm ${checked ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                          {city}
                        </span>
                        {checked && (
                          <svg className="ml-auto w-4 h-4 text-blue-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </label>
                    )
                  })
                })()}
              </div>

              {/* Other (specify) */}
              <div className={`border-t border-gray-200 ${otherEnabled ? 'bg-blue-50' : ''}`}>
                <label className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-gray-50">
                  {/* tap-ok: the wrapping label is the real target — bumped to
                      py-3 (was py-2.5, ~40px) to clear 44px */}
                  <input
                    type="checkbox"
                    checked={otherEnabled}
                    onChange={(e) => {
                      setOtherEnabled(e.target.checked)
                      if (!e.target.checked) setOtherCity('')
                    }}
                    className="w-4 h-4 text-blue-600 rounded border-gray-300"
                  />
                  <span className={`text-sm ${otherEnabled ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                    Other (specify)
                  </span>
                </label>
                {otherEnabled && (
                  <div className="px-4 pb-3">
                    <input
                      type="text"
                      value={otherCity}
                      onChange={(e) => setOtherCity(e.target.value)}
                      placeholder="Type city name…"
                      autoComplete="off"
                      className={cn('w-full text-base border border-gray-300 rounded-md px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* GPS — required for all non-day-off */}
        {!isDayOff && (
          <div data-gps-section>
            <LocationCapture required />
          </div>
        )}

        {/* Photo — required for Start/End, hidden for Day-Off */}
        {!isDayOff && (
          <EagerUploader
            name="photo_url"
            folder="sa-soundoffs"
            userId={userId}
            label="Photo on Duty"
            required
            sourceFieldName="photo_source"
            draftKey={draftKey('sa-soundoff', userId) + ':photos'}
            onStateChange={setPhotoState}
            onItemsChange={setItems}
          />
        )}

        {state?.open_session && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
            <p className="font-semibold">⚠ You still have an open Start of Duty.</p>
            <p className="text-amber-800">
              Filed <PhtDateTime value={new Date(state.open_session.submitted_at)} preset="medium" />
              {state.open_session.shift ? ` (${state.open_session.shift})` : ''}.
              File End of Duty for that session before starting a new one.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/new?end_for=${state.open_session.id}`}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                End previous session →
              </Link>
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${state.open_session.id}/edit`}
                className={cn('inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700', TAP_ALWAYS)}
              >
                Edit the open Start →
              </Link>
            </div>
          </div>
        )}

        {type === 'start' && state?.quick_restart && (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
            <p className="font-semibold">
              ⚠ Start a new duty {state.quick_restart.minutes <= 1 ? 'a minute' : `${state.quick_restart.minutes} minutes`} after ending one?
            </p>
            <p className="text-amber-800">
              You filed End of Duty at <PhtDateTime value={new Date(state.quick_restart.submitted_at)} preset="medium" />
              {state.quick_restart.shift ? ` (${state.quick_restart.shift})` : ''}. Starting again now splits your day into two duties.
              To file an inspection you don&apos;t need a new duty — open the inspection form instead.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <Link
                href={`${INSPECTION_DETAIL_BASE.mcdo}/new`}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                McDonald&apos;s inspection →
              </Link>
              <Link
                href={`${INSPECTION_DETAIL_BASE.planet_sports}/new`}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                Planet Sports inspection →
              </Link>
              <button
                type="button"
                onClick={() => {
                  confirmQuickRestartRef.current = true
                  formRef.current?.requestSubmit()
                }}
                className={cn('inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700', TAP_ALWAYS)}
              >
                Start a new duty anyway
              </button>
            </div>
          </div>
        )}

        {type === 'end' && state?.confirm_start && (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
            <p className="font-semibold">
              Your duty that started on <PhtDateTime value={new Date(state.confirm_start.submitted_at)} preset="medium" /> is still open. Is this its End of Duty?
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <button
                type="button"
                onClick={() => {
                  confirmedStartRef.current = { id: state.confirm_start!.id, seen: liveStartId }
                  skipInspectionCheckRef.current = true // asked already, on the submit that raised this question
                  formRef.current?.requestSubmit()
                }}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                Yes, file it
              </button>
              <button
                type="button"
                onClick={() => setState({})}
                className={cn('inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700', TAP_ALWAYS)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {type === 'day_off' && state?.day_off_open_duty && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
            <p className="font-semibold">⚠ You can&apos;t file a Day-Off while a duty is open.</p>
            <p className="text-amber-800">
              You started duty <PhtDateTime value={new Date(state.day_off_open_duty.submitted_at)} preset="medium" />
              {state.day_off_open_duty.shift ? ` (${state.day_off_open_duty.shift})` : ''} and haven&apos;t filed End of Duty.
              End that duty first. If today is really your day off, edit or delete the open Start instead.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <button
                type="button"
                onClick={selectEnd}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                File End of Duty →
              </button>
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${state.day_off_open_duty.id}/edit`}
                className={cn('inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700', TAP_ALWAYS)}
              >
                Edit the open Start →
              </Link>
            </div>
          </div>
        )}

        {state?.already_ended && (
          <div className="rounded-lg border border-green-300 bg-green-50 px-4 py-3 text-sm text-green-900 space-y-2">
            <p className="font-semibold">✓ Your duty is already closed.</p>
            <p className="text-green-800">
              You filed End of Duty at{' '}
              <PhtDateTime value={new Date(state.already_ended.submitted_at)} preset="medium" />
              {state.already_ended.shift ? ` (${state.already_ended.shift})` : ''}.
              No need to file again. If you&apos;re starting a new shift, file a Start of Duty first.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${state.already_ended.id}`}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-green-700 hover:bg-green-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                View my End of Duty →
              </Link>
            </div>
          </div>
        )}

        {state?.duplicate && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
            <p className="font-semibold">You already filed a sound-off for this today.</p>
            <p className="text-amber-800">
              Same type ({state.duplicate.type.replace('_', ' ')}
              {state.duplicate.shift ? `, ${state.duplicate.shift}` : ''}) was submitted at{' '}
              <PhtDateTime value={new Date(state.duplicate.submitted_at)} preset="medium" />.
              Edit it if it's wrong, or delete it to file a fresh one.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${state.duplicate.id}/edit`}
                className={cn('inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5', TAP_ALWAYS)}
              >
                Edit the existing sound-off →
              </Link>
              {/* Inline delete via the existing server action — gated by an
                  in-app confirm dialog (rendered after the form) so a stray tap
                  doesn't lose data. The action redirects on success so we
                  don't need to manage state here.
                  Plain button (not a nested form) — nested forms aren't valid
                  HTML and were tripping React 19's "form was unexpectedly
                  submitted" error. */}
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => { setDeleteDupId(state.duplicate!.id); setDeleteOpen(true) }}
                className={cn('inline-flex items-center text-sm font-medium text-red-700 underline hover:text-red-900 disabled:opacity-60', TAP_ALWAYS)}
              >
                {isDeleting ? 'Deleting…' : 'Delete & refile'}
              </button>
            </div>
          </div>
        )}

        {(validationError || (state?.error && !state.confirm_start)) && (
          isAccountNotLinkedError(validationError ?? state?.error)
            ? <AccountNotLinkedNotice message={validationError ?? state?.error ?? undefined} />
            : <p className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                {validationError ?? state?.error}
              </p>
        )}

        <div className="flex gap-3 pt-2">
          {/* Both were already 44-48px, but only by arithmetic — `py-3` plus a
              line-height. TAP_ALWAYS is a visual no-op here and makes that
              explicit: it adds touch-manipulation, and it holds the 44px floor
              if the padding is ever trimmed. */}
          <button type="submit" disabled={busy || isCheckingInspections || (!isDayOff && photoState.pending && !photoRidesQueue(online)) || (!isDayOff && photoState.hasUnsendableError)}
            className={`flex-1 py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
            {isCheckingInspections ? 'Checking…' : busy ? 'Submitting…' : !isDayOff && photoState.pending && !photoRidesQueue(online) ? 'Finishing photo upload…' : 'Submit Sound-off'}
          </button>
          <Link href="/dashboard/reports/securityassistant/soundoff"
            className={`inline-flex items-center px-4 py-3 text-sm text-gray-600 hover:text-gray-900 ${TAP_ALWAYS}`}>
            Cancel
          </Link>
        </div>
      </form>

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete the existing sound-off?"
        description="It moves to Trash — a super-admin can restore it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDeleteDuplicate}
      />

      {/* No-inspection alert overlay */}
      {showNoInspectionAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl shadow-xl max-w-sm w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 w-10 h-10 bg-amber-100 rounded-full flex items-center justify-center">
                <svg className="w-5 h-5 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M12 3a9 9 0 100 18A9 9 0 0012 3z" />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-semibold text-gray-900">No inspection report found</h3>
                <p className="text-sm text-gray-500 mt-1">
                  You have not submitted any inspection report for this duty period. Would you like to submit one before ending your duty?
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-2 pt-1">
              <Link
                href="/dashboard/reports/securityassistant/mcdonalds/inspection/new"
                className={cn('w-full inline-flex items-center justify-center text-center py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 transition-colors', TAP_ALWAYS)}
              >
                Create Inspection Report
              </Link>
              <button
                type="button"
                onClick={handleConfirmNoInspection}
                className={cn('w-full inline-flex items-center justify-center py-2.5 text-sm text-gray-600 rounded-xl border border-gray-200 hover:bg-gray-50 transition-colors', TAP_ALWAYS)}
              >
                Confirmed — no inspection for this duty
              </button>
              <button
                type="button"
                onClick={() => setShowNoInspectionAlert(false)}
                className={cn('w-full inline-flex items-center justify-center py-2 text-xs text-gray-400 hover:text-gray-600', TAP_ALWAYS)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
