// Tiered retention for email_delivery_events (PR4 spec §7):
//   sent / delivery_delayed   → 90 days (transient noise, no lasting signal)
//   delivered                 → 12 months (a delivered row is what CLEARS a
//                               bounce warning, so it must outlive every bounce
//                               it can clear — bounces stop warning at 12 months
//                               via WARN_WINDOW_MS in lib/notifications/delivery-status.ts,
//                               so 12 months here is exactly long enough)
//   bounced / complained / failed → kept indefinitely (warning memory + audit)
// Auth + heartbeat + outcome recording live in withCronHealth (Bearer CRON_SECRET).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { emailDeliveryPurge } from '@/lib/cron-health/registry'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const DAY_MS = 24 * 60 * 60 * 1000

export const GET = withCronHealth(emailDeliveryPurge, async (sb) => {
  const transientCutoff = new Date(Date.now() - 90 * DAY_MS).toISOString()
  const deliveredCutoff = new Date(Date.now() - 365 * DAY_MS).toISOString()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: transient, error: e1 } = await (sb as any)
    .from('email_delivery_events')
    .delete()
    .in('event_type', ['sent', 'delivery_delayed'])
    .lt('occurred_at', transientCutoff)
    .select('id')
  if (e1) throw new Error(`transient purge: ${e1.message}`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: delivered, error: e2 } = await (sb as any)
    .from('email_delivery_events')
    .delete()
    .eq('event_type', 'delivered')
    .lt('occurred_at', deliveredCutoff)
    .select('id')
  if (e2) throw new Error(`delivered purge: ${e2.message}`)

  return {
    purgedTransient: (transient ?? []).length,
    purgedDelivered: (delivered ?? []).length,
    transientCutoff,
    deliveredCutoff,
  }
})
