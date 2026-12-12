'use client'

// Owns the per-photo eager-upload state machine (spec §4.2): on addFiles, each
// file is compressed (reusing compressImage) then uploaded via the XHR
// transport with live progress. Finished public URLs are exposed to the form
// AND persisted (when draftKey is set) into a `:photos` sub-key under the PR4
// draft prefix, so a reload restores them as done tiles (no re-upload). The
// `photos` bucket has no DELETE policy, so remove just drops from state — the
// daily orphan cron reclaims the unreferenced object after 8 days (longer than
// the 7-day form-draft life, so a draft never loses its photo).

import { safeExtension } from '@/lib/storage/safe-extension'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { compressImage } from '@/lib/compress-image'
import { PHOTOS_ALLOWED_MIME, PHOTO_BAD_TYPE_MESSAGE, contentTypeFor } from '@/lib/storage/photo-bucket-limits'
import { VIDEOS_ALLOWED_MIME, VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery } from '@/lib/monitoring/report-upload-recovery'
import { uploadWithProgress, MISSING_USER_ID_MESSAGE } from './upload-photo-xhr'
import { isBlankUserId, noteMissingUserId } from './missing-user-id'
import { uploadPhotoDirect } from './upload-photo'
import { readDraft, removeDraft, writeDraft } from '@/lib/forms/draft-storage'
import { isPrivateRef } from '@/lib/movements/attachment-ref'

/** Shown when the phone cannot prepare (compress) a photo before upload — a local failure, so no connection hint (#2270). */
export const PHOTO_PROCESS_FAILED_TEXT = "Couldn't prepare this photo — take it again or pick a different photo."

/**
 * Safety net: an item may sit in `compressing`/`uploading` with no progress for at most this long before it is
 * aborted and flipped to a retryable error. Above the XHR's own stall window (UPLOAD_STALL_MS, 60 s) plus its
 * token lookup (SESSION_TIMEOUT_MS + SERVER_TOKEN_TIMEOUT_MS), so it only fires when something else hangs (e.g.
 * the uploadPhotoDirect fallback on a stuck auth lock).
 */
export const ITEM_WATCHDOG_MS = 90_000
const ITEM_STALLED_MESSAGE = 'Upload stalled. Check your signal and try again.'

/**
 * Auto-retry on reconnect: a tile that failed with errorCode 'session', 'stalled' or 'network' (a flaky signal, not a refusal)
 * retries by itself when the phone comes back online or the guard returns to the app. The event waits this long
 * first so the radio/network settles, and so 'online' + 'visibilitychange' firing together start only one retry.
 */
export const AUTO_RETRY_SETTLE_MS = 1500
/** Automatic retries per item (manual Retry is unlimited and does not count). */
export const MAX_AUTO_RETRIES = 3
/**
 * Timed auto-retry: on a weak signal `navigator.onLine` stays true, so no 'online' event ever fires. A recoverable failure
 * therefore also schedules its own retry while the phone is online and the app is in front: the first after 10 s, the next
 * after 30 s (indexed by the automatic retries the item has already used; later failures reuse the last delay). These count
 * against the SAME per-item MAX_AUTO_RETRIES cap as the online / visible triggers.
 */
export const TIMED_RETRY_DELAYS_MS = [10_000, 30_000]
type AutoRetryTrigger = 'online' | 'visible'

let _seq = 0
const nextId = () => `eu${++_seq}`
const IMAGE_RE = /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i
function basename(url: string) { try { return decodeURIComponent(url.split('/').pop() || 'photo') } catch { return 'photo' } }

