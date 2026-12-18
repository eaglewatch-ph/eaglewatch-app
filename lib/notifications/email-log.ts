// lib/notifications/email-log.ts
//
// Email Activity Log writer + readers. One row per real send-attempt, written
// at the two Resend chokepoints (sendEmail, sendIncidentEmail). The writer never
// throws — a logging failure must not break or roll back a send.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type EmailSendStatus = 'sent' | 'failed' | 'suppressed'
export type EmailSendReason = 'paused' | 'no_address' | 'throttled' | 'fanout_cap' | 'daily_reserve' | 'given_up'

export type EmailLogContext = {
  source?: string
  kind?: string
  resourceType?: string
  resourceId?: string
}

export type EmailLogRecord = EmailLogContext & {
  to: string
  subject?: string
  status: EmailSendStatus
  reason?: EmailSendReason
  error?: string
  providerMessageId?: string
  ccCount?: number
  bccCount?: number
}

/** Pure: classify a sender's `{ok:false}` error string. 'paused' and
 *  'throttled' are the suppress reasons the senders themselves produce;
 *  everything else is a real failure (returns null → caller logs
 *  status='failed'). No 'fanout_cap' branch on purpose: cap suppression
 *  happens in the dispatcher loops, which log reason='fanout_cap' directly —
 *  no cap error string ever flows through sendEmail. */
export function classifySuppressReason(error: string | undefined): EmailSendReason | null {
  if (!error) return null
  if (/paused/i.test(error)) return 'paused'
  if (/throttled/i.test(error)) return 'throttled'
  if (/daily limit reserved/i.test(error)) return 'daily_reserve'
  return null
}

/** Never throws. Writes one row to email_send_log. */
export async function logEmailSend(rec: EmailLogRecord): Promise<void> {
  try {
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: dbErr } = await (admin as any).from('email_send_log').insert({
      to_email: rec.to,
      cc_count: rec.ccCount ?? 0,
      bcc_count: rec.bccCount ?? 0,
      subject: rec.subject ?? null,
      source: rec.source ?? null,
      kind: rec.kind ?? null,
      status: rec.status,
      reason: rec.reason ?? null,
      error: rec.error ? rec.error.slice(0, 500) : null,
      provider_message_id: rec.providerMessageId ?? null,
      resource_type: rec.resourceType ?? null,
      resource_id: rec.resourceId ?? null,
    })
    if (dbErr) console.error('[email-log] write failed', { error: dbErr })
  } catch (e) {
    console.error('[email-log] write failed', { error: e })
  }
}

/** Pure: rows → count per `${source}:${kind}` (the key the Settings rows look up); rows with no kind are skipped, a null source keys as ''. */
export function tallyByKind(rows: { source: string | null; kind: string | null }[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of rows) {
    if (!r.kind) continue
    const key = `${r.source ?? ''}:${r.kind}`
    out.set(key, (out.get(key) ?? 0) + 1)
  }
  return out
}

/** Shared aggregation for the "count rows by kind in the last N hours"
 *  readers below — same select/window/loop, only the extra filter
 *  differs. `applyFilters` receives the base `select('source, kind')` query
 *  and returns it with its status/reason filter chained on; this fn then
 *  chains the common time-window + not-null-kind and does the group-count
 *  loop. Pages through every row (fetchAllRows): a plain `.limit()` is capped
 *  at 1,000 by PostgREST and would silently undercount a busy window. A failed
 *  read logs and returns null (no count, which is not the same as zero). */
async function countLogRowsByKind(
  hours: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  applyFilters: (q: any) => any,
): Promise<Map<string, number> | null> {
  const since = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  let data: { source: string | null; kind: string | null }[]
  try {
    data = await fetchAllRows<{ source: string | null; kind: string | null }>(
      () => applyFilters(admin.from('email_send_log').select('source, kind'))
        .gte('created_at', since)
        .not('kind', 'is', null),
    )
  } catch (e) {
    console.error('[email-log] count by kind failed', { error: e })
    return null
  }
  return tallyByKind(data)
}

/** Count status='failed' in the last `hours` grouped by `${source}:${kind}`. */
export async function getFailedByKind(hours = 24): Promise<Map<string, number>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await countLogRowsByKind(hours, (q: any) => q.eq('status', 'failed'))) ?? new Map<string, number>()
}

/** Count volume-control suppressions (throttled/fanout_cap/daily_reserve ONLY — not
 *  paused/no_address) in the last `hours`, grouped by `${source}:${kind}`. */
export async function getSuppressedByKind(hours = 24): Promise<Map<string, number>> {
  return (await countLogRowsByKind(hours, (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    q: any,
  ) => q.eq('status', 'suppressed').in('reason', ['throttled', 'fanout_cap', 'daily_reserve']))) ?? new Map<string, number>()
}

/** Count status='sent' rows in the last `hours` (default 7 days), grouped by `${source}:${kind}` —
 *  the "N sent in 7 days" next to each email switch on the Settings page. One row is one send. null = the read failed (the page
 *  shows no count rather than a wrong "0 sent"). */
export async function getSentByKind(hours = 24 * 7): Promise<Map<string, number> | null> {
  return countLogRowsByKind(hours, (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    q: any,
  ) => q.eq('status', 'sent'))
}

/** max(created_at) where status='sent' per `${source}:${kind}` — feeds the
 *  unified "Last sent" on the controls panel. */
export async function getLastSentByKindFromLog(): Promise<Map<string, string>> {
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin as any)
    .from('email_send_log')
    .select('source, kind, created_at')
    .eq('status', 'sent')
    .not('kind', 'is', null)
    .order('created_at', { ascending: false })
    .limit(20000)
  const out = new Map<string, string>()
  for (const r of (data ?? []) as { source: string | null; kind: string | null; created_at: string }[]) {
    if (!r.kind) continue
    const key = `${r.source ?? ''}:${r.kind}`
    if (!out.has(key)) out.set(key, r.created_at) // first seen = most recent (ordered desc)
  }
  return out
}
