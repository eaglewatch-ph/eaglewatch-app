'use client'

// Browser-direct upload to a Supabase Storage bucket WITH progress.
// supabase-js `.upload()` uses fetch, which gives no upload-progress events;
// this replicates the same POST it makes (raw file body, x-upsert:false,
// content-type = contentTypeFor(file)) over XMLHttpRequest so `upload.onprogress` fires.
// Auth is the user's `authenticated` JWT (Authorization: Bearer) + the anon
// apikey — which satisfies the open INSERT policy on the `photos` / `videos`
// buckets (admin-gated for `client-logos`; no signed URL needed). Mirrors upload-photo.ts: NEVER throws.

import { createClient } from '@/lib/supabase/client'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery } from '@/lib/monitoring/report-upload-recovery'
import { MISSING_USER_ID_MESSAGE, isBlankUserId, noteMissingUserId } from '@/lib/storage/missing-user-id'
import {
  SERVER_TOKEN_TIMEOUT_MS, SESSION_SKIP_WINDOW_MS, fetchServerToken, noteSessionTimedOut, shouldSkipBrowserSession,
} from '@/lib/storage/upload-token-client'
import { GET_SESSION_TIMEOUT_MS, getSessionTimeBoxed, noteAuthLockHang } from '@/lib/supabase/auth-lock-health'
import {
  classifyStorageRejection, contentTypeFor, hasNoRecognisedType, storageRejectionMessage, type StorageRejection,
} from '@/lib/storage/photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'
import { uploadThumbBestEffort } from '@/lib/storage/make-thumbnail'
import { MOVEMENT_DOCUMENTS_BUCKET, privateRef } from '@/lib/movements/attachment-ref'
import { mediaPath } from '@/lib/storage/media-ref'

export type XhrUploadResult =
  // `url` is the app's own link for photos / videos, the public URL for client-logos, or the stored reference
  // `movement-documents/<path>` of that private bucket (never a URL).
  | { ok: true; url: string }
  // `rejected` is set when storage refused the file for its size or type: the
  // same file will never succeed, so a retry loop (offline queue) must stop.
  // `stalled`: no upload event for UPLOAD_STALL_MS and we aborted (retryable; NOT a user cancel).
  // `sessionTimeout`: neither the browser session nor the server could produce a token in time (retryable).
  // `accountMismatch`: the signed-in account (browser session or server token) is not the one this upload is for, so
  // no token was used (retryable once the right account is signed in; never the NO_SESSION fallback). The fallback itself
  // (uploadPhotoDirect, called with expectedUserId) re-checks the session user, so even a NO_SESSION that turns into a
  // sign-in as someone else never uploads for them.
  // `missingUserId`: expectedUserId was passed but empty, so nothing was requested (retryable once signed in; never the NO_SESSION fallback).
  // `network`: the request itself failed (xhr.onerror: connection lost / reset, no HTTP reply at all). Retryable once the
  // signal is back; HTTP-status failures and size/type refusals never carry it.
  // `denied`: storage refused the insert under row-level security (#724). What that means depends on the bucket's policy.
  | { ok: false; error: string; rejected?: StorageRejection; stalled?: true; sessionTimeout?: true; accountMismatch?: true; missingUserId?: true; network?: true; denied?: true }

// getSession() can hang forever when supabase-js's auth lock is stuck (see lib/supabase/client.ts), so it is time-boxed.
export const SESSION_TIMEOUT_MS = GET_SESSION_TIMEOUT_MS
// Server fallback (abortable fetch to /api/storage/upload-token) — a network round trip, so a little longer.
export { SERVER_TOKEN_TIMEOUT_MS, SESSION_SKIP_WINDOW_MS }
// No progress / load / error event for this long -> the transfer is dead; abort so the caller can offer Retry.
export const UPLOAD_STALL_MS = 60_000

export const SESSION_TIMEOUT_MESSAGE = 'Could not confirm your sign-in. Please try again.'
export { MISSING_USER_ID_MESSAGE }
export const ACCOUNT_CHANGED_MESSAGE = 'This phone is now signed in to a different account. Sign in again as the account that took this photo, then retry.'
export const UPLOAD_STALLED_MESSAGE = 'Upload stalled. Check your signal and try again.'

// A getSession() that hung (a real timeout, or still pending online past the refresh budget): open the upload skip window,
// show the reload prompt (components/auth/AuthLockHangBanner.tsx) and report it. Constant labels only (hard rule h14).
// Shared with the NO_SESSION fallback (upload-photo.ts), which labels its own breadcrumb.
// Returns the undo for a hang that only looked like one (the same getSession() settled later; getSessionTimeBoxed runs it
// via onLateHang / onTimeout): it withdraws this note. The skip window closes by itself when the flag goes down
// (upload-token-client.ts). The timeout tag is not withdrawn; the undo adds a 'getsession_hang_recovered' tag (stuck ≈ getsession_timeout − getsession_hang_recovered, per page load).
export function recordUploadSessionHang(breadcrumb: string, userId?: string): () => void {
  noteSessionTimedOut()
  const withdraw = noteAuthLockHang('upload')
  addBreadcrumbLazy('upload.token', breadcrumb)
  reportUploadRecovery('getsession_timeout', userId)
  return () => {
    withdraw()
    reportUploadRecovery('getsession_hang_recovered', userId)
  }
}