export interface UploadItem {
  id: string
  name: string
  status: 'compressing' | 'uploading' | 'done' | 'error'
  progress: number          // 0..1, meaningful while uploading
  url?: string              // public URL once done (the stored reference `movement-documents/<key>` for the private bucket)
  error?: string
  /** Why it failed, for a localized message in the UI (`error` stays English). Unset for generic failures (e.g. an HTTP 429/503, which is transient).
   *  'rejected' = a permanent refusal of this file (too large, wrong type, compression failure, storage 413/415): the tile shows `error` as is. */
  errorCode?: 'stalled' | 'session' | 'network' | 'account' | 'signin' | 'rejected'
  /** True when a 'stalled'/'session'/'network' failure has used up its automatic retries: only the Retry button recovers it now. */
  autoRetryExhausted?: true
  previewUrl?: string       // blob: object URL (picked) or the public URL (restored); never a private reference
  isImage: boolean
  file?: File               // in-memory only (for retry); never serialized
}

export interface EagerUploadsOptions {
  bucket: 'photos' | 'videos' | 'movement-documents'
  folder: string
  /** The signed-in account. An empty/blank id fails closed: no upload is attempted and the tile shows Retry. */
  userId: string
  multiple?: boolean
  /** When set, finished urls persist here (full key incl. the `:photos` suffix). */
  draftKey?: string
  ttlMs?: number
  /**
   * Skip the hook's own compressImage pass. Set true when the selection layer
   * already compressed (EagerUploader → PhotoInput compresses on select), to
   * avoid double-compressing (extra CPU + a second lossy re-encode). Default
   * false so the hook stays self-sufficient for a raw-input / drag-drop caller.
   */
  skipCompression?: boolean
  /** Max accepted byte size after the (optional) compression pass. Default 4 MB (Vercel edge cap, matches PhotoInput). Raise for the videos bucket (≈50 MB). */
  maxBytes?: number
}

export interface EagerUploads {
  items: UploadItem[]
  urls: string[]
  pending: boolean
  hasError: boolean
  /** Some tile errored for a reason a later retry will not fix (too large, wrong type, compression, a rejection, a different account / signed out): its Blob must never ride the offline queue (replay would fail the whole report). A transient error (stalled / session / network) is NOT unsendable: the queue can retry it. */
  hasUnsendableError: boolean
  addFiles: (files: File[]) => void
  retry: (id: string) => void
  remove: (id: string) => void
  reset: () => void
}

