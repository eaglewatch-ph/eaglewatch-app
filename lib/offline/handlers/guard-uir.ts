// lib/offline/handlers/guard-uir.ts
// Replay handler for the guard UIR form (redirect-style FormData action, spec
// §4.4). Lives in its own module (injectable action) so it is unit-testable
// without loading the server-only action deps; register-handlers.ts wires the
// real submitGuardUIR into it.

import type { QueueItem } from '../queue'
import type { ReplayResult, QueueHandler } from '../queue-handlers'
import { isNextRedirect, isNetworkError, serverRetryMs, rateLimitedFlag, accountGateResult, SIGNED_OUT_REPLAY_ERROR } from '../queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type SubmitUir = (
  prev: { error?: string },
  fd: FormData,
) => Promise<{ error?: string; message?: string; retryAfter?: number } | void>

export function makeGuardUirHandler(submit: SubmitUir): QueueHandler {
  return async (item: QueueItem, uploadedUrls: Record<string, string[]>): Promise<ReplayResult> => {
    const fd = new FormData()
    for (const [k, v] of item.payload as Array<[string, string]>) fd.set(k, v)
    fd.set('client_submission_id', item.clientSubmissionId)
    fd.set('photo_urls', JSON.stringify(uploadedUrls['photo_urls'] ?? []))
    try {
      const res = await submit({ error: undefined }, fd)
      // Returned without throwing → it's an error object (success would redirect()).
      // A rate-limit result's `error` is the raw code 'rate_limit_exceeded'; its `message` is the readable text (#2201), as in soundoff.ts.
      const error = (res && ('message' in res && res.message || 'error' in res && res.error)) || 'Submission failed.'
      const transient = !!(res && 'retryAfter' in res && res.retryAfter != null) // rate-limit refills
      if (!transient) return { ok: false, transient: false, error }
      const retryAfterMs = serverRetryMs(res && res.retryAfter) // the server's own deadline; the key only when there is one
      return { ok: false, transient: true, error, ...(retryAfterMs !== undefined && { retryAfterMs }), ...rateLimitedFlag(res || null, retryAfterMs) }
    } catch (e) {
      if (isSignedOutRejection(e)) return { ok: false, transient: true, error: SIGNED_OUT_REPLAY_ERROR } // no user, nothing saved (#2034)
      const gated = accountGateResult(e)
      if (gated) return gated
      if (isNextRedirect(e)) return { ok: true }
      if (isNetworkError(e)) return { ok: false, transient: true, error: 'Network — will retry.' }
      return { ok: false, transient: false, error: e instanceof Error ? e.message : 'Replay failed.' }
    }
  }
}
