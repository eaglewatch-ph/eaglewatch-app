'use client'

// Browser-direct photo uploads to the Supabase `photos` bucket.
// Forms that previously embedded the file in a server-action FormData
// (browser → Vercel server → Supabase) make the user wait through two
// network hops; uploading from the browser directly is one hop and halves
// the wall-clock submit time on mobile. The companion server action then
// just needs the resulting `photo_url` (or `photo_urls`) string.

import { classifyStorageError, contentTypeFor, hasNoRecognisedType, storageRejectionMessage, type StorageRejection } from '@/lib/storage/photo-bucket-limits'
import { VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'
import { uploadWithToken } from '@/lib/storage/upload-with-token'
import { uploadThumbBestEffort } from '@/lib/storage/make-thumbnail'
import { safeExtension } from '@/lib/storage/safe-extension'
import { createClient } from '@/lib/supabase/client'
import { GET_SESSION_TIMEOUT_MS, getSessionTimeBoxed } from '@/lib/supabase/auth-lock-health'
import { ACCOUNT_CHANGED_MESSAGE, SESSION_TIMEOUT_MESSAGE, recordUploadSessionHang } from '@/lib/storage/upload-photo-xhr'
import { MISSING_USER_ID_MESSAGE, isBlankUserId, noteMissingUserId } from '@/lib/storage/missing-user-id'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery } from '@/lib/monitoring/report-upload-recovery'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { mediaPath } from '@/lib/storage/media-ref'

// `accountMismatch` / `sessionTimeout` are only ever set when the caller passed `expectedUserId` (see below).
// `missingUserId`: a blank `userId` / `expectedUserId` was passed, so nothing was requested (retryable once signed in).
// `rejected`: storage refused the file for its size or type (same classification as the XHR transport's `rejected`): it will never succeed.
export type UploadResult =
  | { ok: true; url: string }
  | { ok: false; error: string; rejected?: StorageRejection; accountMismatch?: true; sessionTimeout?: true; missingUserId?: true }

export type MultiUploadResult =
  | { ok: true; urls: string[] }
  | { ok: false; error: string }

/**
 * Upload a single photo. Returns the app's photo link on success.
 *
 * @param file   The compressed file (run through compressImage first).
 * @param userId Authenticated user's id — included in the storage path so the
 *               same scheme as the legacy server-side upload is preserved. Empty/blank fails closed
 *               (`missingUserId`, nothing requested): it would write to `<folder>//...`.
 * @param folder Top-level folder inside the `photos` bucket
 *               (e.g. `sa-inspections-sp`, `guard-soundoffs`,
 *               `sa-critical-incidents`). The folder choice has no security
 *               implication (the bucket-wide INSERT policy authorizes any
 *               authenticated user); it's purely for organization + later
 *               cleanup.
 * @param bucket `photos` (default; the other ~30 callers) or `videos` (useEagerUploads' NO_SESSION fallback for
 *               a `bucket: 'videos'` uploader). Routes the upload AND the returned link.
 * @param expectedUserId When set (useEagerUploads' NO_SESSION fallback), the browser session is re-checked first and the
 *               upload happens ONLY for a session of exactly this user, and WITH that session's own access token (a plain
 *               fetch, like upload-photo-xhr.ts): supabase-js storage would read the session again, un-time-boxed, so a
 *               sign-in as another account in between could send ITS token for this user's folder.
 *               Another account -> `accountMismatch`; nobody signed in or a hung auth lock -> a plain failure
 *               (`sessionTimeout` on a timeout, recorded as a hang like every other caller). Nothing is uploaded in any of
 *               these cases. Passed but empty/blank -> `missingUserId` (a blank id never switches the check off).
 */
