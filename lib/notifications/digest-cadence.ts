// lib/notifications/digest-cadence.ts
//
// Per-kind digest cadence (spec PR4 §per-kind digest cadence): an
// owner-tunable override, checked by a digest cron BEFORE it sends the email
// leg, that slows a digest down (at most one email per day/week) or turns
// the email leg off entirely — independent of the cron's own native
// schedule and independent of who receives it. Digest kinds only;
// notification_registry.email_digest_cadence is ignored by everything else.
//
// Reuses the SAME atomic CAS claim table as the per-recipient email
// throttle (email-throttle.ts / migration 20260723150000) but on a DIFFERENT
// axis: this is a single kind-level claim — one row per (source, kind), not
// per-recipient — so it holds across every recipient of one digest send.
// The 'cadence:' key prefix can never collide with throttleClaimKey's
// 'throttle:' prefix, so the two claim types never fight over the same row.
import 'server-only'
import { getNotificationMeta } from './registry'
import { claimEmailThrottle, releaseEmailThrottle } from './email-throttle'
import type { NotificationSource } from './registry-types'

export type DigestCadence = 'daily' | 'weekly' | 'off'
export type DigestGateResult = { send: true } | { send: false; reason: 'off' | 'held' }

// 23h / 167h — 1h of slack under the nominal 24h/168h period so cron jitter
// (a run firing a few minutes early/late) can never widen the gap to two
// periods and silently skip a send.
const DAILY_INTERVAL_SECONDS = 82800
const WEEKLY_INTERVAL_SECONDS = 601200

/** Cadence claim key for (source, kind) — one shared claim per digest kind,
 *  never per-recipient. Distinct 'cadence:' prefix vs throttleClaimKey's
 *  'throttle:' prefix (same table, different key namespace). */
export function digestCadenceKey(source: NotificationSource, kind: string): string {
  return `cadence:${source}:${kind}`
}

/** Gate a digest's email leg against its cadence override.
 *  - cadence null/undefined (unseeded or unset) → send: true, no claim taken
 *    (the cron's own native schedule is the only gate).
 *  - 'off' → send: false, reason 'off'. No claim taken — there is nothing to
 *    hold or later release; the caller decides how "off" interacts with its
 *    own cursors (see the cron call sites).
 *  - 'daily' / 'weekly' → claims the kind-level slot via the shared CAS RPC;
 *    granted → send: true, denied (still inside the window) → send: false,
 *    reason 'held'. Fail-open comes free from claimEmailThrottle (an RPC
 *    error grants the claim rather than silently starving the digest). */
export async function digestCadenceGate(source: NotificationSource, kind: string): Promise<DigestGateResult> {
  const meta = await getNotificationMeta(source, kind)
  const cadence = meta.email_digest_cadence
  if (!cadence) return { send: true }
  if (cadence === 'off') return { send: false, reason: 'off' }
  const interval = cadence === 'daily' ? DAILY_INTERVAL_SECONDS : WEEKLY_INTERVAL_SECONDS
  const granted = await claimEmailThrottle(digestCadenceKey(source, kind), interval)
  return granted ? { send: true } : { send: false, reason: 'held' }
}

/** Release a granted 'daily'/'weekly' cadence claim after a run whose email
 *  leg WHOLLY failed (e.g. every recipient send errored), so the failed
 *  attempt doesn't burn the day's/week's slot — mirrors releaseEmailThrottle's
 *  role for the per-recipient throttle in email.ts. Call only where the cron
 *  already has a clean "the whole send failed" signal; never throws. */
export async function releaseDigestCadence(source: NotificationSource, kind: string): Promise<void> {
  try {
    await releaseEmailThrottle(digestCadenceKey(source, kind))
  } catch (e) {
    console.error('[digest-cadence] release failed', { error: e })
  }
}

/** Give a granted cadence slot back when the send that followed it emailed nobody (#1953): the gate claims the slot BEFORE the send, so a run
 *  whose email leg went nowhere (0 recipients, every send failed, an in-app failure that threw first) would otherwise hold it for the whole
 *  window and the retry would send in-app only. Releases iff the gate granted (`gate.send`) and `result.emailSent === false`; a denied/off
 *  gate took no claim, and an unset cadence took none either (deleting a missing key is a harmless no-op). Never throws.
 *  Call it only with a RESULT: when the send itself threw, no result exists and the slot must stay (an email may already have left). */
export async function releaseCadenceWhenNoEmail(
  source: NotificationSource, kind: string, gate: DigestGateResult, result: { emailSent: boolean },
): Promise<void> {
  if (gate.send && result.emailSent === false) await releaseDigestCadence(source, kind)
}

/** One cadence slot shared by SEVERAL sends in a single run (a per-detachment digest loop, a digest plus its reminder), #1996.
 *  `gate()` claims lazily and once (memoized): claiming per send would let the first send burn the last one's slot. `send(fn)` runs one send
 *  under that gate and records its outcome; `finish()` then gives the slot back iff the gate was GRANTED and no send in the run emailed
 *  anyone AND none threw (a thrown send may already have emailed, so its slot stays, as in releaseCadenceWhenNoEmail). A run that never
 *  reached its first send never claimed, so finish() is a no-op. Never throws. */
export type DigestRunCadence = {
  gate: () => Promise<DigestGateResult>
  send: <T extends { emailSent: boolean }>(fn: (gate: DigestGateResult) => Promise<T>) => Promise<T>
  finish: () => Promise<void>
}

export function createDigestRunCadence(source: NotificationSource, kind: string): DigestRunCadence {
  let gateP: Promise<DigestGateResult> | null = null
  let emailed = false
  let threw = false
  const gate = () => (gateP ??= digestCadenceGate(source, kind))
  return {
    gate,
    send: async (fn) => {
      const g = await gate()
      try {
        const result = await fn(g)
        if (result.emailSent) emailed = true
        return result
      } catch (e) {
        threw = true
        throw e
      }
    },
    finish: async () => {
      if (!gateP || emailed || threw) return
      try {
        await releaseCadenceWhenNoEmail(source, kind, await gateP, { emailSent: false })
      } catch (e) {
        console.error('[digest-cadence] run release failed', { error: e })
      }
    },
  }
}
