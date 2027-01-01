// lib/offline/handlers/soundoff.ts
// Replay handler for the two soundoff forms (PR3c H2 sa-soundoff, H3
// guard-soundoff). Both take (prev, fd). sa-soundoff redirects on success;
// guard-soundoff returns { ok: true } and the form does a client-side assign.
// Both can return { duplicate } (the soundoff already exists — with the
// client_submission_id idempotency guard a true replay short-circuits before
// dedup, but dedup is the second line of defense) → treat as ok, with a note
// (alreadyFiledNote) so the hub says so instead of dropping it silently. An
// { open_session } / { error } that is NOT this submission is a genuine
// conflict → permanent fail surfaced to the user.
// The two confirm re-submits (quick_restart, micro_shift) are the only second dispatch any handler makes. The runner
// may have given up on the attempt by the time the first answer arrives (timeout, account switch), so each asks
// ctx.isCurrent() first and answers a transient 'Sending was interrupted.' instead of submitting again.

import type { QueueItem } from '../queue'
import type { ReplayResult, QueueHandler, ReplayContext } from '../queue-handlers'
import { isNextRedirect, isNetworkError, serverRetryMs, rateLimitedFlag, accountGateResult, SIGNED_OUT_REPLAY_ERROR } from '../queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { injectPhotoUrls } from './inject-photos'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { CLOCK_SLACK_MS, SAVED_MS_AGO_FIELD } from '@/lib/soundoff/late-send'

interface SoundoffResult {
  ok?: true
  error?: string
  // Both actions: set on a "could not verify" result (a failed read, #2096) and on a rate-limit result — the item stays queued
  // instead of failing for good. A rate-limit result's readable text is `message` for guard-soundoff (its `error` is only a
  // code) and `error` itself for sa-soundoff (which has no `message`); failureText below covers both.
  retryAfter?: number
  code?: string // sa-soundoff's rate-limit refusal: 'rate_limit_exceeded' (its `error` is the readable text)
  message?: string
  duplicate?: unknown
  open_session?: unknown
  micro_shift?: unknown
  // guard-soundoff only (#3554): a second own Start that would erase the first duty today. Never confirmed on replay (it deletes a paid stint): it carries a fixed `error`, so it fails permanently through failureResult.
  replace_day?: unknown
  // sa-soundoff only: Day-Off blocked because a duty is still open (mirrors
  // guard-side #578, which returns a plain { error } instead).
  day_off_open_duty?: unknown
  // sa-soundoff only: Start filed minutes after the previous End (the mirror of
  // micro_shift). Auto-confirmed on replay for the same reason — see below.
  quick_restart?: unknown
  // sa-soundoff only: an End whose duty another End already closed. It carries no `error` text.
  already_ended?: { submitted_at?: unknown }
  // Both actions: the refusal of a Start / Day-Off saved on an earlier day (#761).
  late?: true
  // Both actions: which duty does this End belong to? Only the person answers it (the hub's failed row), never a replay.
  confirm_start?: { id: string; submitted_at: string }
}
// Generic over the action's own result type R so a richer action result
// (SubmitSAResult / SubmitResult, with fully-typed duplicate/open_session)
// registers without an `as any` at the call site. Under strictFunctionTypes a
// non-generic `prev: SoundoffResult` is contravariantly incompatible with the
// action's narrower `prev`. R is constrained to the fields the handler reads.
/** What the offline hub shows when a replay finds the sound-off already filed. */
export function alreadyFiledNote(duplicate: unknown): string {
  const d = (duplicate ?? {}) as { type?: unknown; shift?: unknown; submitted_at?: unknown }
  const at = typeof d.submitted_at === 'string' && !Number.isNaN(Date.parse(d.submitted_at))
    ? new Date(d.submitted_at)
    : null
  if (d.type === 'day_off') {
    const day = at ? ` (${at.toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })})` : ''
    return `Day-off already filed for that day${day} — this copy was not sent again.`
  }
  const what = typeof d.type === 'string'
    ? ` (${d.type.replace('_', ' ')}${typeof d.shift === 'string' && d.shift ? `, ${d.shift}` : ''})`
    : ''
  const when = at ? ` at ${formatPhtDateTime(at, 'medium')}` : ''
  return `Same sound-off${what} was already filed${when} — this copy was not sent again.`
}

/** The retry text the hub shows: a rate-limit result's `message` (its `error` is a raw code), else `error`. */
function failureText(res: SoundoffResult | null | undefined): string {
  if (res?.already_ended) {
    const at = res.already_ended.submitted_at
    const when = typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? ` on ${formatPhtDateTime(new Date(at), 'medium')}` : ''
    return `This duty was already ended${when}, so this End of Duty was not sent. Tap Discard.`
  }
  return res?.message ?? res?.error ?? 'Sound-off failed.'
}

/** How long after an attempt a late refusal is not yet believed: that request may still be saving the row (#761). */
const RECHECK_MS = 5 * 60_000

