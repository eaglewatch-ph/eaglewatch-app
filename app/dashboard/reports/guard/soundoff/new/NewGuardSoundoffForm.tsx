'use client'

import { useState, useEffect, useTransition, useRef, useCallback } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import LocationCapture, { type CapturedCoords } from '@/components/reports/LocationCapture'
import DetachmentPicker, { type DetachmentOption } from '@/components/reports/DetachmentPicker'
import { distanceToPickedStore, nearestStore, formatDistanceKm } from '@/lib/soundoff/geo-distance'
import {
  formatShiftWindow,
  isUnpostedShift,
  soleConfiguredShift,
  type ShiftKey,
} from '@/lib/soundoff/configured-shifts'
import EagerUploader from '@/components/reports/EagerUploader'
import { useGuardLang } from '@/lib/guard-lang'
import { useIsSuperAdmin } from '@/lib/use-is-super-admin'
import { deleteGuardSoundoff } from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { useResetAfterBfcacheSubmit } from '@/lib/forms/use-reset-after-bfcache-submit'
import { draftKey, removeDraft } from '@/lib/forms/draft-storage'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isOnline, useOnlineStatus } from '@/lib/offline/use-online-status'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import { getAdmittedIdentity, readPrescribedMap } from '@/lib/offline/identity'
import { prescribedForPick, classifyDivergence } from '@/lib/soundoff/prescribed'
import EndReportFields, { RadioDot } from '@/components/reports/EndReportFields'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtTime } from '@/components/datetime/PhtTime'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

type SoundoffType = 'start' | 'end' | 'day_off'

interface Detachment {
  id: string
  name: string
  city: string | null
  area: string | null
  latitude?: number | null
  longitude?: number | null
  duty_ds_start?: string | null
  duty_ds_end?: string | null
  duty_ns_start?: string | null
  duty_ns_end?: string | null
  prescribed_ds?: number | null
  prescribed_ns?: number | null
}

type SoundoffSubmitResult = {
  ok?: true
  error?: string
  duplicate?: { id: string; type: string; shift: string | null; submitted_at: string }
  open_session?: {
    id: string
    submitted_at: string
    shift: string | null
    detachment_id: string | null
    detachment_name: string | null
  }
  micro_shift?: { id: string; submitted_at: string; minutes: number }
  // The server cannot tell whether this End is the open duty's: ask, then resubmit naming that Start.
  confirm_start?: { id: string; submitted_at: string }
  // #3554: a second own Start on a day whose first duty can still be erased: the form asks, then re-submits with confirm_replace_day = token ('end-id[,start-id]@version': the pair the dialog shows plus a digest of the End's hours, so a correction in between asks again).
  replace_day?: { token: string; start_at: string | null; end_at: string; hours: number | null }
}

interface Props {
  action: (prevState: SoundoffSubmitResult, formData: FormData) => Promise<SoundoffSubmitResult>
  /** The guard's open Start (a Start no more than 24h old with no matching
   *  End) — the same session an End filed now would close. Drives
   *  "Auto-suggested: X hrs". Null when there is none. See
   *  lib/soundoff/suggest-start.ts for why this replaced a calendar-day
   *  ("today") bound. */
  openStartTime: string | null
  /** Id of that open Start: carried in the End form as expected_start_id so the action files the End only against this Start (a retry or a queued replay never lands on a replacement). */
  openStartId?: string | null
  /** The server could not read the open Start (a failed my_open_start): the form renders, but online no End is filed against an unknown Start. An offline cold-opened copy of this shell still works like any offline shell. */
  openStartUnreadable?: boolean
  /** Set when the latest worked sound-off IS a Start, but one older than 24h
   *  — a likely forgotten End. A server-formatted PHT label (already
   *  Asia/Manila) shown instead of an auto-suggest, since the session is too
   *  old to trust as an hours anchor. Null otherwise. */
  staleStartLabel: string | null
  detachments: Detachment[]
  /** Ids already hoisted to the top of `detachments` as the guard's recent
   *  posts — passed through so the picker can badge and group them. */
  recentDetachmentIds?: string[]
  defaultDetachmentId: string | null
  /** The guard's usual (most-frequent recent) post + its name. When the guard
   *  picks a store that is neither this nor the pre-filled default, we softly
   *  nudge "you usually file at X" — catching a wrong-store misfile before it
   *  happens. Null when there's no clear usual post. */
  usualDetachmentId?: string | null
  usualDetachmentName?: string | null
  /** Set when the guard's own assigned detachment has been terminated. The
   *  picker excludes it, so we warn the guard to get reassigned instead of
   *  silently leaving them with no valid default. */
  terminatedHomeName?: string | null
  /** The store of the open Start, when it has closed since. Offered in the picker (and preselected) only while the type is End of
   *  Duty; `isHome` = it is also the guard's assigned detachment. */
  closedOpenStore?: (Detachment & { isHome?: boolean }) | null
  /** The server could not load the open Start's store, so a closed one is missing from the picker: the End asks for a reload. */
  openStoreUnreadable?: boolean
  userId: string
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock (guard phones are often skewed) can disagree and
  // fail hydration. Seeds a ticking client clock below.
  nowMs: number
}

function computeSuggestedHours(startTime: string | null, now: number): number | null {
  if (!startTime) return null
  const diff = (now - new Date(startTime).getTime()) / 3600_000
  // round to nearest 0.5
  return Math.round(diff * 2) / 2
}

