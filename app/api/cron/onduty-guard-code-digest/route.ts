// app/api/cron/onduty-guard-code-digest/route.ts
//
// Vercel-Cron (daily 23:30 UTC = 07:30 PHT) auto-nudge for guards who show up
// on duty (or borrowed) with a blank guard_code. Reuses the shared reader
// (the same one behind the admin anomaly + SA-home card) and fires an in-app +
// email admin notification ONLY when a NEW guard entered the blank-code set
// since the last run (a guard whose code was later filled in never re-nudges).
// The cursor (sorted id set) lives in app_settings. Bearer auth, admin-client
// guard, heartbeat, and run-outcome recording live in withCronHealth. The
// reader THROWS on a query error before the cursor upsert, so a failed run never
// advances the fingerprint (cursor-safety preserved).
import type { SupabaseClient } from '@supabase/supabase-js'
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { onDutyGuardCodeDigest } from '@/lib/cron-health/registry'
import { getOnDutyGuardsMissingGuardCode } from '@/lib/dashboard/onduty-missing-guard-code'
import { decideGuardCodeDigest, buildGuardCodeDigestMessage } from '@/lib/dashboard/onduty-guard-code-digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { todayPHT } from '@/lib/datetime/pht'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'deployment.onduty_missing_guard_code_digest'
const FP_KEY = 'deployment.onduty_guard_code_digest.last_fingerprint'

export const GET = withCronHealth(onDutyGuardCodeDigest, async (sb) => {
  // Owner kill-switch, or no channel left at all: skip without computing or
  // advancing the cursor. A skip is a successful run (heartbeat + ok). The
  // Email toggle alone never skips: the in-app notice still goes out.
  const { data: reg } = await sb
    .from('notification_registry')
    .select('enabled, channels')
    .eq('source', 'admin')
    .eq('key', KIND)
    .maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }
  const channels: unknown[] = Array.isArray(reg.channels) ? reg.channels : []
  const emailOn = channels.includes('email')
  if (!emailOn && !channels.includes('in_app')) return { skipped: true, reason: 'no_channel' }

  const guards = await getOnDutyGuardsMissingGuardCode(sb as SupabaseClient)

  const { data: fpRow } = await sb.from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()

  const decision = decideGuardCodeDigest(guards, lastFp)
  if (decision.fire) {
    const { title, body } = buildGuardCodeDigestMessage(guards, decision.addedIds)
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only (emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, decision.addedIds)
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'high',
      title,
      body,
      payload: { count: decision.count, added: decision.addedIds.length, fingerprint: decision.fingerprint },
      // Email channel off: inbox only. The restriction matters: the legacy all-admin path ignores registry channels.
      restrictChannels: occ.restrictChannels ?? (emailOn ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${todayPHT()}`,
    })
    await occ.record(res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'onduty_guard_code_digest')
    // Email off and no inbox channel in the notifier's copy of the registry: nothing was delivered, so leave the cursor.
    if (!emailOn && !res.inAppExpected) return { skipped: true, reason: 'no_channel' }
  }
  // Advance the cursor on every successful run (fired or not) so steady-state
  // stays silent and any later new guard re-fires.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  return { fired: decision.fire, count: decision.count, added: decision.addedIds.length }
})