// Browser session first (fast path); if it hangs or throws, ask the server (cookie-based client, no browser lock).
// null session = answered quickly with nobody signed in -> 'none' (caller keeps the NO_SESSION fallback).
// 'account-mismatch': a session / token exists but belongs to someone other than `expectedUserId` (shared phones): never used.
async function resolveToken(
  supabase: ReturnType<typeof createClient>, signal?: AbortSignal, expectedUserId?: string,
): Promise<{ token: string } | 'none' | 'timeout' | 'aborted' | 'account-mismatch'> {
  if (!shouldSkipBrowserSession()) {
    // The server token below must start at SESSION_TIMEOUT_MS, so a token-refresh wait is not sat out here: onLateHang
    // records the hang if the same call is still pending online once auth-js's refresh budget has passed.
    const got = await getSessionTimeBoxed(supabase, {
      timeoutMs: SESSION_TIMEOUT_MS, signal,
      // Constant labels only (hard rule h14). Each note is withdrawn if the same call settles later (it was only slow).
      onLateHang: () => recordUploadSessionHang('getsession:late-timeout', expectedUserId),
      onTimeout: () => recordUploadSessionHang('getsession:timeout', expectedUserId),
    })
    if (got === 'aborted') return 'aborted' // a session that arrives after the abort never starts an upload
    if (typeof got === 'object') {
      const { session } = got
      if (!session?.access_token) return 'none'
      if (expectedUserId !== undefined && session.user?.id !== expectedUserId) {
        // Same refusal as a server-side mismatch; no server fallback (it would only reveal the same other account).
        addBreadcrumbLazy('upload.token', 'getsession:user-mismatch')
        reportUploadRecovery('session_user_mismatch', expectedUserId)
        return 'account-mismatch'
      }
      return { token: session.access_token }
    }
    // Constant labels only (hard rule h14) — never the exception text. A 'timeout' was already recorded by onTimeout above.
    if (got === 'slow') {
      // Offline, or a token refresh is in flight: the server token below rescues the upload, but this is not (yet) a stuck
      // lock (no skip window, no hang banner, no hang tag). If it is still pending online past the refresh budget,
      // onLateHang above records it.
      addBreadcrumbLazy('upload.token', 'getsession:slow')
    } else if (got === 'threw') {
      addBreadcrumbLazy('upload.token', 'getsession:threw')
      reportUploadRecovery('getsession_threw', expectedUserId)
    }
  }
  // Concurrent callers share one request; it is abortable on the timeout and on `signal` (upload-token-client.ts).
  const r = await fetchServerToken(signal, expectedUserId)
  if (r === 'aborted') return 'aborted'
  if (r === 'user-mismatch') return 'account-mismatch'
  return typeof r === 'string' ? 'timeout' : r
}

const LOGIN_CHECK_TIMEOUT_MS = 10_000

/**
 * Is this account's login still active? Asked before sending a photo storage may refuse only after the whole body is up (#760).
 * NEVER throws: only a plain true / false from the database counts, everything else (no token, another account, timeout, any
 * other reply) is 'unknown'.
 */
