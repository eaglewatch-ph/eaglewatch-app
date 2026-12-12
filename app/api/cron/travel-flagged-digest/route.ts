// app/api/cron/travel-flagged-digest/route.ts
//
// Vercel-Cron (Mon 01:15 UTC = 09:15 PHT) weekly Travel Grades digest to
// deployment class admins. Fires ONLY when the flagged set gained new guards
// since the cursor (app_settings); first run seeds silently. A load failure
// THROWS before the cursor upsert, so a failed run never advances it. Email
// leg gated by digestCadenceGate; in-app always fires when we fire at all.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { travelFlaggedDigest } from '@/lib/cron-health/registry'
import { loadTravelRows } from '@/lib/accessibility/travel-loader'
import { decideTravelDigest, buildTravelDigestMessage } from '@/lib/accessibility/travel-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { todayPHT } from '@/lib/datetime/pht'
import { assertAdminNoticeDelivered, heldWithoutChannel } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'travel.flagged_digest'
const FP_KEY = 'travel.flagged_digest.last_fingerprint'

export const GET = withCronHealth(travelFlaggedDigest, async (sb) => {
  const { data: reg } = await sb.from('notification_registry').select('enabled, channels').eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }

  const { rows, stats } = await loadTravelRows({}, { client: sb, includeLastConfirmed: false })
  const flagged = rows.filter((r) => r.status === 'flagged')

  const { data: fpRow } = await sb.from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()

  const decision = decideTravelDigest(flagged.map((r) => r.id), lastFp)
  if (decision.fire) {
    const addedRows = flagged.filter((r) => decision.added.includes(r.id))
    const { title, body } = buildTravelDigestMessage(addedRows, decision.cleared, flagged.length, {
      routablePreciseCount: stats.routablePreciseCount,
      addressFixCounts: stats.addressFixCounts,
    })
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only and claims no cadence slot (nothing to email; emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, decision.added)
    const gate = occ.inAppOnly ? ({ send: false, reason: 'held' } as const) : await digestCadenceGate('admin', KIND)
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND, priority: 'medium', title, body,
      payload: { added: decision.added.length, cleared: decision.cleared, total: flagged.length },
      restrictChannels: occ.restrictChannels ?? (gate.send ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry after the released slot reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${todayPHT()}`,
    })
    // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
    // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
    await occ.record(res)
    await releaseCadenceWhenNoEmail('admin', KIND, gate, res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'travel_flagged_digest')
    // A held slot is another run's claim, not a delivery: with no channel left for this run, skip without advancing the cursor (#3196).
    if (heldWithoutChannel(res, gate, occ)) return { skipped: true, reason: 'cadence_held' }
  }
  // Advance on every successful run (fired or not) — quiet weeks stay silent,
  // cleared guards drop out of the cursor.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  return { fired: decision.fire, added: decision.added.length, cleared: decision.cleared, total: flagged.length }
})
