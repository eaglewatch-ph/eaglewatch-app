// app/api/cron/manhour-drift-digest/route.ts
//
// Vercel-Cron (Mon 00:30 UTC = 08:30 PHT) agency-wide duty-window↔IDOF drift
// digest. Reuses loadDriftingStores (the anomaly's loader); fires an in-app
// admin notification ONLY when the drifting set changed since the last digest
// (fingerprint cursor in app_settings). Email is gated inside notifyAdmins.
// Bearer auth, admin-client guard, heartbeat, and run-outcome recording live
// in withCronHealth. A drift-load failure THROWS before the cursor upsert, so
// a failed run never advances the fingerprint (cursor-safety preserved).
import type { SupabaseClient } from '@supabase/supabase-js'
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { manhourDriftDigest } from '@/lib/cron-health/registry'
import { todayPHT } from '@/lib/datetime/pht'
import { loadDriftingStores } from '@/lib/dashboard/anomalies/rules/idof-hours-drift'
import { decideDigest, buildDriftDigestMessage } from '@/lib/dashboard/anomalies/drift-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { digestCadenceGate, releaseCadenceWhenNoEmail } from '@/lib/notifications/digest-cadence'
import { assertAdminNoticeDelivered, heldWithoutChannel } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'manhour.idof_hours_drift_digest'
const FP_KEY = 'manhour.drift_digest.last_fingerprint'

export const GET = withCronHealth(manhourDriftDigest, async (sb) => {
  // Owner kill-switch, or no channel left at all: skip without computing or
  // advancing the cursor. A skip is a successful run (heartbeat + ok). The
  // Email toggle alone never skips: the in-app notice still goes out.
  const { data: reg } = await sb.from('notification_registry').select('enabled, channels').eq('source', 'admin').eq('key', KIND).maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }
  const channels: unknown[] = Array.isArray(reg.channels) ? reg.channels : []
  const emailOn = channels.includes('email')
  if (!emailOn && !channels.includes('in_app')) return { skipped: true, reason: 'no_channel' }

  const today = todayPHT()
  const stores = await loadDriftingStores({ supabase: sb as SupabaseClient, today })
  if (stores === null) throw new Error('Drift load failed')

  const { data: fpRow } = await sb.from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()

  const decision = decideDigest(stores, lastFp)
  if (decision.fire) {
    const { title, body } = buildDriftDigestMessage(stores)
    // Digest cadence dial (owner-tunable, PR4): the fingerprint cursor above
    // already governs WHETHER there's something new to report; this gate
    // governs how often the EMAIL leg may fire on top of that. 'off'/'held'
    // suppress email only — the in-app broadcast still fires via
    // restrictChannels (mirrors the doctrine "in-app always arrives"), so the
    // cursor logic below needs no special-casing for cadence at all.
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only and claims no cadence slot (nothing to email; emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, stores.map((s) => `${s.detachmentId}:${s.shift}`))
    // Email channel off claims no cadence slot either. The in-app restriction matters then too: the legacy all-admin path ignores registry channels.
    const gate = occ.inAppOnly ? ({ send: false, reason: 'held' } as const)
      : !emailOn ? ({ send: false, reason: 'off' } as const)
      : await digestCadenceGate('admin', KIND)
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND, priority: 'medium', title, body,
      payload: { count: decision.count, fingerprint: decision.fingerprint },
      restrictChannels: occ.restrictChannels ?? (gate.send ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry after the released slot reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${today}`,
    })
    // The gate claimed the cadence slot BEFORE the send: give it back when no email went out (kind disabled, 0 recipients, every send failed),
    // so a retry can still email (#1996). NOT when notifyAdmins threw: an email may already have left, so the slot stays held.
    await occ.record(res)
    await releaseCadenceWhenNoEmail('admin', KIND, gate, res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'manhour_drift_digest')
    // Email off and no inbox channel in the notifier's copy of the registry: nothing was delivered, so leave the cursor.
    if (!emailOn && !res.inAppExpected) return { skipped: true, reason: 'no_channel' }
    // A held slot is another run's claim, not a delivery: with no channel left for this run, skip without advancing the cursor (#3196).
    if (heldWithoutChannel(res, gate, occ)) return { skipped: true, reason: 'cadence_held' }
  }
  // Advance the cursor on every successful run (fired or not) so steady-state
  // stays silent and any later change re-fires.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  return { fired: decision.fire, count: decision.count }
})