export async function checkLoginActive(
  { expectedUserId, signal }: { expectedUserId: string; signal?: AbortSignal },
): Promise<'active' | 'inactive' | 'unknown'> {
  const request = new AbortController()
  const abort = () => request.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const resolved = await resolveToken(createClient(), signal, expectedUserId)
    if (typeof resolved === 'string' || signal?.aborted) return 'unknown'
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(abort, LOGIN_CHECK_TIMEOUT_MS)
    const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/is_active_user`, {
      method: 'POST',
      headers: { authorization: `Bearer ${resolved.token}`, apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, 'content-type': 'application/json' },
      body: '{}',
      signal: request.signal,
    })
    if (res.status !== 200) return 'unknown'
    const body: unknown = await res.json()
    return body === true ? 'active' : body === false ? 'inactive' : 'unknown'
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

// Matched on the body's message, not the status: an expired token is also answered 403 "Unauthorized".
function isRowPolicyRefusal(body: string): boolean {
  try {
    const message = (JSON.parse(body) as { message?: unknown } | null)?.message
    return typeof message === 'string' && /row-level security/i.test(message)
  } catch {
    return false
  }
}

export interface XhrUploadOpts {
  bucket: 'photos' | 'videos' | 'movement-documents' | 'client-logos'
  /** Full object path within the bucket, e.g. `uir/<userId>/<ts>-<id>.jpg`. */
  path: string
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
  /** The account this upload is for. If set, a server-issued token for any other user is refused (shared phones).
   *  Omit it only when there is no account to check; passed but empty/blank fails closed (`missingUserId`). */
  expectedUserId?: string
}

export async function uploadWithProgress(file: File, opts: XhrUploadOpts): Promise<XhrUploadResult> {
  // Fail closed (#1940): an empty id must not switch the account check off. Nothing is looked up or sent.
  if (isBlankUserId(opts.expectedUserId)) {
    noteMissingUserId('getsession:missing-user-id')
    return { ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true }
  }
  // A type-less, unrecognised video is refused before any token lookup (#1972): the bucket would refuse octet-stream anyway, and `rejected`
  // stops an offline-queue retry loop for a file that can never succeed.
  if (opts.bucket === 'videos' && hasNoRecognisedType(file)) return { ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' }
  const supabase = createClient()
  const resolved = await resolveToken(supabase, opts.signal, opts.expectedUserId)
  if (resolved === 'aborted') return { ok: false, error: 'Upload cancelled' }
  if (resolved === 'account-mismatch') return { ok: false, error: ACCOUNT_CHANGED_MESSAGE, accountMismatch: true }
  if (resolved === 'timeout') return { ok: false, error: SESSION_TIMEOUT_MESSAGE, sessionTimeout: true }
  if (resolved === 'none') return { ok: false, error: 'NO_SESSION' } // caller may fall back to upload-photo.ts
  const { token } = resolved

  const base = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  const endpoint = `${base}/storage/v1/object/${opts.bucket}/${opts.path.split('/').map(encodeURIComponent).join('/')}`

  return new Promise<XhrUploadResult>((resolve) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    const done = (r: XhrUploadResult) => {
      if (settled) return
      settled = true
      clearTimeout(stallTimer)
      resolve(r)
    }
    // Every upload/response event re-arms the stall timer; silence for UPLOAD_STALL_MS aborts the request.
    // done() runs first so xhr.onabort's 'Upload cancelled' is a no-op (the hook ignores that string).
    const armStall = () => {
      if (settled) return
      clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        addBreadcrumbLazy('upload.stall', 'xhr:stalled')
        reportUploadRecovery('xhr_stalled', opts.expectedUserId)
        done({ ok: false, error: UPLOAD_STALLED_MESSAGE, stalled: true })
        try { xhr.abort() } catch { /* ignore */ }
      }, UPLOAD_STALL_MS)
    }

    xhr.open('POST', endpoint, true)
    xhr.setRequestHeader('authorization', `Bearer ${token}`)
    xhr.setRequestHeader('apikey', anon)
    xhr.setRequestHeader('x-upsert', 'false')
    xhr.setRequestHeader('cache-control', 'max-age=3600')
    // Always send a type: without one storage reads the body as octet-stream and
    // a bucket MIME allow-list rejects it (HEIC/PDF picks can have an empty type).
    xhr.setRequestHeader('content-type', contentTypeFor(file))

    xhr.upload.onprogress = (e) => {
      armStall()
      if (e.lengthComputable && opts.onProgress) opts.onProgress(e.loaded / e.total)
    }
    // Body fully sent -> now waiting on the server's reply; same silence window applies.
    xhr.upload.onload = armStall
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const url = opts.bucket === MOVEMENT_DOCUMENTS_BUCKET
          ? privateRef(opts.path)
          : opts.bucket === 'client-logos'
            ? supabase.storage.from('client-logos').getPublicUrl(opts.path).data.publicUrl
            : mediaPath({ bucket: opts.bucket, key: opts.path })
        // Photo thumbnail (part B): after the original is stored, off the result path. This is the one transport the eager uploader AND the
        // offline queue replay share, so both get thumbnails. uploadThumbBestEffort refuses every bucket/key that gets none and never rejects.
        if (opts.bucket === 'photos') void uploadThumbBestEffort(file, opts.bucket, opts.path, { token })
        done({ ok: true, url })
      } else {
        // storage-api reports size/type refusals as HTTP 400 + JSON {statusCode:"413"|"415"}.
        const rejected = classifyStorageRejection(xhr.status, xhr.responseText ?? '')
        if (rejected) { done({ ok: false, error: storageRejectionMessage(rejected, opts.bucket), rejected }); return }
        const denied = isRowPolicyRefusal(xhr.responseText ?? '')
        done({ ok: false, error: `Upload failed (${xhr.status}). Check your connection and try again.`, ...(denied && { denied: true as const }) })
      }
    }
    xhr.onerror = () => done({ ok: false, error: 'Could not upload — check your connection and try again.', network: true })
    xhr.onabort = () => done({ ok: false, error: 'Upload cancelled' })

    if (opts.signal) {
      if (opts.signal.aborted) { done({ ok: false, error: 'Upload cancelled' }); return }
      opts.signal.addEventListener('abort', () => { try { xhr.abort() } catch { /* ignore */ } }, { once: true })
    }
    armStall()
    try { xhr.send(file) } catch { done({ ok: false, error: 'Could not start upload.' }) }
  })
}
