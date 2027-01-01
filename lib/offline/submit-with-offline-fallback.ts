'use client'

// lib/offline/submit-with-offline-fallback.ts
// The form-side entry point (spec §4.5). A migrated form calls this INSTEAD of
// its inline submit; it wraps the existing online happy path and adds the
// offline / dropped-mid-flight branch. The online behavior is unchanged:
//   - online success (redirect)        → rethrow NEXT_REDIRECT so Next navigates
//   - online "signed out" answer        → throw SignedOutError (nothing was saved; the form stays mounted, shows a message and keeps the report)
//   - online success (res.ok)          → return { queued:false }
//   - online validation error (no throw)→ the form's own handler shows it
//   - online network failure mid-flight → enqueue (client_submission_id makes a
//                                          later "the request actually landed"
//                                          a safe no-op on replay)
//   - definitely offline               → skip the network, enqueue
// In PR3a NO form calls this yet (wired in PR3b) — it is unit-tested here.

import { isOnline } from './use-online-status'
import { enqueue, noteSaveSucceeded, type QueueItem } from './queue'
import { isNextRedirect, isNetworkError } from './queue-handlers'
import { isSignedOut } from '@/lib/auth/signed-out'
import { SignedOutError } from './signed-out-error'
import { showQueuedToast } from './queued-toast'
import { draftClearTargets } from './replay-draft-clear'
import { pageDraftData } from '@/lib/forms/draft-storage'

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

export interface SubmitWithOfflineFallbackOpts {
  formId: string
  userId: string
  /** Minted ONCE by the form and ALSO sent in the online submit, so a replay
   *  of an online request that landed-but-lost-its-response is idempotent. */
  clientSubmissionId: string
  /** The form's existing online submit (throws NEXT_REDIRECT on redirect success, returns on validation error).
   *  A normal return is NOT a save (validation / rate-limit / duplicate also return), so a form whose success path
   *  returns instead of redirecting must return `{ saved: true }` there; only that (or NEXT_REDIRECT) tells the
   *  offline queue the phone is working and resets its retry streak (#2022). */
  online: () => Promise<void | { saved: true }>
  /** Builds the queue payload from the form's current state (text + doneUrls + pendingPhotos blobs). */
  buildQueueItem: () => BuiltItem
  /** Writes a waiting autosave to the draft now. Always called with `true`, which leaves another tab's draft in place (see
   *  writeDraft): at Submit, before the drafts are copied, and just before and after the report is stored, so an edit typed
   *  meanwhile stays as the draft while the slot is still this page's. A form that locks its fields while saving flushes itself
   *  with `true`, before the lock. */
  flushDraft?: (atSubmit?: boolean) => void
  /** EagerUploader still uploading — block submit while online. */
  hasPendingUpload: boolean
  /** A photo errored AND we're online — block so the user fixes it first. */
  hasUploadError: boolean
  /** A photo errored for a KNOWN-PERMANENT cause (an allow-list, the hook's `hasUnsendableError`: 'rejected' = too large / wrong type /
   *  compression / storage 413-415, 'account', 'signin'): block it ONLINE AND OFFLINE, because replay fails the whole report only on a storage
   *  rejection (run-queue treats `res.rejected` as permanent). A transient error (network, stalled, session, or an HTTP 429/503 with no code)
   *  is NOT this: replay retries it, so it queues with its Blob offline (#2080). */
  hasUnsendablePhoto?: boolean
}

// NOTE: enqueue() throws an OfflineQueueError when the report cannot be saved on
// the phone, for reasons it distinguishes — 'QUEUE_UNAVAILABLE' (site data blocked,
// so no database exists), 'QUEUE_RETRY' (a transient fault, a second tap can save),
// 'QUEUE_STUCK' (the same transient fault again: keep the page open, send with signal)
// or 'QUEUE_FULL' (quota, spec §9). Callers
// must catch it and pass it through offlineSaveErrorMessage() (./offline-save-error),
// which words each correctly; blaming a full disk for a blocked origin sends the
// guard to delete photos over a browser setting. PR4's draft preserves the typed
// text regardless.
async function enqueueFrom(opts: SubmitWithOfflineFallbackOpts, atSubmit: Record<string, string>): Promise<void> {
  const built = opts.buildQueueItem()
  // The form's drafts as they stood at Submit, the moment the payload describes, so a later send clears those and not a newer
  // half-typed report (#776). Drafts are typed text and photo links (photo bytes ride pendingPhotos), so the data itself is kept.
  // Always stored, empty when there is none: only a row queued by the older app has no copy.
  const { exact, prefixes } = draftClearTargets(built)
  const draftCopy = Object.fromEntries(
    Object.entries(atSubmit).filter(([key]) => exact.includes(key) || prefixes.some((p) => key.startsWith(p))),
  )
  opts.flushDraft?.(true) // an edit made since Submit is not in this report: written to the draft, it differs from the copy
  await enqueue({
    ...built,
    draftCopy,
    id: crypto.randomUUID(),
    clientSubmissionId: opts.clientSubmissionId,
  })
  opts.flushDraft?.(true) // typed while the row was being stored: the queued screen drops an autosave still waiting
  showQueuedToast()
}

export async function submitWithOfflineFallback(
  opts: SubmitWithOfflineFallbackOpts,
): Promise<{ queued: boolean; blocked?: boolean }> {
  // Never queue a photo the queue could not send later, whatever the signal.
  if (opts.hasUnsendablePhoto) return { queued: false, blocked: true }
  // Taken before the online attempt: a form's fields can stay editable while it is pending.
  opts.flushDraft?.(true)
  const atSubmit = pageDraftData()
  if (isOnline()) {
    // Online-only gates: don't submit while a photo is mid-upload or errored.
    if (opts.hasPendingUpload || opts.hasUploadError) {
      return { queued: false, blocked: true }
    }
    try {
      const result = await opts.online()
      // Only a confirmed save resets the retry streak: a normal return is also the validation / rate-limit path (#2022).
      if (result && result.saved) noteSaveSucceeded()
      return { queued: false }
    } catch (e) {
      // "Signed out" is the server finding no user BEFORE it wrote anything (#2034): either the action's own thrown
      // signed-out Error, or the middleware's 401 text/plain (the common expired-session case). Neither navigates, so the
      // form stays mounted. Not a save (no streak reset, no navigation as if filed) and not queued: the signed-out phone
      // owns no queue (enqueue would refuse).
      if (isSignedOut(e)) throw new SignedOutError()
      if (isNextRedirect(e)) {                // success → let Next navigate
        noteSaveSucceeded()                   // a redirect is the saved path: the phone is working (#2022)
        throw e
      }
      if (isNetworkError(e)) {                // dropped mid-flight → queue
        await enqueueFrom(opts, atSubmit)
        return { queued: true }
      }
      throw e                                 // validation/auth/unknown → surface
    }
  }
  // Definitely offline: skip the network entirely. An offline photo rides as a
  // Blob in pendingPhotos (buildQueueItem includes it), so a TRANSIENT upload error
  // (stalled / session / network / an HTTP 429-503) is ignored here; a known-permanent one (hasUnsendablePhoto)
  // was already blocked above.
  await enqueueFrom(opts, atSubmit)
  return { queued: true }
}