/** The failure a returned result stands for: transient (kept queued) when it carries retryAfter, with the server's deadline when it is a usable one. */
function failureResult(res: SoundoffResult | null | undefined, item: QueueItem): ReplayResult {
  // `item` is the row as claimed for this send, so lastAttemptAt is when the PREVIOUS attempt ended. The wait below is counted from
  // this attempt, so the next send is past the window and gets the final answer.
  if (res?.late && item.lastAttemptAt !== undefined && Date.now() - item.lastAttemptAt < RECHECK_MS) {
    return { ok: false, transient: true, error: 'Checking whether this was already recorded. We will try again in a few minutes.', retryAfterMs: RECHECK_MS }
  }
  const error = failureText(res)
  if (res?.confirm_start) return { ok: false, transient: false, error, confirmStart: res.confirm_start }
  if (res?.retryAfter == null) return { ok: false, transient: false, error }
  const retryAfterMs = serverRetryMs(res.retryAfter)
  return { ok: false, transient: true, error, ...(retryAfterMs !== undefined && { retryAfterMs }), ...rateLimitedFlag(res, retryAfterMs) }
}

const INTERRUPTED: ReplayResult = { ok: false, transient: true, error: 'Sending was interrupted.' }

type SubmitSoundoff<R extends SoundoffResult = SoundoffResult> = (prev: R, fd: FormData) => Promise<R>

export function makeSoundoffHandler<R extends SoundoffResult>(submit: SubmitSoundoff<R>): QueueHandler {
  return async (item: QueueItem, uploadedUrls: Record<string, string[]>, ctx?: ReplayContext): Promise<ReplayResult> => {
    const fd = new FormData()
    for (const [k, v] of item.payload as Array<[string, string]>) fd.set(k, v)
    fd.set('client_submission_id', item.clientSubmissionId)
    injectPhotoUrls(fd, item, uploadedUrls)
    // The action ignores `prev` on replay; a blank initial state is fine. The save time is read afresh for every send, so the action
    // can stop a Start / Day-Off from an earlier day (#761). A clock once seen earlier than the save time stays distrusted: the age is
    // sent as "moved back". For an End too: with no save time to trust, it closes a duty only when something says that duty is its own (#789).
    let clockWentBack = item.clockWentBack === true
    const send = () => {
      const age = Date.now() - item.savedAt
      clockWentBack ||= age < -CLOCK_SLACK_MS
      fd.set(SAVED_MS_AGO_FIELD, String(clockWentBack ? Math.min(age, -CLOCK_SLACK_MS - 1) : age))
      return submit({} as R, fd)
    }
    try {
      const res = await send()
      if (res && res.ok) return { ok: true }                 // guard-soundoff client-success
      if (res && res.duplicate) return { ok: true, note: alreadyFiledNote(res.duplicate) } // already filed
      if (res && res.open_session) {
        return { ok: false, transient: false, error: 'This duty session is no longer open — please re-file.' }
      }
      if (res && res.day_off_open_duty) {
        // A queued SA Day-Off replayed while a duty is open — permanent
        // conflict, surfaced with a specific message (not the generic fail).
        return { ok: false, transient: false, error: 'A duty is still open — file End of Duty before filing a Day-Off.' }
      }
      // Micro-shift on replay: auto-confirm and re-file once. The confirm dialog
      // is a UI-only prompt (see lib/soundoff/micro-shift.ts) with no user present
      // on replay — AND offline submissions record submitted_at at REPLAY time
      // (the insert passes no client timestamp), so a Start+End pair queued
      // offline always replays seconds apart and trips the check as a FALSE
      // positive. Dropping the End would strand the open Start (→ AWOL-unverified
      // / phantom shift) and lose a deliberately-filed End. The guard filed this
      // End on purpose, so confirm it — restoring the base-branch guarantee that
      // a queued End is always recorded. (A genuine offline mis-tap becomes a
      // short recorded shift, exactly as before the micro-shift feature; the
      // day-off submit guard + weekly divergence sweep still surface it.)
      // Quick restart on replay: same story as micro_shift below — a queued
      // End + Start replay seconds apart (submitted_at is replay time), and no
      // user is present to answer the prompt, so confirm and re-file once.
      if (res && res.quick_restart) {
        if (ctx && !ctx.isCurrent()) return INTERRUPTED
        fd.set('confirm_quick_restart', '1')
        const retry = await send()
        if (retry && retry.ok) return { ok: true }
        if (retry && retry.duplicate) return { ok: true, note: alreadyFiledNote(retry.duplicate) }
        if (retry && retry.open_session) {
          return { ok: false, transient: false, error: 'This duty session is no longer open — please re-file.' }
        }
        return failureResult(retry, item)
      }
      if (res && res.micro_shift) {
        if (ctx && !ctx.isCurrent()) return INTERRUPTED
        fd.set('confirm_micro_shift', '1')
        const retry = await send()
        if (retry && retry.ok) return { ok: true }
        if (retry && retry.duplicate) return { ok: true, note: alreadyFiledNote(retry.duplicate) }
        if (retry && retry.open_session) {
          return { ok: false, transient: false, error: 'This duty session is no longer open — please re-file.' }
        }
        return failureResult(retry, item)
      }
      return failureResult(res, item)
    } catch (e) {
      if (isSignedOutRejection(e)) return { ok: false, transient: true, error: SIGNED_OUT_REPLAY_ERROR } // no user, nothing saved (#2034)
      const gated = accountGateResult(e)                     // refused because of the account, nothing saved (#716)
      if (gated) return gated
      if (isNextRedirect(e)) return { ok: true }             // sa-soundoff redirect success
      if (isNetworkError(e)) return { ok: false, transient: true, error: 'Network — will retry.' }
      return { ok: false, transient: false, error: e instanceof Error ? e.message : 'Replay failed.' }
    }
  }
}
