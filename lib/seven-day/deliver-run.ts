// The body of the seven-day-deliver cron: (1) run the database delivery (seven_day_deliver) until it has nothing left, is busy, errors, or has run 5 times;
// (2) the email sweep for the notices an admin turned email on for. Per-email failures are counted, never thrown (the run succeeded; the unsent rows retry next run).
import { sendEmail } from '@/lib/notifications/email'
import { outboxOutcome } from '@/lib/notifications/outbox-outcome'
import { logEmailSend } from '@/lib/notifications/email-log'
import { emailableKindsForRows } from '@/lib/notifications/emailable-kinds'
import { buildSevenDayNoticeEmail } from '@/lib/notifications/templates'
import { notificationIdempotencyKey } from '@/lib/notifications/idempotency'

const MAX_DELIVER_CALLS = 5
const DELIVER_LIMIT = 200
const EMAIL_BATCH = 50

type DeliverResult = { busy?: boolean; events?: number; notices?: number; skipped_backlog?: number; skipped_disabled?: number; gave_up?: number; errors?: string[] }
type Row = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown> | null }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function deliverSevenDayNotices(sb: any): Promise<{ events: number; notices: number; skipped_backlog: number; skipped_disabled: number; gave_up: number; errors: string[]; calls: number; busy: boolean }> {
  const total = { events: 0, notices: 0, skipped_backlog: 0, skipped_disabled: 0, gave_up: 0, errors: [] as string[], calls: 0, busy: false }
  for (let i = 0; i < MAX_DELIVER_CALLS; i++) {
    const { data, error } = await sb.rpc('seven_day_deliver', { p_limit: DELIVER_LIMIT })
    if (error) throw new Error('seven_day_deliver failed')
    total.calls++
    const r = (data ?? {}) as DeliverResult
    if (r.busy) { total.busy = true; break }
    total.events += r.events ?? 0
    total.notices += r.notices ?? 0
    total.skipped_backlog += r.skipped_backlog ?? 0
    total.skipped_disabled += r.skipped_disabled ?? 0
    total.gave_up += r.gave_up ?? 0
    if ((r.errors ?? []).length > 0) { total.errors.push(...(r.errors ?? [])); break }
    if ((r.events ?? 0) === 0) break
  }
  return total
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stamp(sb: any, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const { error } = await sb.from('notifications').update({ email_sent_at: new Date().toISOString() }).in('id', ids)
  if (error) throw new Error('stamping email_sent_at failed')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function sweepSevenDayEmails(sb: any): Promise<{ sent: number; failed: number; skipped: number; total: number }> {
  const { data, error } = await sb
    .from('notifications')
    .select('id, recipient_id, kind, payload')
    .like('kind', 'seven_day.%')
    .is('email_sent_at', null)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(EMAIL_BATCH)
  if (error) throw new Error('reading unsent seven-day notices failed')
  const pending = (data ?? []) as Row[]
  if (pending.length === 0) return { sent: 0, failed: 0, skipped: 0, total: 0 }

  // email off for the whole environment: stamp everything so the backlog never grows
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true' || !process.env.RESEND_API_KEY) {
    await stamp(sb, pending.map((r) => r.id))
    return { sent: 0, failed: 0, skipped: pending.length, total: pending.length }
  }
  // kinds whose email channel is off (the default for these kinds): stamp, never send
  const emailable = await emailableKindsForRows(pending.map((r) => r.kind))
  const suppressed = pending.filter((r) => !emailable.has(r.kind))
  await stamp(sb, suppressed.map((r) => r.id))
  const toSend = pending.filter((r) => emailable.has(r.kind))
  let skipped = suppressed.length
  let sent = 0
  let failed = 0

  const ids = [...new Set(toSend.map((r) => r.recipient_id))]
  const emailById = new Map<string, string | null>()
  if (ids.length > 0) {
    const { data: people, error: pErr } = await sb.from('profiles').select('id, email').in('id', ids)
    if (pErr) throw new Error('reading recipient addresses failed')
    for (const p of (people ?? []) as { id: string; email: string | null }[]) emailById.set(p.id, p.email)
  }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  for (const n of toSend) {
    const to = emailById.get(n.recipient_id)
    if (!to) {
      skipped++
      await logEmailSend({ to: `(user ${n.recipient_id})`, source: 'personal', kind: n.kind, status: 'suppressed', reason: 'no_address' })
      await stamp(sb, [n.id])
      continue
    }
    const { subject, html } = buildSevenDayNoticeEmail(n, { appUrl, recipientId: n.recipient_id })
    // one email per (notice kind, event, recipient): the provider collapses a retry whose first attempt was in fact accepted
    const eventId = typeof n.payload?.event_id === 'number' || typeof n.payload?.event_id === 'string' ? String(n.payload.event_id) : n.id
    const result = await sendEmail({
      to, subject, html,
      log: { source: 'personal', kind: n.kind },
      throttle: { source: 'personal', kind: n.kind },
      idempotencyKey: notificationIdempotencyKey(`${n.kind}:${eventId}`, n.recipient_id, subject, html, to),
    })
    const outcome = outboxOutcome(result)
    if (outcome.bucket === 'sent') sent++
    else if (outcome.bucket === 'skipped') skipped++
    else {
      failed++
      console.error('[cron/seven-day-deliver] email send failed', { notificationId: n.id })
    }
    if (outcome.stamp) await stamp(sb, [n.id])
  }
  return { sent, failed, skipped, total: pending.length }
}
