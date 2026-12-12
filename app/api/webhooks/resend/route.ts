// app/api/webhooks/resend/route.ts
//
// Inbound Resend delivery webhook. Unauthenticated by session (middleware
// exempts /api/webhooks/resend) — authenticity comes from the Svix HMAC signature
// verified against RESEND_WEBHOOK_SECRET over the RAW body bytes. Stores the
// delivery-relevant event subset into email_delivery_events; everything else
// is acknowledged and dropped. Idempotency = the svix_id UNIQUE constraint
// (Resend retries reuse the id) → duplicate inserts 23505 → 200.
//
// Response contract (Resend retries on non-2xx):
//   401 bad/missing signature or stale timestamp   → no retry loop on forgeries
//   503 secret not configured                       → loud misconfiguration
//   400 verified but malformed payload (or missing  → don't retry garbage
//       created_at)
//   500 DB insert failure                           → Resend retries with backoff
//   200 stored | duplicate | ignored event type
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyResendWebhook } from '@/lib/notifications/resend-webhook-verify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** `email.*` types we store, mapped to the table's short vocabulary. */
const STORED_TYPES: Record<string, string> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'delivery_delayed',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.failed': 'failed',
}

export async function POST(req: Request): Promise<Response> {
  const secret = process.env.RESEND_WEBHOOK_SECRET
  if (!secret) {
    console.error('[resend-webhook] RESEND_WEBHOOK_SECRET not configured')
    return new Response('webhook secret not configured', { status: 503 })
  }

  const payload = await req.text()
  const verdict = verifyResendWebhook({
    payload,
    headers: {
      id: req.headers.get('svix-id'),
      timestamp: req.headers.get('svix-timestamp'),
      signature: req.headers.get('svix-signature'),
    },
    secret,
    nowMs: Date.now(),
  })
  if (!verdict.ok) {
    console.warn('[resend-webhook] rejected:', verdict.reason)
    return new Response('invalid signature', { status: 401 })
  }

  let event: {
    type?: string
    created_at?: string
    data?: {
      email_id?: string
      to?: unknown
      bounce?: { type?: string; subType?: string; message?: string }
    }
  }
  try {
    event = JSON.parse(payload)
  } catch {
    return new Response('malformed body', { status: 400 })
  }

  const eventType = STORED_TYPES[event.type ?? '']
  if (!eventType) return new Response('ignored', { status: 200 })

  const emailId = event.data?.email_id
  const toRaw = event.data?.to
  if (!emailId || !Array.isArray(toRaw) || typeof event.created_at !== 'string') {
    return new Response('malformed body', { status: 400 })
  }
  const recipients = toRaw.filter((r): r is string => typeof r === 'string').map((r) => r.toLowerCase())

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (admin as any).from('email_delivery_events').insert({
    svix_id: req.headers.get('svix-id'),
    provider_message_id: emailId,
    event_type: eventType,
    recipients,
    bounce_type: event.data?.bounce?.type ?? null,
    bounce_sub_type: event.data?.bounce?.subType ?? null,
    bounce_message: event.data?.bounce?.message ?? null,
    payload: event,
    occurred_at: event.created_at,
  })
  if (error) {
    if (error.code === '23505') return new Response('duplicate', { status: 200 }) // svix_id replay
    console.error('[resend-webhook] insert failed', { error })
    return new Response('storage failed', { status: 500 })
  }
  return new Response('stored', { status: 200 })
}
