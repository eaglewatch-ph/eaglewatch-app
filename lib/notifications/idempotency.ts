// lib/notifications/idempotency.ts
//
// Stable provider (Resend) Idempotency-Keys for the registry fan-out helpers (notifyAdmins / notifySupervisors), #1995.
//
// Why: a cadence-gated digest gives its email slot back when nothing went out (#1953). sendEmail turns a lost response ("Resend
// accepted it, the fetch threw") into ok:false, which that release path cannot tell from "nothing left", so a same-window retry could email
// the same notice twice. A key that is identical on every retry of one (window, recipient, address, payload) lets Resend collapse the duplicate.
//
// Shape: `<caller base>:<recipient user id>:<payload hash>`. The caller supplies the base: its kind plus its window (ISO week, day, ...),
// e.g. `doc201.licence_offscreen_digest:2026-W46`.
//
// Payload hash, deliberately part of the key: Resend REJECTS a reused key whose request differs (409), and a rejected send is a LOST notice,
// the opposite of the repo doctrine "a possible duplicate beats a lost notice". Hashing the subject, html and the `to` address exactly as
// sendEmail sends them means an identical retry reuses the key (delivered once), while a retry whose content changed, or whose recipient
// address changed between attempts (both helpers re-read profiles.email each time), gets a new key and goes out (at worst one duplicate).
// `from` is NOT hashed: a changed sender can only 409 a recipient whose first attempt was already accepted, so nothing is lost there.
// Resend keeps a key for 24 h, so a retry later than that is not deduplicated either; that is the same accepted direction.
import { createHash } from 'node:crypto'

/** Resend caps an Idempotency-Key at 256 characters. */
const MAX_KEY_LENGTH = 256
/** Hex characters of the payload hash kept in the key. */
const HASH_LENGTH = 16

/** The length of `:<recipientId>:<hash>` for a recipient: what the base gives up when it is truncated. */
const suffixLength = (recipientId: string): number => 1 + recipientId.length + 1 + HASH_LENGTH

/** `<base, truncated as in the key>:` for one recipient, same truncation math as notificationIdempotencyKey. */
function truncatedBase(base: string, recipientId: string): string {
  return base.slice(0, Math.max(0, MAX_KEY_LENGTH - suffixLength(recipientId)))
}

/** Per-recipient provider key for one email of a windowed notice. `base` must be stable across retries of the same window. */
export function notificationIdempotencyKey(base: string, recipientId: string, subject: string, html: string, to: string): string {
  const hash = createHash('sha256').update(subject).update('\u0000').update(html).update('\u0000').update(to).digest('hex').slice(0, HASH_LENGTH)
  // A pathological base is truncated, never the discriminating suffix.
  return `${truncatedBase(base, recipientId)}:${recipientId}:${hash}`
}

/** What every key of one (base, recipient) starts with, whatever the payload: `<truncated base>:<recipient id>:`. Used to find a recipient's queued
 *  copy of a keyed notice whose rendered content (and so provider key) has drifted between attempts (#3172). */
export function notificationIdempotencyPrefix(base: string, recipientId: string): string {
  return `${truncatedBase(base, recipientId)}:${recipientId}:`
}

/** The prefix that every recipient's key of one notice starts with: `<base>:` when no recipient truncates it, else the shortest truncation among the
 *  recipients (no colon: a recipient with a shorter id keeps more of the base, so the colon would sit later in its key). One LIKE query covers them
 *  all; narrow the rows per recipient with notificationIdempotencyPrefix afterwards. */
export function notificationIdempotencyBasePrefix(base: string, recipientIds: string[]): string {
  const longestId = recipientIds.reduce((a, id) => (id.length > a.length ? id : a), '')
  const shortest = truncatedBase(base, longestId)
  return shortest.length < base.length ? shortest : `${shortest}:`
}
