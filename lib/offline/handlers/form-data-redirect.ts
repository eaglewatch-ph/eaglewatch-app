// lib/offline/handlers/form-data-redirect.ts
// Generic replay handler for redirect-on-success FormData server actions
// (PR3c covers E1–E6, M1, M2, H1, H4, H5). Success ALWAYS redirects → a thrown
// NEXT_REDIRECT is the only success signal; any non-throwing return is an error
// object. Photo fields are injected generically from the item's group metadata.
// The `call` adapter absorbs the (prev, fd) vs (fd) signature difference.

import type { QueueItem } from '../queue'
import type { ReplayResult, QueueHandler } from '../queue-handlers'
import { isNextRedirect, isNetworkError, serverRetryMs, rateLimitedFlag, accountGateResult, SIGNED_OUT_REPLAY_ERROR } from '../queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { injectPhotoUrls } from './inject-photos'

/** Returns void/undefined on success (after calling redirect()); an object with
 *  `error` (and optionally `retryAfter` for a rate-limit) on a handled failure. */
type CallAction = (fd: FormData) => Promise<{ error?: string; code?: string; message?: string; retryAfter?: number } | void>

export function makeFormDataRedirectHandler(call: CallAction): QueueHandler {
  return async (item: QueueItem, uploadedUrls: Record<string, string[]>): Promise<ReplayResult> => {
    const fd = new FormData()
    for (const [k, v] of item.payload as Array<[string, string]>) fd.set(k, v)
    fd.set('client_submission_id', item.clientSubmissionId)
    injectPhotoUrls(fd, item, uploadedUrls)
    try {
      const res = await call(fd)
      // Did not throw → it's an error object (success would have redirect()ed).
      // A rate-limit result carries the readable text either in `message` (with `error` = the raw code 'rate_limit_exceeded', #2201) or in
      // `error` (with the raw code in `code`, #304); rateLimitedFlag reads either. Any other result with retryAfter is a "could not verify" retry.
      const error = (res && ('message' in res && res.message || 'error' in res && res.error)) || 'Submission failed.'
      const transient = !!(res && 'retryAfter' in res && res.retryAfter != null) // rate-limit refills
      if (!transient) return { ok: false, transient: false, error }
      const retryAfterMs = serverRetryMs(res && res.retryAfter) // the server's own deadline; the key only when there is one
      return { ok: false, transient: true, error, ...(retryAfterMs !== undefined && { retryAfterMs }), ...rateLimitedFlag(res || null, retryAfterMs) }
    } catch (e) {
      // The action found no signed-in user and saved nothing (#2034, #2053): keep the item queued, retry after sign-in.
      if (isSignedOutRejection(e)) return { ok: false, transient: true, error: SIGNED_OUT_REPLAY_ERROR }
      const gated = accountGateResult(e)
      if (gated) return gated
      if (isNextRedirect(e)) return { ok: true }
      if (isNetworkError(e)) return { ok: false, transient: true, error: 'Network — will retry.' }
      return { ok: false, transient: false, error: e instanceof Error ? e.message : 'Replay failed.' }
    }
  }
}