export async function uploadPhotoDirect(
  file: File,
  userId: string,
  folder: string,
  bucket: 'photos' | 'videos' = 'photos',
  expectedUserId?: string,
): Promise<UploadResult> {
  if (!file || file.size === 0) return { ok: false, error: 'No file' }
  // Fail closed (#1940), also for a non-string id (a cast / JS caller; isBlankUserId lets undefined through for the optional expectedUserId): checked before the client is even created, so no session lookup or request happens.
  if (typeof userId !== 'string' || isBlankUserId(userId) || isBlankUserId(expectedUserId)) {
    noteMissingUserId('fallback:missing-user-id')
    return { ok: false, error: MISSING_USER_ID_MESSAGE, missingUserId: true }
  }
  // A type-less pick with no recognised video extension is refused here, as everywhere else (#1972): no guessed type, no request.
  // `rejected`: a permanent refusal, like the XHR transport's same check (the eager uploader keeps it sticky and off the offline queue, #2080).
  if (bucket === 'videos' && hasNoRecognisedType(file)) return { ok: false, error: VIDEO_BAD_TYPE_MESSAGE, rejected: 'bad-type' }
  const supabase = createClient()
  let verifiedToken: string | undefined
  if (expectedUserId !== undefined) {
    // Fails at the time box, so a token-refresh wait is not sat out: onLateHang records the hang if the same call is
    // still pending online once auth-js's refresh budget has passed ('slow' itself is not recorded).
    const got = await getSessionTimeBoxed(supabase, {
      timeoutMs: GET_SESSION_TIMEOUT_MS,
      // Constant labels only (hard rule h14). Both notes are withdrawn if the same call settles later.
      onLateHang: () => recordUploadSessionHang('fallback:late-getsession-timeout', expectedUserId),
      onTimeout: () => recordUploadSessionHang('fallback:getsession-timeout', expectedUserId),
    })
    if (got === 'timeout' || got === 'slow') return { ok: false, error: SESSION_TIMEOUT_MESSAGE, sessionTimeout: true }
    if (typeof got !== 'object' || !got.session?.access_token) return { ok: false, error: SESSION_TIMEOUT_MESSAGE }
    if (got.session.user?.id !== expectedUserId) {
      // Constant labels only (hard rule h14). Same tag as the main path's session mismatch.
      addBreadcrumbLazy('upload.token', 'fallback:user-mismatch')
      reportUploadRecovery('session_user_mismatch', expectedUserId)
      return { ok: false, error: ACCOUNT_CHANGED_MESSAGE, accountMismatch: true }
    }
    verifiedToken = got.session.access_token
  }
  const ext = safeExtension(file, 'jpg')
  const path = `${folder}/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
  // supabase-js returns `{ error }` for HTTP-level failures, but a raw
  // transport drop (flaky mobile network — common for field guards) throws a
  // `TypeError: network error` / `Failed to fetch` out of fetch instead. Catch
  // it so the helper NEVER throws: every caller (~30 forms) checks `res.ok`
  // and shows a friendly message, but only if we hand them a result object.
  // An uncaught throw here bubbles to the React error boundary and the guard
  // loses their entries.
  // Name-derived type for a type-less pick; when nothing says otherwise 'image/jpeg' (the historic default) for photos.
  // (A type-less, unrecognised video never gets here: refused above.)
  const derived = contentTypeFor(file)
  const contentType = derived === 'application/octet-stream' ? 'image/jpeg' : derived
  try {
    const failure = verifiedToken
      ? await uploadWithToken(bucket, path, file, contentType, verifiedToken)
      : (await supabase.storage.from(bucket).upload(path, file, { contentType })).error
    if (failure) {
      const rejected = classifyStorageError(failure as { message?: string; status?: unknown; statusCode?: unknown })
      return { ok: false, error: rejected ? storageRejectionMessage(rejected, bucket) : failure.message, ...(rejected ? { rejected } : {}) }
    }
  } catch (e) {
    return { ok: false, error: actionFailureText(e, failedText(`Uploading the ${bucket === 'videos' ? 'video' : 'photo'}`)) }
  }
  const url = mediaPath({ bucket, key: path })
  // Photo thumbnail (part B), best effort and off the result path; also the NO_SESSION fallback of the eager uploader. Photos only.
  // With the NO_SESSION fallback's verified token the thumbnail is sent with that same token (never a second, un-time-boxed session read).
  if (bucket === 'photos') void uploadThumbBestEffort(file, 'photos', path, verifiedToken ? { token: verifiedToken } : {})
  return { ok: true, url }
}

/**
 * Upload multiple photos in parallel. Returns the URLs in the same order as
 * the input files. Fails fast on the first upload error.
 */
export async function uploadPhotosDirect(
  files: File[],
  userId: string,
  folder: string,
): Promise<MultiUploadResult> {
  const valid = files.filter((f) => f && f.size > 0)
  if (valid.length === 0) return { ok: true, urls: [] }
  const results = await Promise.all(valid.map((f) => uploadPhotoDirect(f, userId, folder)))
  const failed = results.find((r) => !r.ok) as Extract<UploadResult, { ok: false }> | undefined
  if (failed) return { ok: false, error: failed.error }
  return { ok: true, urls: (results as Array<Extract<UploadResult, { ok: true }>>).map((r) => r.url) }
}