export default function NewGuardSoundoffForm({
  action,
  openStartTime,
  openStartId = null,
  openStartUnreadable = false,
  staleStartLabel,
  detachments,
  recentDetachmentIds,
  defaultDetachmentId,
  usualDetachmentId,
  usualDetachmentName,
  terminatedHomeName,
  closedOpenStore = null,
  openStoreUnreadable = false,
  userId,
  nowMs: initialNowMs,
}: Props) {
  // We drive submission manually (useState + useTransition) rather than
  // useActionState so we can (a) await the action inside a try/catch — a
  // transport drop on the POST rejects the call, which useActionState would
  // swallow into the error boundary — and (b) perform the post-success
  // navigation client-side as a hard document load (see handleSubmit).
  const [state, setState] = useState<SoundoffSubmitResult>({})
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(false)
  const [networkError, setNetworkError] = useState<string | null>(null)
  const [items, setItems] = useState<UploadItem[]>([])
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[]; compressing?: boolean }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [isDeleting, startDeleteTransition] = useTransition()
  // "Delete & refile" confirm: the target id is captured at click time and kept in
  // its own state, `open` is driven separately. Cancel only closes the dialog —
  // the form's typed values live in this component's own state and are untouched.
  const [deleteDupId, setDeleteDupId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // Ticks while the form is open so "Auto-suggested: X hrs" stays current —
  // seeded from the server so the first render never depends on the device
  // clock (see the `nowMs` prop comment).
  const [nowMs, setNowMs] = useState(() => initialNowMs)
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  const [type, setType] = useState<SoundoffType | null>(null)
  const [hoursRendered, setHoursRendered] = useState<string>('')
  const [showExtension, setShowExtension] = useState(false)
  const [showUndertime, setShowUndertime] = useState(false)
  const [detachmentId, setDetachmentId] = useState<string>(defaultDetachmentId ?? '')
  // Lifted from LocationCapture so the form can compare where the guard IS
  // against the store they picked. The hidden inputs remain the submission
  // path — this copy is read-only, purely to drive the wrong-store warning.
  const [coords, setCoords] = useState<CapturedCoords | null>(null)
  // The picker's own resolved option — carries coordinates from whichever pool
  // it is actually showing (server prop online, IDB cache offline).
  const [selectedOption, setSelectedOption] = useState<DetachmentOption | null>(null)
  // Shift is a controlled radio so the picked detachment can default it. It was
  // an uncontrolled `required` radio pair with no default, which let a guard at
  // a night-only store whose window runs 2PM–12AM file DS for months without
  // anything contradicting them (McDo Zabarte, 162 sound-offs). See
  // lib/soundoff/configured-shifts.ts.
  const [shift, setShift] = useState<ShiftKey | ''>('')
  // True once the guard taps a shift themselves; until then `shift` is only the picked store's default.
  const [shiftPicked, setShiftPicked] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)
  // When the user switches Type after seeing a warning (open_session,
  // duplicate, error) from a previous submission, hide the now-stale
  // warning so they don't think it applies to the new flow. The warning
  // re-shows when they actually submit again.
  const [warningsDismissed, setWarningsDismissed] = useState(false)
  useEffect(() => { setWarningsDismissed(false) }, [state])
  // Micro-shift confirm: set true by the "End duty anyway" button just before
  // it calls formRef.current?.requestSubmit(). handleSubmit captures it into a
  // local and clears the ref at its very top (a one-shot), so a stale confirm
  // can never ride onto a LATER submission — not even one that hits a validation
  // early-return before the network call.
  const formRef = useRef<HTMLFormElement>(null)
  const confirmMicroShiftRef = useRef(false)
  // The erase-first-duty confirm (#3554): the End id the guard confirmed, set just before requestSubmit and captured one-shot at the top of handleSubmit, exactly like the micro-shift confirm.
  const confirmReplaceDayRef = useRef<string | null>(null)
  const [replaceDay, setReplaceDay] = useState<NonNullable<SoundoffSubmitResult['replace_day']> | null>(null)
  // Bumped to remount the photo uploader (drops its items + aborts uploads) on a user
  // type switch. The photo belongs to the sound-off it was taken for: a carried-over
  // End photo was being filed again on the next Start.
  const [photoResetKey, setPhotoResetKey] = useState(0)
  const photoDraftKey = draftKey('guard-soundoff', userId) + ':photos'
  // Bumped to remount LocationCapture (fresh fix, coords reported as null) on a bfcache restore.
  const [gpsResetKey, setGpsResetKey] = useState(0)
  // Set ONLY once the server confirmed the sound-off, just before the hard navigation. The JS heap
  // survives a bfcache restore (Back), so this tells the restored page that what is on screen was
  // already filed. Storage-free on purpose: an absent draft proves nothing (storage can be blocked,
  // the draft expired, a photo not finished) and must never discard unsent work.
  const submittedRef = useRef(false)
  function pickType(next: SoundoffType) {
    if (type !== null && type !== next && (type === 'start' || type === 'end')) {
      removeDraft(photoDraftKey)
      setPhotoResetKey((k) => k + 1)
    }
    setType(next)
    setWarningsDismissed(true)
    confirmMicroShiftRef.current = false
    confirmReplaceDayRef.current = null
    confirmedStartRef.current = null
    setReplaceDay(null)
  }

  // Offline awareness: read the cached identity to get a fresh prescribed-hours
  // matrix (seeded on every online launch by the picker seeder). Read through the
  // admitted reader: a record stamped for another user is never applied (A0).
  const online = useOnlineStatus()
  // True when this page's props came from a live server render (it mounted online), false for a cold-opened offline shell whose props are an old cache. The End's Start id is bound to that, not to the signal at submit time: an End rendered online for Start A keeps A's id when the signal drops, so its queued replay can never close a later Start.
  const [liveRender] = useState(isOnline)
  // The guard's "yes" to confirm_start. Kept across later questions; void once the type changes or a live read shows another open Start than it did then.
  const liveStartId = liveRender && !openStartUnreadable ? openStartId : null
  const confirmedStartRef = useRef<{ id: string; seen: string | null } | null>(null)
  // The Start the End values on screen belong to: the last live, readable open Start, or a restored End draft's own. Without a live read it keeps the End pinned to that Start (submit and queued replay both send it). '' = none; null = a restored draft that can be tied to no Start (sent and saved as none, mismatched by any live read).
  const [boundStartId, setBoundStartId] = useState<string | null>('')
  const startSubmitTelemetry = useSubmitTelemetry('guard-soundoff')
  const [cachedPrescribed, setCachedPrescribed] =
    useState<Record<string, { prescribed_ds: number | null; prescribed_ns: number | null }> | null>(null)
  useEffect(() => {
    let alive = true
    getAdmittedIdentity().then((id) => {
      if (alive) setCachedPrescribed(readPrescribedMap(id?.prescribedHours))
    })
    return () => {
      alive = false
    }
  }, [])

  // Draft auto-save (PWA PR4) — controlled path. The reason textareas are
  // conditionally rendered (gated by type / hoursRendered), so they're
  // drafted via state snapshot, not the DOM (spec §2). Cleared by FlashToast
  // on the ?flash=soundoff_submitted landing.
  const [extensionReason, setExtensionReason] = useState('')
  const [undertimeReason, setUndertimeReason] = useState('')
  const [draftDismissed, setDraftDismissed] = useState(false)
  // A live, readable render pins the End to the open Start it read; otherwise it stays on the bound one.
  const expectedStartId = liveRender && !openStartUnreadable ? openStartId : boundStartId
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    {
      type,
      hours_rendered: hoursRendered,
      extension_reason: extensionReason,
      undertime_reason: undertimeReason,
      // The Start this End draft was written for: exactly the id the submit path sends (expectedStartId), never an unverified cached one. A draft with no verified Start is saved unbound ('').
      start_id: type === 'end' ? (expectedStartId ?? '') : '',
    },
    { storageKey: draftKey('guard-soundoff', userId) },
  )
  // The restored snapshot is applied once; restoring the gating scalars re-renders the conditional blocks, where the controlled textareas then display their restored text. Later runs (in-place prop changes) never write it again, so what the guard changed since stays. Every other run, draft or not, checks that a live read still shows the bound Start.
  const draftAppliedRef = useRef(false)
  useEffect(() => {
    const live = liveRender && !openStartUnreadable
    const liveStartId = openStartId ?? ''
    // A live read ties the values on screen to its Start. This run still compares with the one before.
    if (live) setBoundStartId(liveStartId)
    // The End's photo belongs to its Start: drop it as pickType does.
    const dropPhoto = () => {
      removeDraft(photoDraftKey)
      setPhotoResetKey((k) => k + 1)
    }
    // Values that belonged to another Start must not stay in state to be sent with this Start's id.
    const clearEndValues = () => {
      setHoursRendered('')
      setExtensionReason('')
      setUndertimeReason('')
    }
    // The first run with a restored draft skips this: the bound id is the mount run's, so only the draft's own id counts there (below).
    if (!restored || draftAppliedRef.current) {
      if (!live || boundStartId === '' || boundStartId === liveStartId) return
      clearEndValues()
      // After a switch to Start of Duty or Day-Off the photo on screen is that sound-off's.
      if (type !== 'start' && type !== 'day_off') dropPhoto()
      return
    }
    draftAppliedRef.current = true
    if (restored.type === 'start' || restored.type === 'end' || restored.type === 'day_off') {
      setType(restored.type)
    }
    // Hours and reasons come back only for the Start they were written against (a draft without an id never matches), except an End saved explicitly unbound (start_id '', written with no verified Start): that is no mismatch, it is restored whole. The photo is dropped only when a live, successful read shows a DIFFERENT open Start.
    // A failed read or an old cached shell proves nothing about the shift: the whole draft (hours, reasons, photo) stays, pinned to its own Start, so autosave never rewrites it with another id and the End is only ever sent for that Start (the server refuses it once that Start is no longer open).
    const unboundEnd = restored.type === 'end' && restored.start_id === ''
    if (!unboundEnd && restored.start_id !== liveStartId) {
      if (restored.type === 'end' && live) {
        dropPhoto()
        clearEndValues()
        return
      }
      // An End draft with no start_id key, not yet checked by a live read: the first one drops its photo.
      if (restored.type === 'end' && restored.start_id === undefined) setBoundStartId(null)
      if (restored.type !== 'end' || !restored.start_id) return
    }
    if (!live && restored.type === 'end' && restored.start_id) setBoundStartId(restored.start_id)
    if (typeof restored.hours_rendered === 'string') setHoursRendered(restored.hours_rendered)
    if (typeof restored.extension_reason === 'string') setExtensionReason(restored.extension_reason)
    if (typeof restored.undertime_reason === 'string') setUndertimeReason(restored.undertime_reason)
  }, [restored, openStartId, photoDraftKey, liveRender, openStartUnreadable, boundStartId, type])
  function discardDraft() {
    clearDraft()
    setType(null)
    setHoursRendered('')
    setExtensionReason('')
    setUndertimeReason('')
    setBoundStartId('')
    setDraftDismissed(true)
    confirmedStartRef.current = null
  }

  // Back to a filed form restored from the bfcache: hand back a fresh one, so the filed
  // photo / type / reasons cannot ride onto the next sound-off and Submit is not left locked.
  function resetAfterRestore() {
    clearDraft()
    removeDraft(photoDraftKey)
    setBusy(false)
    setState({})
    setNetworkError(null)
    setValidationError(null)
    setType(null)
    setShift('')
    setShiftPicked(false)
    setDetachmentId(defaultDetachmentId ?? '')
    setHoursRendered('')
    setExtensionReason('')
    setUndertimeReason('')
    setBoundStartId('')
    setWarningsDismissed(false)
    setDraftDismissed(true)
    confirmMicroShiftRef.current = false
    confirmReplaceDayRef.current = null
    confirmedStartRef.current = null
    setReplaceDay(null)
    setItems([])
    setPhotoState({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
    setPhotoResetKey((k) => k + 1)
    setGpsResetKey((k) => k + 1)
  }
  useResetAfterBfcacheSubmit(submittedRef, resetAfterRestore)

  // Offline: drop the server-computed start-of-duty suggestion entirely —
  // neither the auto-suggest nor the stale-start label can be trusted once
  // the guard's own filings since the server render are only in the IDB
  // queue, not reflected in these props. A shell cold-opened offline (liveRender false) keeps them dropped after reconnecting: it sends no expected_start_id, so the action files onto whatever Start is open now and these props (an old cache) must not suggest its hours.
  const effectiveOpenStartTime = online && liveRender ? openStartTime : null
  const effectiveStaleStartLabel = online && liveRender ? staleStartLabel : null

  // Fail closed: online, an End is not filed while the server could not read the open Start (a guessed "none" would anchor it wrongly), including a cached shell that reconnects. Offline the form is the usual offline shell.
  const endBlockedUnreadable = type === 'end' && openStartUnreadable && online

  const suggestedHours = computeSuggestedHours(effectiveOpenStartTime, nowMs)

  // ?end_for={start_id} arrives from the open-session banner — pre-select End.
  // The user still picks shift / detachment manually since those need to match
  // the original Start; we don't trust client-side prefills for them.
  const searchParams = useSearchParams()
  const endForId = searchParams?.get('end_for')
  useEffect(() => {
    if (endForId && type === null) setType('end')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endForId])

  // Auto-fill hours suggestion once per visit to End. The suggestion is null while
  // offline, so it can ARRIVE after End is picked — hence `suggestedHours` is a dep.
  // `hoursRendered` must never be one (it would refill after the guard clears the
  // field), so the fill happens in the updater and only into an empty field.
  const didAutofillHoursRef = useRef(false)
  useEffect(() => {
    if (type !== 'end') { didAutofillHoursRef.current = false; return }
    if (didAutofillHoursRef.current || suggestedHours === null) return
    didAutofillHoursRef.current = true
    setHoursRendered((h) => (h === '' ? String(suggestedHours) : h))
  }, [type, suggestedHours])

  // A closed store takes nothing but the End of the duty started there: offered for End, withdrawn for the rest. It is preselected only on a live render (a cold-opened shell's open Start is an old cache).
  // Moved while rendering, not in an effect, so the shift default below never sees End with the previous store still picked.
  const closedStoreId = closedOpenStore?.id ?? null
  const storeMoveKey = closedStoreId ? `${type}:${closedStoreId}` : ''
  const [storeMovedFor, setStoreMovedFor] = useState('')
  if (storeMoveKey !== storeMovedFor) {
    setStoreMovedFor(storeMoveKey)
    let next = detachmentId
    if (type === 'end') {
      if (closedStoreId && liveRender) next = closedStoreId
    } else if (detachmentId === closedStoreId) {
      next = defaultDetachmentId ?? ''
    }
    if (next !== detachmentId) {
      setDetachmentId(next)
      // The previous store's default shift does not carry over to this one.
      if (!shiftPicked) setShift('')
    }
  }
  const offeredClosedStore = type === 'end' ? closedOpenStore : null
  const offeredStores = offeredClosedStore ? [offeredClosedStore, ...detachments] : detachments

  // A store changed by hand (picker or "Switch to") drops a default shift the same way.
  function pickStore(id: string) {
    if (id === detachmentId) return
    setDetachmentId(id)
    if (!shiftPicked) setShift('')
  }

  const isOnDuty = type === 'start' || type === 'end'
  const isSuperAdmin = useIsSuperAdmin()
  const guardLang = useGuardLang()

  // The picked store's duty windows drive the shift picker's label, default and
  // warning. Falls back to `undefined` while nothing is picked (or offline,
  // where the IDB-cached picker pool carries no duty columns) — every helper
  // treats that as "we know nothing", so the picker just behaves as before.
  const selectedDetachment = detachmentId
    ? offeredStores.find((d) => d.id === detachmentId)
    : undefined
  const soleShift = soleConfiguredShift(selectedDetachment)
  const shiftIsUnposted = isUnpostedShift(selectedDetachment, shift)

  // Wrong-store GPS check. Coordinates come from the picker's RESOLVED option
  // rather than the `detachments` prop, because the picker resolves from its
  // live pool — the IDB cache when offline — so the check keeps working on a
  // cold offline open. Falls back to the prop for the pre-filled default, which
  // is selected before the picker has reported anything.
  const selectedGeo = selectedOption ?? selectedDetachment
  // Returns null — "we can't tell", never "it's fine" — whenever either side
  // lacks coordinates (e.g. a cache seeded before coordinates were added), so
  // the warning stays quiet rather than firing on missing data.
  const storeDistance = distanceToPickedStore(
    coords ? { lat: coords.lat, lng: coords.lng } : null,
    selectedGeo,
  )
  // Only name an alternative when the guard is genuinely far — computing the
  // nearest of ~309 stores on every render otherwise is wasted work, and
  // suggesting a "closer" store to someone standing at their own post is noise.
  const nearest = storeDistance?.isFar
    ? nearestStore(
        coords ? { lat: coords.lat, lng: coords.lng } : null,
        offeredStores,
        detachmentId,
      )
    : null

  // The threshold follows the store the guard picked, for the shift they picked
  // — never their home assignment (defect D3). Offline the same map comes from
  // the cached identity, so behaviour is identical either way. `null` means the
  // store posts no IDOF for that shift: we show no threshold and file nothing
  // rather than inventing a number.
  // Offline, the cached map holds active stores only: a closed one keeps the hours it was rendered with.
  const effectivePrescribedHours = prescribedForPick(
    online
      ? selectedDetachment
      : (cachedPrescribed?.[detachmentId] ?? (detachmentId === offeredClosedStore?.id ? offeredClosedStore : undefined)),
    shift as ShiftKey | '',
  )

  // Bring the "Switch to <store>" remedy into view the moment it appears.
  //
  // Without this it can render UNDER the sticky Submit bar. Measured on a
  // 390x844 phone at scroll offset 0: the button occupies 760-804 while the bar
  // occupies 771-844, and `elementFromPoint` at the button's centre does not
  // reach the button. So the first tap a guard makes, in the exact state the
  // warning appears, misses the one control that fixes the filing. Every other
  // scroll offset is clear (60px frees it) and 375x667 never hits it — which is
  // why it survived the original smoke.
  //
  // The ref is on the BUTTON ROW, not the warning box around it. The box is
  // ~170px and its own bottom already sits below the fold, so with the
  // scroll-margin added it cannot fit the viewport — and `block: 'nearest'`
  // then aligns the start edge and scrolls nothing at all. The row is ~68px and
  // fits comfortably, so `nearest` does the minimal scroll when the bar covers
  // it and stays put when it doesn't.
  //
  // Keyed on the resolved nearest store rather than `isFar` alone so re-picking
  // a second far store scrolls again; taking the switch clears `isFar` and ends
  // the effect rather than looping.
  // A CALLBACK ref, not `useRef` + `useEffect`. The row is conditionally
  // rendered, and a passive effect keyed on "the nearest store resolved" was
  // measured firing one commit BEFORE the row existed — `ref.current` was still
  // null and the scroll silently never happened. A callback ref fires exactly
  // when the node attaches, which is the event we actually care about.
  const scrollRemedyIntoView = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    node.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' })
  }, [])

  // Show extension fields when hours exceed prescribed, undertime when below
  useEffect(() => {
    const kind = classifyDivergence(parseFloat(hoursRendered), effectivePrescribedHours)
    setShowExtension(kind === 'extension')
    setShowUndertime(kind === 'undertime')
  }, [hoursRendered, effectivePrescribedHours])

  // Default to the store's only shift once one is known. Only fills a BLANK
  // choice — never overrides a shift the guard picked themselves (covering an
  // off-pattern shift is legitimate; the warning below handles that case).
  useEffect(() => {
    if (!isOnDuty) return
    if (shift !== '') return
    if (soleShift) setShift(soleShift)
  }, [isOnDuty, shift, soleShift])

  function runDeleteDuplicate() {
    const id = deleteDupId
    if (!id) return
    startDeleteTransition(async () => {
      try {
        // deleteGuardSoundoff never returns: success ends in redirect(), so it
        // arrives here as a NEXT_REDIRECT rejection.
        await deleteGuardSoundoff(id, '/dashboard/reports/guard/soundoff/new?flash=deleted')
      } catch (e) {
        // Navigation is already under way (the destination shows its own flash): no toast.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-soundoff:delete-duplicate')
        // Fixed wording, never the caught text (a production-redacted server throw reads the same: it may have
        // thrown after the write). The delete may have landed, and the warning is local state a refresh cannot
        // repaint: drop it (keeping the typed values) so the next submit re-runs the server's duplicate check.
        setState((s) => ({ ...s, duplicate: undefined }))
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
      } finally {
        // Closed even after a redirect: the destination is this same route, so the
        // form can stay mounted and a still-open, still-pending modal would trap the guard.
        setDeleteOpen(false)
      }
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
    setValidationError(null)
    setNetworkError(null)
    // One-shot: capture the micro-shift confirm for THIS submission and clear
    // the ref immediately, so a validation early-return below (missing GPS /
    // busy / photo pending / photo error) can't leave it set for a later submit.
    const confirmMicroShift = confirmMicroShiftRef.current
    confirmMicroShiftRef.current = false
    const confirmReplaceDay = confirmReplaceDayRef.current
    confirmReplaceDayRef.current = null
    if (isOnDuty && !isSuperAdmin) {
      const lat = (e.currentTarget.elements.namedItem('latitude') as HTMLInputElement | null)?.value
      if (!lat) {
        e.preventDefault()
        setValidationError(
          'GPS location is required. Please tap "Capture Location" and allow location access.',
        )
        return
      }
    }

    e.preventDefault()
    if (busy) return

    // Photo uploaded eagerly by EagerUploader as soon as it was picked — the
    // hidden photo_url input already carries the URL. Required for start/end.
    const fd = new FormData(e.currentTarget)
    if (confirmMicroShift) fd.set('confirm_micro_shift', '1')
    if (confirmReplaceDay) fd.set('confirm_replace_day', confirmReplaceDay)
    const confirmed = confirmedStartRef.current
    if (type === 'end' && confirmed && confirmed.seen === liveStartId) fd.set('expected_start_id', confirmed.id)
    if (isOnDuty) {
      const ridesQueue = photoRidesQueue(isOnline())
      if (photoState.pending && !ridesQueue) {
        setValidationError('Your photo is still uploading — wait a moment, then tap Submit.')
        return
      }
      if ((photoState.hasError || photoState.urls.length === 0) && !ridesQueue) {
        setValidationError('A photo on duty is required. Add a photo and wait for it to finish uploading.')
        return
      }
      if (photoState.urls[0]) fd.set('photo_url', photoState.urls[0])
    }

    const isDayOff = type === 'day_off'
    const clientSubmissionId = crypto.randomUUID()
    fd.set('client_submission_id', clientSubmissionId)

    function buildQueueItem(): BuiltItem {
      const done = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
      const pending = items.filter((i) => i.status !== 'done' && i.file)
      const entries: Array<[string, string]> = []
      for (const [k, v] of fd.entries()) {
        if (k === 'photo_url') continue
        if (typeof v === 'string') entries.push([k, v])
      }
      return {
        formId: 'guard-soundoff',
        userId,
        kind: 'formdata',
        payload: entries,
        doneUrls: !isDayOff && done.length ? [{ field: 'photo_url', multiple: false, urls: done }] : [],
        pendingPhotos: !isDayOff
          ? pending.map((i) => ({
              field: 'photo_url',
              multiple: false,
              bucket: 'photos' as const,
              folder: 'guard-soundoffs',
              name: (i.file as File).name,
              blob: i.file as File,
            }))
          : [],
        label: 'Guard sound-off',
      }
    }

    setBusy(true)
    // Set once the online submit succeeded: the hard navigation to the landing page is
    // under way, so Submit stays locked (a second tap would file again under a new
    // client_submission_id).
    let navigating = false
    const submit = startSubmitTelemetry()
    try {
      const res = await submitWithOfflineFallback({
        formId: 'guard-soundoff',
        userId,
        clientSubmissionId,
        hasPendingUpload: isOnDuty && photoState.pending,
        hasUploadError: isOnDuty && photoState.hasError,
        hasUnsendablePhoto: isOnDuty && photoState.hasUnsendableError,
        online: async () => {
          const r = await action({}, fd)
          if (r.ok) {
            submit.flush() // report BEFORE the hard load — see flush()'s doc comment
            // Saved. Navigate with a HARD document load (not a soft RSC push):
            // the service worker serves document navigations with the /offline
            // fallback, so a flaky network degrades gracefully instead of
            // throwing an uncaught "network error" (Sentry EWIAPP-H).
            navigating = true
            // Mark the filing and drop this form's drafts ourselves, BEFORE leaving: the landing
            // page's FlashToast normally clears them, but the service worker may serve /offline
            // instead, and a stale draft would then restore this filed form later.
            submittedRef.current = true
            clearDraft()
            removeDraft(photoDraftKey)
            window.location.assign('/dashboard/reports/guard/soundoff?flash=soundoff_submitted')
            return { saved: true }
          }
          // Route duplicate/open_session/error into the existing state-driven UI.
          submit.set('error')
          setState(r)
          setReplaceDay(r.replace_day ?? null)
        },
        buildQueueItem,
      })
      if (res.blocked) {
        submit.set('blocked')
        setNetworkError('Your photo is still uploading or failed — wait or remove it, then submit.')
        return
      }
      if (res.queued) { submit.set('queued'); setQueued(true); return }
    } catch (err) {
      submit.set('error')
      setNetworkError(offlineSaveErrorMessage(err, "Your sound-off couldn't be sent — please try again."))
    } finally {
      if (!navigating) setBusy(false)
      submit.flush()
    }
  }

  if (queued) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
        <p className="font-medium">✓ Saved on this phone.</p>
        <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
      </div>
    )
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="space-y-5 pb-24 md:pb-0">
      {restoredAt !== null && !draftDismissed && (
        <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
      )}
      {terminatedHomeName && !offeredClosedStore?.isHome && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900 space-y-1">
          <p className="font-semibold">⚠ Your detachment has been terminated.</p>
          <p className="text-red-800">
            <span className="font-medium">{terminatedHomeName}</span> is no longer active, so it isn&apos;t in the list and you
            can&apos;t file a sound-off there. Ask your admin or Security Assistant to reassign you to your current detachment.
            If you&apos;re covering another active detachment today, pick it from the list below.
          </p>
        </div>
      )}
      {/* Type */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          Type <span className="text-red-500">*</span>
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {([
            { value: 'start',   label: 'Start of Duty' },
            { value: 'end',     label: 'End of Duty' },
            { value: 'day_off', label: 'Day-Off' },
          ] as { value: SoundoffType; label: string }[]).map((opt) => (
            <label key={opt.value}
              className="flex items-center gap-2 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
              <input
                type="radio" name="type" value={opt.value} required
                checked={type === opt.value}
                onChange={() => pickType(opt.value)}
                className="peer sr-only"
              />
              <RadioDot color="blue" />
              <span className="text-sm font-medium text-gray-700">{opt.label}</span>
            </label>
          ))}
        </div>
      </div>

      {/* Detachment — Start/End (required) and Day-Off (optional). A guard on a
          terminated/wrong detachment picks the active one they actually cover;
          the picker lists active detachments only.

          Deliberately ABOVE the shift radios: the store is what gives the shift
          options their duty-window labels and their auto-default. Asking for
          shift first meant a guard who ticked before choosing a store locked in
          a blank-only default that could never fire. */}
      {type !== null && (
        <div>
          <DetachmentPicker
            name="detachment_id"
            detachments={detachments}
            recentIds={offeredClosedStore ? [offeredClosedStore.id, ...(recentDetachmentIds ?? [])] : recentDetachmentIds}
            pinned={offeredClosedStore}
            defaultId={defaultDetachmentId}
            required={isOnDuty}
            selectedId={detachmentId}
            onChange={pickStore}
            onSelectedChange={setSelectedOption}
          />
          {offeredClosedStore && liveRender && (
            <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span className="font-semibold">{offeredClosedStore.name}</span> is now closed. You can still end the duty you started there.
            </p>
          )}
          {type === 'end' && openStoreUnreadable && online && (
            <p role="alert" className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              We could not load the store you started at. Reload the page and try again.
            </p>
          )}
          {type === 'day_off' && (
            <p className="mt-1 text-xs text-gray-400">
              Where you&apos;re covering today — change it only if it&apos;s not your usual detachment.
            </p>
          )}
          {/* Soft nudge: the guard picked a store that's neither their usual
              post nor the pre-filled default. Non-blocking — covering another
              store is legitimate; this just guards against an accidental
              wrong-store pick that would hide their duty from monitoring. */}
          {usualDetachmentId && usualDetachmentName &&
            detachmentId && detachmentId !== offeredClosedStore?.id && detachmentId !== usualDetachmentId && detachmentId !== defaultDetachmentId && (
            <p className="mt-2 flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span aria-hidden>💡</span>
              <span>
                You usually file at <span className="font-semibold">{usualDetachmentName}</span>. Filing at a
                different store today is fine if you&apos;re covering there — just double-check it&apos;s correct.
              </span>
            </p>
          )}
          {/* Wrong-store GPS warning. Stronger than the "usually file at" nudge
              above because it compares against a measured position, not a
              habit: at 10 km+ the guard cannot be standing at the store they
              picked. Still NON-BLOCKING — a hard block would strand a guard
              whose phone reports a bad fix (indoors, in-app browser), which is
              worse than a misfile that this warning and the fleet-wide anomaly
              card both catch. */}
          {storeDistance?.isFar && selectedGeo && (
            <div className="mt-2 rounded-md border border-red-300 bg-red-50 px-3 py-2.5 text-xs text-red-900 space-y-2">
              <p className="flex items-start gap-1.5">
                <span aria-hidden>📍</span>
                <span>
                  You&apos;re about{' '}
                  <span className="font-semibold">{formatDistanceKm(storeDistance.km)}</span> away from{' '}
                  <span className="font-semibold">{selectedGeo.name}</span>. Are you sure this is
                  where you&apos;re on duty?
                </span>
              </p>
              {nearest && (
                // scroll-mb-28 (112px) is what keeps the scrollIntoView above
                // from parking this row flush against the sticky Submit bar —
                // the bar is ~48px plus the safe-area inset, so the remaining
                // margin leaves the button comfortably tappable, not merely
                // uncovered.
                <div ref={scrollRemedyIntoView} className="flex scroll-mb-28 flex-wrap items-center gap-2">
                  <span>
                    Nearest store to you is{' '}
                    <span className="font-semibold">{nearest.store.name}</span> (
                    {formatDistanceKm(nearest.km)}).
                  </span>
                  <button
                    type="button"
                    onClick={() => pickStore(nearest.store.id)}
                    className={`inline-flex items-center rounded-md bg-red-700 px-2.5 py-1 font-medium text-white hover:bg-red-800 ${TAP_ALWAYS}`}
                  >
                    Switch to {nearest.store.name}
                  </button>
                </div>
              )}
              <p className="text-red-700">
                If you really are covering {selectedGeo.name} today, go ahead and submit — this is
                only a check.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Shift — only for start/end. Each option carries the picked store's real
          duty window, so an evening post that runs 2PM–12AM reads as the NIGHT
          shift it is instead of inviting a DS tick. Renders AFTER the
          detachment picker so those labels are already resolved. */}
      {isOnDuty && (
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Shift <span className="text-red-500">*</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            {([
              { value: 'DS', label: 'Day Shift (DS)' },
              { value: 'NS', label: 'Night Shift (NS)' },
            ] as { value: ShiftKey; label: string }[]).map((opt) => {
              const dutyWindow = formatShiftWindow(selectedDetachment, opt.value)
              return (
                <label key={opt.value}
                  className="flex items-center gap-2 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                  <input
                    type="radio"
                    name="shift"
                    value={opt.value}
                    required
                    checked={shift === opt.value}
                    onChange={() => { setShift(opt.value); setShiftPicked(true) }}
                    className="peer sr-only"
                  />
                  <RadioDot color="blue" />
                  <span className="text-sm font-medium text-gray-700">
                    {opt.label}
                    {dutyWindow && (
                      <span className="block text-xs font-normal text-gray-500">{dutyWindow}</span>
                    )}
                  </span>
                </label>
              )
            })}
          </div>
          {/* Soft nudge: the guard picked a shift this store has no post for.
              Non-blocking — augmentation and coverage happen — but at a
              single-post store it's almost always the misfile this picker
              exists to catch. Mirrors the wrong-store nudge below. */}
          {shiftIsUnposted && (
            <p className="mt-2 flex items-start gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <span aria-hidden>💡</span>
              <span>
                This store has no{' '}
                <span className="font-semibold">{shift === 'DS' ? 'day' : 'night'} shift</span> post
                {soleShift && (
                  <>
                    {' '}— its only duty runs{' '}
                    <span className="font-semibold">{formatShiftWindow(selectedDetachment, soleShift)}</span>
                    {' '}({soleShift === 'DS' ? 'Day Shift' : 'Night Shift'})
                  </>
                )}
                . Filing the other shift is fine if you&apos;re genuinely covering it — otherwise pick the
                one that matches your duty hours.
              </span>
            </p>
          )}
        </div>
      )}

      {/* Hours Rendered — only for end of duty */}
      {type === 'end' && (
        <div>
          {expectedStartId && <input type="hidden" name="expected_start_id" value={expectedStartId} />}
          {endBlockedUnreadable && (
            <p role="alert" className="mb-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
              We could not check your open Start right now, so an End cannot be filed. Reload the page and try again.
            </p>
          )}
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Hours Rendered <span className="text-red-500">*</span>
          </label>
          <div className="flex items-center gap-3">
            <input
              type="number"
              name="hours_rendered"
              min="0.5" max="24" step="0.5"
              required
              inputMode="decimal"
              value={hoursRendered}
              onChange={(e) => setHoursRendered(e.target.value)}
              className={`w-28 border border-gray-300 rounded-lg px-3 py-2.5 text-base md:text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`}
            />
            <span className="text-sm text-gray-500">hrs</span>
          </div>
          {suggestedHours !== null && (
            <p className="text-xs text-gray-400 mt-1">
              Auto-suggested: <span className="font-medium text-gray-600">{suggestedHours} hrs</span> based on your start of duty.
              {hoursRendered !== String(suggestedHours) && hoursRendered !== '' && (
                <button
                  type="button"
                  onClick={() => setHoursRendered(String(suggestedHours))}
                  className={`ml-1 inline-flex items-center text-blue-600 hover:underline ${TAP_ALWAYS}`}
                >
                  Use suggestion
                </button>
              )}
            </p>
          )}
          {suggestedHours === null && effectiveStaleStartLabel && (
            <p className="text-xs text-amber-600 mt-1">
              Your last start of duty was {effectiveStaleStartLabel}. Enter hours manually.
            </p>
          )}
          {suggestedHours === null && !effectiveStaleStartLabel && (
            <p className="text-xs text-amber-600 mt-1">
              No open start of duty found. Enter hours manually.
            </p>
          )}

          {/* Extension / undertime fields — revealed when hours differ from prescribed */}
          <EndReportFields
            kind={showExtension ? 'extension' : showUndertime ? 'undertime' : 'none'}
            prescribedHours={effectivePrescribedHours}
            reason={showExtension ? extensionReason : undertimeReason}
            onReasonChange={showExtension ? setExtensionReason : setUndertimeReason}
          />
        </div>
      )}

      {/* Photo — only for start/end */}
      {isOnDuty && (
        <div>
          <EagerUploader
            name="photo_url"
            folder="guard-soundoffs"
            userId={userId}
            sourceFieldName="photo_source"
            label="Photo on Duty"
            required
            key={photoResetKey}
            draftKey={photoDraftKey}
            onStateChange={setPhotoState}
            onItemsChange={setItems}
          />
          <p className="text-xs text-gray-400 mt-1">
            {guardLang === 'tl'
              ? 'Bubuksan nito ang camera. Kumuha ng malinaw na photo mo sa post.'
              : 'Opens camera. Take a clear photo of yourself on post.'}
          </p>
        </div>
      )}

      {/* GPS — required for start/end, optional for day_off */}
      <LocationCapture key={gpsResetKey} required={isOnDuty} onCoordsChange={setCoords} />

      {/* Day-off note */}
      {type === 'day_off' && (
        <p className="text-sm text-gray-500 bg-gray-50 rounded-lg px-4 py-3 border border-gray-200">
          Confirming day-off for today. GPS location is optional.
        </p>
      )}

      {!warningsDismissed && state?.open_session && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
          <p className="font-semibold">⚠ You still have an open Start of Duty.</p>
          <p className="text-amber-800">
            Filed <PhtDateTime value={new Date(state.open_session.submitted_at)} preset="medium" />
            {state.open_session.shift ? ` (${state.open_session.shift})` : ''}
            {state.open_session.detachment_name ? ` at ${state.open_session.detachment_name}` : ''}.
            File End of Duty for that session before starting a new one.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Link
              href={`/dashboard/reports/guard/soundoff/new?end_for=${state.open_session.id}`}
              className={`inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5 ${TAP_ALWAYS}`}
            >
              End previous session →
            </Link>
            <Link
              href={`/dashboard/reports/guard/soundoff/${state.open_session.id}/edit`}
              className={`inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700 ${TAP_ALWAYS}`}
            >
              Edit the open Start →
            </Link>
          </div>
        </div>
      )}

      {!warningsDismissed && state?.micro_shift && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
          <p className="font-semibold">
            ⚠ End of duty only {state.micro_shift.minutes <= 1 ? 'a minute' : `${state.micro_shift.minutes} minutes`} after starting?
          </p>
          <p className="text-amber-800">
            You started duty at{' '}
            <PhtDateTime value={new Date(state.micro_shift.submitted_at)} preset="medium" />
            {' '}— ending now records a {state.micro_shift.minutes <= 1 ? 'one-minute' : `${state.micro_shift.minutes}-minute`} shift. If you tapped Start of Duty by mistake, edit or delete it instead.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Link
              href={`/dashboard/reports/guard/soundoff/${state.micro_shift.id}/edit`}
              className={`inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5 ${TAP_ALWAYS}`}
            >
              Edit the Start of Duty →
            </Link>
            <button
              type="button"
              onClick={() => {
                confirmMicroShiftRef.current = true
                formRef.current?.requestSubmit()
              }}
              className={`inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700 ${TAP_ALWAYS}`}
            >
              End duty anyway
            </button>
          </div>
        </div>
      )}

      {!warningsDismissed && state?.confirm_start && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
          <p className="font-semibold">
            Your duty that started on <PhtDateTime value={new Date(state.confirm_start.submitted_at)} preset="medium" /> is still open. Is this its End of Duty?
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              onClick={() => {
                confirmedStartRef.current = { id: state.confirm_start!.id, seen: liveStartId }
                formRef.current?.requestSubmit()
              }}
              className={`inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5 ${TAP_ALWAYS}`}
            >
              Yes, file it
            </button>
            <button
              type="button"
              onClick={() => setState({})}
              className={`inline-flex items-center text-sm font-medium text-amber-900 underline hover:text-amber-700 ${TAP_ALWAYS}`}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {!warningsDismissed && state?.duplicate && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 space-y-2">
          <p className="font-semibold">You already filed a sound-off for this today.</p>
          <p className="text-amber-800">
            Same type ({state.duplicate.type.replace('_', ' ')}
            {state.duplicate.shift ? `, ${state.duplicate.shift}` : ''}) was submitted at{' '}
            <PhtDateTime value={new Date(state.duplicate.submitted_at)} preset="medium" />.
            {state.duplicate.type === 'end'
              ? "You can fix it from Edit for 30 minutes after filing; after that, ask your SA to correct it."
              : "Edit it if it's wrong, or delete it to file a fresh one."}
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Link
              href={`/dashboard/reports/guard/soundoff/${state.duplicate.id}/edit`}
              className={`inline-flex items-center text-sm font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-md px-3 py-1.5 ${TAP_ALWAYS}`}
            >
              Edit the existing sound-off →
            </Link>
            {/* an End of Duty is never deleted by its own guard (the database refuses it): no Delete & refile for one */}
            {state.duplicate.type !== 'end' && (
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => { setDeleteDupId(state.duplicate!.id); setDeleteOpen(true) }}
                className={`inline-flex items-center text-sm font-medium text-red-700 underline hover:text-red-900 disabled:opacity-60 ${TAP_ALWAYS}`}
              >
                {isDeleting ? 'Deleting…' : 'Delete & refile'}
              </button>
            )}
          </div>
        </div>
      )}

      {networkError && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 flex items-start gap-2">
          <span aria-hidden className="mt-0.5">📶</span>
          <span>{networkError}</span>
        </div>
      )}

      {(validationError || (!warningsDismissed && state?.error && !state.confirm_start)) && (
        isAccountNotLinkedError(validationError ?? state?.error)
          ? <AccountNotLinkedNotice message={validationError ?? state?.error ?? undefined} />
          : <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
              {validationError ?? state?.error}
            </p>
      )}

      <div className="sticky bottom-0 z-30 -mx-6 mt-4 border-t border-gray-200 bg-white/90 px-6 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none">
        <div className="flex gap-3">
          {/* Both were already 44-48px, but only by arithmetic — `py-3` plus a
              line-height. TAP_ALWAYS is a visual no-op here and makes that
              explicit: it adds touch-manipulation, and it holds the 44px floor
              if the padding is ever trimmed. */}
          <button
            type="submit"
            disabled={busy || endBlockedUnreadable || (isOnDuty && photoState.pending && !photoRidesQueue(online)) || (isOnDuty && photoState.hasUnsendableError) || type === null || (isOnDuty && !detachmentId)}
            className={`flex-1 py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
          >
            {isOnDuty && photoState.pending && !photoRidesQueue(online) ? 'Finishing photo upload…' : (busy) ? 'Submitting…' : 'Submit Sound-off'}
          </button>
          <Link href="/dashboard/reports/guard/soundoff"
            className={`inline-flex items-center px-4 py-3 text-sm text-gray-600 hover:text-gray-900 ${TAP_ALWAYS}`}>
            Cancel
          </Link>
        </div>
      </div>
      {/* Show a clear hint when the submit button is disabled — without
          this, guards see a greyed-out button with no explanation. */}
      {!busy && (type === null || (isOnDuty && !detachmentId)) && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
          {type === null
            ? 'Pick Start of Duty, End of Duty, or Day-Off to continue.'
            : 'Select your detachment from the picker above before submitting.'}
        </p>
      )}

      {/* Portalled to <body>, so it is not inside the form's DOM. */}
      <ConfirmActionDialog
        open={replaceDay !== null}
        onOpenChange={(o) => { if (!o) { setReplaceDay(null); setState({}) } }}
        title="This will erase your first duty today"
        description={replaceDay && (
          <>
            You already ended duty today
            {replaceDay.start_at ? <>, started <PhtTime value={replaceDay.start_at} /> and ended </> : <>, ended </>}
            <PhtTime value={replaceDay.end_at} />
            {replaceDay.hours !== null ? <> ({replaceDay.hours} hrs)</> : null}.
            Filing this Start erases that first duty and its hours. A super-admin can restore it from Trash: ask your SA if you need it back. Cancel to keep it.
          </>
        )}
        confirmLabel="Erase and start again"
        onConfirm={() => {
          const token = replaceDay?.token
          setReplaceDay(null)
          if (!token) return
          confirmReplaceDayRef.current = token
          formRef.current?.requestSubmit()
        }}
      />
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
    </form>
  )
}
