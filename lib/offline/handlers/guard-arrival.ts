// lib/offline/handlers/guard-arrival.ts
// Replay handler for the guard Arrival form (typed-object client-success action,
// spec §4.4). The action re-checks the AO is still open and re-authorizes; the
// idempotency pre-check makes a replay-after-the-AO-closed a benign no-op when
// the row already exists. Injectable action → unit-testable.

import type { QueueItem } from '../queue'
import type { ReplayResult, QueueHandler } from '../queue-handlers'
import { isNetworkError, serverRetryMs, rateLimitedFlag, accountGateResult, SIGNED_OUT_REPLAY_ERROR } from '../queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { alreadyRecordedMessage, type AlreadyRecordedArrival } from '@/lib/deployment-soundoff/already-recorded'

interface ArrivalPayload {
  movementId: string
  latitude: number | null
  longitude: number | null
  soundedOffAt: string
}

type RecordArrival = (input: {
  movementId: string
  latitude: number | null
  longitude: number | null
  soundedOffAt: string
  photoUrl: string | null
  clientSubmissionId: string
}) => Promise<{ ok?: true; data?: { id: string; alreadyRecorded?: AlreadyRecordedArrival } } | { error: string; code?: string; retryAfter?: number }>

export function makeGuardArrivalHandler(record: RecordArrival): QueueHandler {
  return async (item: QueueItem, uploadedUrls: Record<string, string[]>): Promise<ReplayResult> => {
    const p = item.payload as unknown as ArrivalPayload
    const photoUrl = uploadedUrls['photo_url']?.[0] ?? null
    try {
      const res = await record({
        movementId: p.movementId,
        latitude: p.latitude,
        longitude: p.longitude,
        soundedOffAt: p.soundedOffAt,
        photoUrl,
        clientSubmissionId: item.clientSubmissionId,
      })
      if ('ok' in res && res.ok) {
        // The AO already had an arrival (one live arrival per AO): nothing new
        // was saved — keep it as a noted item so the hub says why.
        if (res.data?.alreadyRecorded) {
          return { ok: true, note: `${alreadyRecordedMessage(res.data.alreadyRecorded)} This copy was not sent again.` }
        }
        return { ok: true }
      }
      // `retryAfter` marks a retryable refusal: "could not verify" (a failed read, #2096) or a rate limit (`code: 'rate_limit_exceeded'`, #304,
      // which also holds the rest of this form's backlog). Keep it queued, like the form-data replay handler does.
      const failure = res as { error?: string; code?: string; retryAfter?: number }
      const error = failure.error ?? 'Failed to record arrival.'
      if (failure.retryAfter == null) return { ok: false, transient: false, error }
      const retryAfterMs = serverRetryMs(failure.retryAfter)
      return { ok: false, transient: true, error, ...(retryAfterMs !== undefined && { retryAfterMs }), ...rateLimitedFlag(failure, retryAfterMs) }
    } catch (e) {
      // No signed-in user, nothing saved (#2053): keep the item queued and retry after sign-in.
      if (isSignedOutRejection(e)) return { ok: false, transient: true, error: SIGNED_OUT_REPLAY_ERROR }
      const gated = accountGateResult(e)
      if (gated) return gated
      if (isNetworkError(e)) return { ok: false, transient: true, error: 'Network — will retry.' }
      return { ok: false, transient: false, error: e instanceof Error ? e.message : 'Replay failed.' }
    }
  }
}
