// app/api/cron/slot-link-rematch-digest/route.ts
//
// Vercel-Cron (daily 00:15 UTC = 08:15 PHT) re-run of the slot-linking matcher
// over the unlinked manpower rows. The panel computes matches only when an
// admin opens it — so when a leftover no-match/needs-review row later becomes a
// confident one-click (the guard registers, a phone gets recorded), nobody
// knew to look. Fires an admin notification ONLY when a NEW row enters the
// strong set (same cursor shape as onduty-guard-code-digest: rows leaving the
// set — linked or cleared — never re-nudge). Bearer auth, admin client,
// heartbeat and run-outcome recording live in withCronHealth; the loader
// THROWS before the cursor upsert so a failed run never advances it.
import type { SupabaseClient } from '@supabase/supabase-js'
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { slotLinkRematchDigest } from '@/lib/cron-health/registry'
import { loadUnlinkedWorklist } from '@/lib/slot-linking/load'
import {
  decideRematchDigest,
  buildRematchDigestMessage,
  type StrongRowLite,
} from '@/lib/slot-linking/rematch-digest-pure'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { beginEmailedOccurrence, advanceCursorAndClearMarker, emailedMarkerKey } from '@/lib/notifications/emailed-notice'
import { todayPHT } from '@/lib/datetime/pht'
import { assertAdminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'master_lists.slot_link_rematch_digest'
const FP_KEY = 'master_lists.slot_link_rematch.last_fingerprint'

export const GET = withCronHealth(slotLinkRematchDigest, async (sb) => {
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

  const rows = await loadUnlinkedWorklist(sb as SupabaseClient)
  const strong: StrongRowLite[] = rows
    .filter((r) => r.tier === 'strong')
    .map((r) => ({
      rowId: r.rowId,
      typedLabel: r.typedName || r.typedPhone || '',
      storeName: r.storeName,
      candidateName: r.candidates[0]?.fullName ?? '(unknown)',
    }))

  const { data: fpRow } = await sb.from('app_settings').select('value').eq('key', FP_KEY).maybeSingle()
  const lastFp = ((fpRow?.value as string | undefined) ?? '').trim()

  const decision = decideRematchDigest(strong, lastFp)
  if (decision.fire) {
    const { title, body } = buildRematchDigestMessage(strong, decision.addedRowIds)
    // Email accepted but the in-app row missing last run? Then this run delivers the inbox copy only (emailed-notice.ts, #2235).
    const occ = await beginEmailedOccurrence(sb, FP_KEY, lastFp, decision.addedRowIds)
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: KIND,
      priority: 'medium',
      title,
      body,
      payload: {
        count: decision.count,
        added: decision.addedRowIds.length,
        fingerprint: decision.fingerprint,
      },
      // Email channel off: inbox only. The restriction matters: the legacy all-admin path ignores registry channels.
      restrictChannels: occ.restrictChannels ?? (emailOn ? undefined : ['in_app']),
      // Stable per PHT day (#1995): a same-day retry reuses each recipient's provider key.
      idempotencyBase: `${KIND}:${todayPHT()}`,
    })
    await occ.record(res)
    // notifyAdmins swallows a failed admin_notifications insert; don't advance the cursor when the digest was never delivered (#2208).
    assertAdminNoticeDelivered(res, 'slot_link_rematch_digest')
    // Email off and no inbox channel in the notifier's copy of the registry: nothing was delivered, so leave the cursor.
    if (!emailOn && !res.inAppExpected) return { skipped: true, reason: 'no_channel' }
  }
  // Advance the cursor on every successful run (fired or not) so steady-state
  // stays silent and any later newly-strong row re-fires.
  // One upsert moves the cursor AND resets the emailed marker, so a marker never outlives its cursor generation.
  await advanceCursorAndClearMarker(sb, FP_KEY, decision.fingerprint, emailedMarkerKey(FP_KEY))

  return { fired: decision.fire, strong: decision.count, added: decision.addedRowIds.length }
})