export function useEagerUploads(opts: EagerUploadsOptions): EagerUploads {
  const { bucket, folder, userId, multiple = false, draftKey, ttlMs, skipCompression = false, maxBytes = 4 * 1024 * 1024 } = opts
  const [items, setItems] = useState<UploadItem[]>([])
  const mounted = useRef(true)
  const dirty = useRef(false)                              // user has interacted (gates draft writes)
  const restoredOnce = useRef(false)
  const aborters = useRef(new Map<string, AbortController>())
  const itemsRef = useRef<UploadItem[]>([])
  itemsRef.current = items
  // Ids currently "live" (added, not yet removed/replaced). Maintained
  // synchronously (unlike itemsRef, which only updates on render) so the async
  // compress→upload step can tell whether its item was replaced/removed in the
  // gap — without it, a replace-during-compress would still upload a ghost.
  const liveIds = useRef<Set<string>>(new Set())
  // Attempt counter per item: every (re)start bumps it, the watchdog bumps it to abandon a hung attempt, and
  // remove/reset delete it. An async step whose captured attempt no longer matches is stale and must not touch
  // state — so a late answer from an abandoned attempt can never overwrite a newer retry.
  const attempts = useRef(new Map<string, number>())
  const watchdogs = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  // Auto-retry bookkeeping (refs, never serialized): automatic retries started per item (cap), the attempt number
  // of the one in flight (so only THAT attempt reports auto_retry_ok), and the single pending settle timer.
  const autoRetryCounts = useRef(new Map<string, number>())
  const autoRetryAttempts = useRef(new Map<string, number>())
  const autoRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const autoRetryTrigger = useRef<AutoRetryTrigger>('online')
  // Ids that were still compressing/uploading when a reconnect settled (so the reconnect skipped them). If such an
  // attempt then fails with 'session'/'stalled'/'network', that one failure schedules an auto-retry; the mark is consumed once.
  const reconnectSeen = useRef(new Set<string>())
  const runAutoRetryRef = useRef<(trigger: AutoRetryTrigger) => void>(() => {})
  // Deferred follow-up retries, one settle timer per id whose reconnect mark was consumed. Scoped to that one tile:
  // unlike a reconnect pass it never touches other tiles and never marks in-flight ones.
  const deferredTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const runDeferredRetryRef = useRef<(id: string) => void>(() => {})
  // Timed retries (see TIMED_RETRY_DELAYS_MS), one timer per failed tile. Cleared whenever the tile restarts, is removed/reset,
  // fails for a non-recoverable reason, or the phone goes offline / the app is hidden (the reconnect triggers take over).
  const timedTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const runTimedRetryRef = useRef<(id: string) => void>(() => {})

  // One shared settle timer: 'online' + 'visibilitychange' firing together, or a failure that followed a reconnect,
  // start a single pass. Eligibility is re-checked when it fires (tile removed/reset/retried meanwhile).
  const scheduleAutoRetry = useCallback((trigger: AutoRetryTrigger) => {
    if (autoRetryTimer.current !== null) return
    autoRetryTrigger.current = trigger
    autoRetryTimer.current = setTimeout(() => {
      autoRetryTimer.current = null
      runAutoRetryRef.current(autoRetryTrigger.current)
    }, AUTO_RETRY_SETTLE_MS)
  }, [])

  const scheduleDeferredRetry = useCallback((id: string) => {
    if (deferredTimers.current.has(id)) return
    deferredTimers.current.set(id, setTimeout(() => {
      deferredTimers.current.delete(id)
      runDeferredRetryRef.current(id)
    }, AUTO_RETRY_SETTLE_MS))
  }, [])

  const clearDeferredRetry = useCallback((id: string) => {
    const t = deferredTimers.current.get(id)
    if (t !== undefined) { clearTimeout(t); deferredTimers.current.delete(id) }
  }, [])

  const clearTimedRetry = useCallback((id: string) => {
    const t = timedTimers.current.get(id)
    if (t !== undefined) { clearTimeout(t); timedTimers.current.delete(id) }
  }, [])

  const clearAllTimedRetries = useCallback(() => {
    timedTimers.current.forEach((t) => clearTimeout(t))
    timedTimers.current.clear()
  }, [])

  // Only while online and in front: otherwise the online / visible trigger handles the tile when it comes back.
  const scheduleTimedRetry = useCallback((id: string, used: number) => {
    if (typeof navigator === 'undefined' || !navigator.onLine) return
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
    clearTimedRetry(id)
    const delay = TIMED_RETRY_DELAYS_MS[Math.min(used, TIMED_RETRY_DELAYS_MS.length - 1)]
    timedTimers.current.set(id, setTimeout(() => {
      timedTimers.current.delete(id)
      runTimedRetryRef.current(id)
    }, delay))
  }, [clearTimedRetry])

  // A 'session'/'stalled'/'network' failure just happened for `id`. Returns the exhausted flag for the tile patch, and — if a
  // reconnect already passed this attempt by — schedules the one follow-up auto-retry for THIS tile only (the cap is
  // enforced when it runs). Also arms the timed retry (weak signal: no 'online' event will come).
  const noteRecoverableFailure = useCallback((id: string): Pick<UploadItem, 'autoRetryExhausted'> => {
    const used = autoRetryCounts.current.get(id) ?? 0
    const exhausted = used >= MAX_AUTO_RETRIES
    if (reconnectSeen.current.delete(id) && !exhausted) scheduleDeferredRetry(id)
    if (!exhausted && liveIds.current.has(id)) scheduleTimedRetry(id, used)
    return { autoRetryExhausted: exhausted ? true : undefined }
  }, [scheduleDeferredRetry, scheduleTimedRetry])

  const patch = useCallback((id: string, p: Partial<UploadItem>) => {
    setItems((cur) => cur.map((it) => (it.id === id ? { ...it, ...p } : it)))
  }, [])

  const isCurrent = useCallback((id: string, attempt: number) => attempts.current.get(id) === attempt, [])

  const clearWatchdog = useCallback((id: string) => {
    const t = watchdogs.current.get(id)
    if (t !== undefined) { clearTimeout(t); watchdogs.current.delete(id) }
  }, [])

  // (Re)arm the per-item watchdog; called on every sign of life (start, progress). If it fires the attempt is
  // abandoned (counter bumped, request aborted) and the tile shows Retry — `file` is kept, so retry works.
  const armWatchdog = useCallback((id: string, attempt: number) => {
    clearWatchdog(id)
    watchdogs.current.set(id, setTimeout(() => {
      watchdogs.current.delete(id)
      if (!mounted.current || !isCurrent(id, attempt)) return
      addBreadcrumbLazy('upload.watchdog', 'item:fired')
      reportUploadRecovery('watchdog_fired', userId)
      attempts.current.set(id, attempt + 1)
      aborters.current.get(id)?.abort()
      aborters.current.delete(id)
      patch(id, { status: 'error', error: ITEM_STALLED_MESSAGE, errorCode: 'stalled', ...noteRecoverableFailure(id) })
    }, ITEM_WATCHDOG_MS))
  }, [clearWatchdog, isCurrent, patch, noteRecoverableFailure, userId])

  // Start a new attempt for an item: supersede (abort) any previous one and arm the watchdog.
  const beginAttempt = useCallback((id: string) => {
    const attempt = (attempts.current.get(id) ?? 0) + 1
    attempts.current.set(id, attempt)
    reconnectSeen.current.delete(id)
    clearDeferredRetry(id)
    clearTimedRetry(id)
    aborters.current.get(id)?.abort()
    const ac = new AbortController()
    aborters.current.set(id, ac)
    armWatchdog(id, attempt)
    return { attempt, ac }
  }, [armWatchdog, clearDeferredRetry, clearTimedRetry])

  const startUpload = useCallback(async (id: string, file: File, run: { attempt: number; ac: AbortController }) => {
    const { attempt, ac } = run
    // Fail closed (#1940): without an id there is no account to check and the path would be `<folder>//...`.
    if (typeof userId !== 'string' || isBlankUserId(userId)) {
      noteMissingUserId('hook:missing-user-id')
      clearWatchdog(id)
      aborters.current.delete(id)
      reconnectSeen.current.delete(id)
      patch(id, { status: 'error', progress: 0, error: MISSING_USER_ID_MESSAGE, errorCode: 'signin' })
      return
    }
    patch(id, { status: 'uploading', progress: 0, error: undefined, errorCode: undefined, autoRetryExhausted: undefined })
    armWatchdog(id, attempt)
    const ext = safeExtension(file, 'jpg')
    const path = `${folder}/${userId}/${Date.now()}-${id}.${ext}`
    let res = await uploadWithProgress(file, {
      bucket, path, signal: ac.signal, expectedUserId: userId,
      onProgress: (f) => {
        if (!mounted.current || !isCurrent(id, attempt)) return
        armWatchdog(id, attempt)
        patch(id, { progress: f })
      },
    })
    // No session token in this context → fall back to the fetch-based helper
    // (no progress bar, but the upload still works). ONLY for the PUBLIC photos and videos buckets, which the helper writes to and
    // builds public URLs for: the private movement-documents bucket must never fall back (it would land in a public bucket or get a
    // wrong URL), so it fails retryably instead and nothing is written. A SESSION_TIMEOUT (hung auth lock) does NOT take this path:
    // uploadPhotoDirect goes through supabase-js storage, which waits on the same lock.
    if (!res.ok && res.error === 'NO_SESSION' && isCurrent(id, attempt)) {
      if (bucket === 'movement-documents') {
        res = { ok: false, error: 'Your session has expired. Sign in again and retry.' }
      } else {
        // expectedUserId: the helper re-checks the browser session and refuses another account (never uploads for it).
        const fb = await uploadPhotoDirect(file, userId, folder, bucket, userId)
        res = fb.ok ? { ok: true, url: fb.url } : {
          ok: false, error: fb.error,
          ...(fb.rejected ? { rejected: fb.rejected } : {}),
          ...(fb.accountMismatch ? { accountMismatch: true as const } : {}),
          ...(fb.sessionTimeout ? { sessionTimeout: true as const } : {}),
          ...(fb.missingUserId ? { missingUserId: true as const } : {}),
        }
      }
    }
    // Abandoned (watchdog fired, retried, removed or reset) — a late answer must not touch state.
    if (!isCurrent(id, attempt)) return
    clearWatchdog(id)
    clearTimedRetry(id)
    aborters.current.delete(id)
    if (!mounted.current) return
    const wasAuto = autoRetryAttempts.current.get(id) === attempt
    if (wasAuto) autoRetryAttempts.current.delete(id)
    if (res.ok) {
      reconnectSeen.current.delete(id)
      if (wasAuto) reportUploadRecovery('auto_retry_ok', userId)
      patch(id, { status: 'done', progress: 1, url: res.url, autoRetryExhausted: undefined })
    }
    else if (res.stalled) patch(id, { status: 'error', error: res.error, errorCode: 'stalled', ...noteRecoverableFailure(id) })
    else if (res.network) patch(id, { status: 'error', error: res.error, errorCode: 'network', ...noteRecoverableFailure(id) })
    else if (res.accountMismatch) { reconnectSeen.current.delete(id); patch(id, { status: 'error', error: res.error, errorCode: 'account' }) }
    else if (res.sessionTimeout) patch(id, { status: 'error', error: res.error, errorCode: 'session', ...noteRecoverableFailure(id) })
    else if (res.missingUserId) { reconnectSeen.current.delete(id); patch(id, { status: 'error', error: res.error, errorCode: 'signin' }) }
    else if (res.rejected) { reconnectSeen.current.delete(id); patch(id, { status: 'error', error: res.error, errorCode: 'rejected' }) }
    else { reconnectSeen.current.delete(id); if (res.error !== 'Upload cancelled') patch(id, { status: 'error', error: res.error }) }
  }, [bucket, folder, userId, patch, armWatchdog, clearWatchdog, clearTimedRetry, isCurrent, noteRecoverableFailure])

  const compressAndUpload = useCallback(async (id: string, original: File) => {
    const run = beginAttempt(id)
    let toUpload = original
    if (!skipCompression) {
      try {
        toUpload = await compressImage(original)
      } catch {
        if (!mounted.current || !isCurrent(id, run.attempt)) return
        clearWatchdog(id)
        reconnectSeen.current.delete(id)
        // Compression runs on the phone (no server call, no sign-in involved), so the text names the photo, not the connection.
        patch(id, { status: 'error', error: PHOTO_PROCESS_FAILED_TEXT, errorCode: 'rejected' })
        return
      }
    }
    if (!mounted.current) return
    // Replaced/removed during the (possible) compression gap — don't ghost-upload.
    // Also abandoned if the watchdog already gave up on this attempt.
    if (!liveIds.current.has(id) || !isCurrent(id, run.attempt)) return
    if (toUpload.size > maxBytes) {
      const mb = (maxBytes / 1048576).toFixed(0)
      clearWatchdog(id)
      reconnectSeen.current.delete(id)
      patch(id, { status: 'error', error: `File is too large (${(toUpload.size / 1048576).toFixed(1)} MB, max ${mb} MB).`, errorCode: 'rejected' })
      return
    }
    // The `photos` bucket (and the private movement-documents bucket, same list) enforces a MIME allow-list; say so up front rather than after a doomed upload.
    if ((bucket === 'photos' || bucket === 'movement-documents') && !(PHOTOS_ALLOWED_MIME as readonly string[]).includes(contentTypeFor(toUpload))) {
      clearWatchdog(id)
      reconnectSeen.current.delete(id)
      patch(id, { status: 'error', error: PHOTO_BAD_TYPE_MESSAGE, errorCode: 'rejected' })
      return
    }
    // Same for `videos`: an image (or anything else) never belongs there.
    if (bucket === 'videos' && !(VIDEOS_ALLOWED_MIME as readonly string[]).includes(contentTypeFor(toUpload))) {
      clearWatchdog(id)
      reconnectSeen.current.delete(id)
      patch(id, { status: 'error', error: VIDEO_BAD_TYPE_MESSAGE, errorCode: 'rejected' })
      return
    }
    patch(id, { file: toUpload })
    void startUpload(id, toUpload, run)
  }, [skipCompression, maxBytes, bucket, patch, startUpload, beginAttempt, isCurrent, clearWatchdog])

  const addFiles = useCallback((files: File[]) => {
    const incoming = files.filter((f) => f && f.size > 0)
    if (!incoming.length) return
    dirty.current = true
    const made = incoming.map((file) => {
      const isImage = file.type.startsWith('image/') || IMAGE_RE.test(file.name)
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined
      const item: UploadItem = { id: nextId(), name: file.name, status: 'compressing', progress: 0, isImage, previewUrl, file }
      return { item, file }
    })
    const toProcess = multiple ? made : [made[0]]
    // Maintain liveIds synchronously (single mode forgets the replaced ids).
    if (!multiple) liveIds.current.clear()
    toProcess.forEach((m) => liveIds.current.add(m.item.id))
    setItems((cur) => {
      if (multiple) return [...cur, ...made.map((m) => m.item)]
      cur.forEach((it) => { aborters.current.get(it.id)?.abort(); attempts.current.delete(it.id); autoRetryCounts.current.delete(it.id); autoRetryAttempts.current.delete(it.id); reconnectSeen.current.delete(it.id); clearDeferredRetry(it.id); clearTimedRetry(it.id); clearWatchdog(it.id); if (it.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(it.previewUrl) })
      return [made[0].item]
    })
    toProcess.forEach((m) => void compressAndUpload(m.item.id, m.file))
  }, [multiple, compressAndUpload, clearWatchdog, clearDeferredRetry, clearTimedRetry])

  const retry = useCallback((id: string) => {
    const it = itemsRef.current.find((x) => x.id === id)
    // A refused file (size / type / compression / storage 413-415) can never succeed, and startUpload would skip those checks and clear the code:
    // the tile would flip to a transient error and the offline queue would carry a Blob that replay fails for good (#2080). Remove / replace it instead.
    if (it?.errorCode === 'rejected') return
    if (it?.file) void startUpload(id, it.file, beginAttempt(id))
  }, [startUpload, beginAttempt])

  // Start one automatic retry of `it` if it is a live 'session'/'stalled'/'network' error tile with a file and cap left. Same
  // startUpload path as the Retry button, so the account guard (expectedUserId) is unchanged.
  const tryAutoRetry = useCallback((it: UploadItem, label: string) => {
    if (it.status !== 'error' || !it.file) return
    if (it.errorCode !== 'session' && it.errorCode !== 'stalled' && it.errorCode !== 'network') return
    if (!liveIds.current.has(it.id)) return
    const used = autoRetryCounts.current.get(it.id) ?? 0
    if (used >= MAX_AUTO_RETRIES) return
    autoRetryCounts.current.set(it.id, used + 1)
    const run = beginAttempt(it.id)
    autoRetryAttempts.current.set(it.id, run.attempt)
    addBreadcrumbLazy('upload.retry', label)
    reportUploadRecovery('auto_retry_started', userId)
    void startUpload(it.id, it.file, run)
  }, [beginAttempt, startUpload, userId])

  // Retry every eligible tile after a reconnect / return to the app. Same startUpload path as the Retry button, so the
  // account guard (expectedUserId) is unchanged. Only 'session' / 'stalled' / 'network' failures qualify; account, sign-in,
  // rejected-file and cancelled tiles never retry on their own.
  const runAutoRetry = useCallback((trigger: AutoRetryTrigger) => {
    if (!mounted.current || typeof navigator === 'undefined' || !navigator.onLine) return
    if (trigger === 'visible' && (typeof document === 'undefined' || document.visibilityState !== 'visible')) return
    for (const it of itemsRef.current) {
      // Still in flight at the reconnect: leave it, but remember it so a later session/stalled/network failure retries once.
      if ((it.status === 'compressing' || it.status === 'uploading') && liveIds.current.has(it.id)) {
        reconnectSeen.current.add(it.id)
        continue
      }
      tryAutoRetry(it, trigger === 'online' ? 'auto:online' : 'auto:visible')
    }
  }, [tryAutoRetry])
  // Always the latest closure, so the settle timer (scheduleAutoRetry) can stay stable.
  runAutoRetryRef.current = runAutoRetry

  // The deferred follow-up for ONE tile whose reconnect mark was consumed by a session/stalled/network failure. Same
  // eligibility as a reconnect pass, but it touches only `id` and marks nothing, so one reconnect can never fan out
  // into repeated retries of other tiles (and so burn their cap).
  const runDeferredRetry = useCallback((id: string) => {
    if (!mounted.current || typeof navigator === 'undefined' || !navigator.onLine) return
    const it = itemsRef.current.find((x) => x.id === id)
    if (it) tryAutoRetry(it, 'auto:deferred')
  }, [tryAutoRetry])
  runDeferredRetryRef.current = runDeferredRetry

  // The timed retry for ONE tile. Does nothing while offline or hidden (the online / visible trigger handles it then), and
  // tryAutoRetry only starts a tile that is in the error state with cap left, so an attempt already in flight is never doubled.
  const runTimedRetry = useCallback((id: string) => {
    if (!mounted.current || typeof navigator === 'undefined' || !navigator.onLine) return
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
    const it = itemsRef.current.find((x) => x.id === id)
    if (it) tryAutoRetry(it, 'auto:timer')
  }, [tryAutoRetry])
  runTimedRetryRef.current = runTimedRetry

  const remove = useCallback((id: string) => {
    dirty.current = true
    liveIds.current.delete(id)
    autoRetryCounts.current.delete(id)
    autoRetryAttempts.current.delete(id)
    reconnectSeen.current.delete(id)
    clearDeferredRetry(id)
    clearTimedRetry(id)
    aborters.current.get(id)?.abort()
    aborters.current.delete(id)
    attempts.current.delete(id)
    clearWatchdog(id)
    setItems((cur) => {
      const gone = cur.find((it) => it.id === id)
      if (gone?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(gone.previewUrl)
      return cur.filter((it) => it.id !== id)
    })
  }, [clearWatchdog, clearDeferredRetry, clearTimedRetry])

  const reset = useCallback(() => {
    liveIds.current.clear()
    aborters.current.forEach((a) => a.abort())
    aborters.current.clear()
    attempts.current.clear()
    autoRetryCounts.current.clear()
    autoRetryAttempts.current.clear()
    reconnectSeen.current.clear()
    deferredTimers.current.forEach((t) => clearTimeout(t))
    deferredTimers.current.clear()
    clearAllTimedRetries()
    watchdogs.current.forEach((t) => clearTimeout(t))
    watchdogs.current.clear()
    setItems((cur) => { cur.forEach((it) => { if (it.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(it.previewUrl) }); return [] })
    if (draftKey) removeDraft(draftKey)
  }, [draftKey, clearAllTimedRetries])

  // Restore finished urls from the draft once, in a mount effect (SSR-safe).
  useEffect(() => {
    if (restoredOnce.current || !draftKey) return
    restoredOnce.current = true
    const draft = readDraft(draftKey, ttlMs)
    const urls = draft?.data?.urls
    if (Array.isArray(urls) && urls.length) {
      setItems(urls.filter((u): u is string => typeof u === 'string').map((u) => ({
        id: nextId(), name: basename(u), status: 'done', progress: 1, url: u,
        // a private reference is not loadable as an <img src>: show the tile without a preview
        previewUrl: isPrivateRef(u) ? undefined : u, isImage: IMAGE_RE.test(u),
      })))
    }
  }, [draftKey, ttlMs])

  // Persist finished urls — only after a user interaction, so a fresh mount
  // never wipes a stored draft before the restore effect reads it.
  const urls = useMemo(() => items.filter((i) => i.status === 'done' && i.url).map((i) => i.url!), [items])
  const urlsKey = urls.join('|')
  // urlsRef always holds the latest urls so the persist effect can depend on
  // the stable urlsKey string without a stale-closure read of `urls`.
  const urlsRef = useRef(urls)
  urlsRef.current = urls
  useEffect(() => {
    if (!draftKey || !dirty.current) return
    const u = urlsRef.current
    if (u.length) writeDraft(draftKey, { urls: u }, Date.now())
    else removeDraft(draftKey)
  }, [urlsKey, draftKey])

  // Unmount: abort in-flight + revoke previews. `mounted` MUST be re-armed to
  // true in the setup, not just initialised once at useRef(true): React Strict
  // Mode (Next dev default) runs mount → cleanup → mount, so the mount-time
  // cleanup flips it to false and a setup that didn't reset it would leave it
  // false for the component's whole life — every `if (!mounted.current) return`
  // guard (compressAndUpload / startUpload) then short-circuits and an upload
  // never leaves the `compressing` state. Prod doesn't double-invoke, which is
  // why this only ever bit dev / the e2e suite.
  useEffect(() => {
    mounted.current = true
    // The Maps are stable (never reassigned), so capture them here as the
    // exhaustive-deps rule asks. itemsRef is deliberately read at cleanup time:
    // it must hold the latest items, not the mount-time snapshot.
    const abortMap = aborters.current
    const watchdogMap = watchdogs.current
    const seen = reconnectSeen.current
    const deferred = deferredTimers.current
    const timed = timedTimers.current
    return () => {
      mounted.current = false
      seen.clear()
      deferred.forEach((t) => clearTimeout(t))
      deferred.clear()
      timed.forEach((t) => clearTimeout(t))
      timed.clear()
      abortMap.forEach((a) => a.abort())
      watchdogMap.forEach((t) => clearTimeout(t))
      watchdogMap.clear()
      itemsRef.current.forEach((it) => { if (it.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(it.previewUrl) })
    }
  }, [])

  // Auto-retry on reconnect: 'online', or a return to the app while online (see scheduleAutoRetry). Listeners and the
  // timer are torn down on unmount.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = () => scheduleAutoRetry('online')
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) scheduleAutoRetry('visible')
      else if (document.visibilityState !== 'visible') clearAllTimedRetries()
    }
    // Offline: drop the pending timed retries; the 'online' trigger takes over when the phone is back.
    const onOffline = () => clearAllTimedRetries()
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      document.removeEventListener('visibilitychange', onVisibility)
      if (autoRetryTimer.current !== null) { clearTimeout(autoRetryTimer.current); autoRetryTimer.current = null }
    }
  }, [scheduleAutoRetry, clearAllTimedRetries])

  const pending = items.some((i) => i.status === 'compressing' || i.status === 'uploading')
  const hasError = items.some((i) => i.status === 'error')
  // An ALLOW-LIST of known-permanent causes: replay retries everything except a storage rejection, so an unknown or absent code (a 429/503) is sendable.
  const hasUnsendableError = items.some((i) => i.status === 'error' && (i.errorCode === 'rejected' || i.errorCode === 'account' || i.errorCode === 'signin'))
  return { items, urls, pending, hasError, hasUnsendableError, addFiles, retry, remove, reset }
}
