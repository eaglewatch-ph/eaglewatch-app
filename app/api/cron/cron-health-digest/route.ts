// app/api/cron/cron-health-digest/route.ts
//
// Vercel-Cron (Mon 02:00 UTC = 10:00 PHT) weekly ALWAYS-FIRE cron-health
// digest: "N of M jobs healthy" + a needs-attention list. Deliberately NOT
// change-gated (no fingerprint): the green light is the signal — if this
// digest stops arriving, the cron layer itself is down. Registry-gate
// early-exit on `enabled` only; unlike the drift digest we do NOT require the
// email channel (an in-app-only green light still has value) — channel
// routing is notifyAdmins' concern. Bearer auth, admin-client guard,
// heartbeat, and run-outcome recording live in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { cronHealthDigest } from '@/lib/cron-health/registry'
import { readCronHealth } from '@/lib/cron-health/read'
import { buildCronHealthDigestMessage } from '@/lib/cron-health/digest'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const KIND = 'cron.health_digest'

export const GET = withCronHealth(cronHealthDigest, async (sb) => {
  // Owner kill-switch — skip without reading the fleet. A skip is a successful
  // run (heartbeat + ok), so the watchdog doesn't page for a deliberate off.
  const { data: reg } = await sb
    .from('notification_registry')
    .select('enabled')
    .eq('source', 'admin')
    .eq('key', KIND)
    .maybeSingle()
  if (!reg || reg.enabled !== true) return { skipped: true, reason: 'disabled' }

  const reports = await readCronHealth(sb)
  const { title, body, healthy, total, attention } = buildCronHealthDigestMessage(reports)

  await notifyAdmins({
    allFailed: 'queue',
    type: KIND,
    priority: attention.length > 0 ? 'medium' : 'low',
    resourceType: 'cron',
    title,
    body,
    payload: { healthy, total, attention },
  })

  return { fired: true, healthy, total, attention: attention.length }
})
