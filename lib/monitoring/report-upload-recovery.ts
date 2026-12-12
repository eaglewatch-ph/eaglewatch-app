// lib/monitoring/report-upload-recovery.ts
//
// Makes the photo-upload recovery paths visible in production.
//
// ── WHY ────────────────────────────────────────────────────────────────────
// Photo uploads used to hang at 0% when supabase-js getSession() never settled
// (a stuck auth lock). The fix times that lookup out, asks the server for a
// token instead, and has two watchdogs (XHR silence, per-item) that turn a
// stuck tile into Retry. Each of those already leaves a breadcrumb, but a
// breadcrumb is only attached to a LATER captured event (sentry-lazy.ts) and
// never transmits on its own — a guard whose lock hung, whose fallback worked,
// and who then crashed nowhere, would tell us nothing. So we cannot yet say how
// often the lock hangs or whether the fallback rescues it. One tagged, deduped
// warning per path turns that into a number. The breadcrumbs stay as the trail.
//
// ── SHAPE (grouping differs from report-storage-blocked.ts) ────────────────
// A synthetic Error whose message is `Upload recovery: <tag>`, plus a CONSTANT
// fingerprint, so every device and every tag lands in a single Sentry issue and
// the `upload_recovery` tag breakdown is the count (success tags get their own low-level issue, see SUCCESS_TAGS). Both parts are needed:
//  - The message carries the tag because Sentry's default Dedupe integration
//    (on in sentry-lazy.ts) drops an event equal to the PREVIOUS one by type,
//    value, fingerprint and stack, and ignores tags. The six server_* outcomes
//    are reported from one call site (upload-token-client.ts), so with one
//    constant message a second, different outcome in the same page load would
//    be silently dropped, skewing the fallback success/failure counts.
//  - The fingerprint is pinned because these Errors are created under several
//    different callers, so stack-based grouping would split them into issues.
// The message is a closed enum, never free text, an exception message, a path
// or a user id (hard rule h14). The account, when the caller knows it, travels as the event-level `user.id` instead
// (issue #2206): sentry-lazy.ts only learns the user from supabase's onAuthStateChange, which never fires while the
// auth lock is hung: the very case these events exist for. Id only, never an email.
//
// ── DEDUPE: ONE PER TAG PER PAGE LOAD ──────────────────────────────────────
// Module-level, so it survives client-side navigations and resets on a full
// reload. A durable flag would need storage, which is the very thing that
// misbehaves on the affected devices. A multi-photo pick would otherwise fire
// the same tag once per photo.

import { captureExceptionLazy } from './sentry-lazy'

export type UploadRecoveryTag =
  | 'getsession_timeout' // browser session lookup timed out
  | 'getsession_threw' // browser session lookup rejected
  | 'server_ok' // server token fallback answered with the caller's token
  | 'server_failed' // server token fallback was REFUSED: the server (or a login redirect) answered with an error, a non-JSON body or no token
  | 'server_offline' // server token fallback got NO response and the phone itself reported no connection (navigator.onLine false): a device number, not the route
  | 'server_unreachable' // server token fallback got NO response although the phone believed it was online: usually weak signal, but DNS/TLS or a host outage look the same, so a spike across many users means check the host
  | 'server_timeout' // server token fallback did not answer in time
  | 'user_mismatch' // server token belonged to a different account than expected
  | 'session_user_mismatch' // browser session (getSession fast path) belonged to a different account than expected
  | 'visibility_probe_timeout' // getSession probe on return from the background timed out (stuck auth lock)
  | 'xhr_stalled' // upload request went silent and was aborted
  | 'watchdog_fired' // per-item watchdog abandoned an upload attempt
  | 'getsession_hang_recovered' // a getsession_timeout whose same call settled later: stuck ≈ getsession_timeout − getsession_hang_recovered
  | 'visibility_probe_hang_recovered' // a visibility_probe_timeout whose same call settled later: stuck ≈ visibility_probe_timeout − visibility_probe_hang_recovered
  | 'missing_user_id' // an upload was asked for with an empty user id and refused before any request (fail closed)
  | 'auto_retry_started' // a 'session'/'stalled' tile retried itself on reconnect (online / app returned) or on a timer (10 s, 30 s) while online and visible
  | 'auto_retry_ok' // an auto-retried attempt ended done: stuck-then-rescued ≈ auto_retry_ok / auto_retry_started

/** One Sentry issue for every failure / stuck tag; the `upload_recovery` tag is the breakdown. */
const UPLOAD_RECOVERY_FINGERPRINT = ['upload-recovery']

/**
 * The SUCCESS tags (the fallback answered, an auto-retry ended done, a hung call settled later) are not problems, so
 * they get their own issue at `info` instead of inflating the failure issue's count. The `upload_recovery` tag still
 * breaks them down, so the stuck-vs-rescued ratios in the tag comments above are unchanged.
 */
const UPLOAD_RECOVERY_OK_FINGERPRINT = ['upload-recovery-ok']
const SUCCESS_TAGS: ReadonlySet<UploadRecoveryTag> = new Set<UploadRecoveryTag>([
  'server_ok', 'auto_retry_ok', 'getsession_hang_recovered', 'visibility_probe_hang_recovered',
])

const reported = new Set<UploadRecoveryTag>()

/** Test-only: drop the once-per-tag-per-page-load latch. */
export function _resetUploadRecoveryReportForTests(): void {
  reported.clear()
}

/**
 * Report that an upload recovery path ran. At most once per tag per page load, so every count (a timeout tag and its
 * *_hang_recovered tag alike) is a per-page-load presence flag, not an event total; each timeout nets against its OWN recovered tag.
 * `userId` (optional): the account the upload is for, sent as the event's `user.id`.
 * NEVER throws and never rejects: it runs inside the upload flow, and breaking
 * an upload to report on it would defeat the point.
 */
export function reportUploadRecovery(tag: UploadRecoveryTag, userId?: string): void {
  try {
    if (reported.has(tag)) return
    reported.add(tag)
    const err = new Error(`Upload recovery: ${tag}`)
    err.name = 'UploadRecovery'
    // A blank or missing id adds no `user` key, so the call shape is unchanged for callers without an account in scope.
    const user = typeof userId === 'string' && userId.trim() !== '' ? { user: { id: userId } } : {}
    const ok = SUCCESS_TAGS.has(tag)
    void captureExceptionLazy(err, {
      level: ok ? 'info' : 'warning',
      tags: { upload_recovery: tag },
      fingerprint: ok ? UPLOAD_RECOVERY_OK_FINGERPRINT : UPLOAD_RECOVERY_FINGERPRINT,
      ...user,
    })?.catch?.(() => {})
  } catch {
    /* reporting a reporting failure has no audience */
  }
}
