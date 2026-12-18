// lib/notifications/delivery-status.ts
//
// Read layer over email_delivery_events. All delivery status is COMPUTED
// HERE on read — there are deliberately no rollup columns anywhere (see the
// PR4 spec §1: this erases the webhook-before-log-row race).
//
// Pure cores (rollupDeliveryEvents, computeBouncedWarnings) + thin
// service-role query wrappers. Every read pages past PostgREST's 1000-row
// ceiling (selectAllInChunks). Warning semantics (spec §3): an address warns
// when its latest Permanent bounce or complaint is newer than its latest
// delivered AND within the last 12 months. 12 months is load-bearing — it is
// matched by the delivered-event retention in the purge cron so a purged
// delivered row can never resurrect a warning it cleared.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type DeliveryEventRow = {
  provider_message_id: string
  event_type: 'sent' | 'delivered' | 'delivery_delayed' | 'bounced' | 'complained' | 'failed'
  recipients: string[]
  occurred_at: string
  bounce_type: string | null
  bounce_sub_type: string | null
  bounce_message: string | null
}

export type AddressDeliveryStatus = {
  status: 'sent' | 'delayed' | 'delivered' | 'bounced' | 'complained' | 'failed'
  occurredAt: string
  bounceMessage?: string
}

export type BouncedWarning = { email: string; occurredAt: string; reason: string | null }

const SELECT_COLS = 'provider_message_id, event_type, recipients, occurred_at, bounce_type, bounce_sub_type, bounce_message'
const PRECEDENCE: Record<DeliveryEventRow['event_type'], number> = {
  bounced: 4, complained: 4, failed: 4, delivered: 3, delivery_delayed: 2, sent: 1,
}
const STATUS_OF: Record<DeliveryEventRow['event_type'], AddressDeliveryStatus['status']> = {
  sent: 'sent', delivery_delayed: 'delayed', delivered: 'delivered',
  bounced: 'bounced', complained: 'complained', failed: 'failed',
}
/** Worst-first. Drives both the summary text order and which status wins the pill colour. */
const SUMMARY_ORDER: AddressDeliveryStatus['status'][] = ['bounced', 'complained', 'failed', 'delayed', 'delivered', 'sent']
const WARN_WINDOW_MS = 365 * 24 * 60 * 60 * 1000 // 12 months — keep in lockstep with the purge cron
const BAD_EVENT_TYPES = ['bounced', 'complained']
const ADDRESS_CHUNK = 50 // addresses per .overlaps() — same URL-length rule as ids
const DELIVERED_CHECKS_AT_ONCE = 10

/** The warning rule's "bad signal": a Permanent bounce or a complaint. */
function isBadEvent(row: Pick<DeliveryEventRow, 'event_type' | 'bounce_type'>): boolean {
  return (row.event_type === 'bounced' && row.bounce_type === 'Permanent') || row.event_type === 'complained'
}

/** Pure. Per-address rollup: highest precedence wins; ties → latest occurred_at. */
export function rollupDeliveryEvents(rows: DeliveryEventRow[]): Map<string, AddressDeliveryStatus> {
  const best = new Map<string, { row: DeliveryEventRow }>()
  for (const row of rows) {
    for (const addr of row.recipients) {
      const key = addr.toLowerCase()
      const prev = best.get(key)
      if (
        !prev ||
        PRECEDENCE[row.event_type] > PRECEDENCE[prev.row.event_type] ||
        (PRECEDENCE[row.event_type] === PRECEDENCE[prev.row.event_type] && row.occurred_at > prev.row.occurred_at)
      ) {
        best.set(key, { row })
      }
    }
  }
  const out = new Map<string, AddressDeliveryStatus>()
  for (const [addr, { row }] of best) {
    out.set(addr, {
      status: STATUS_OF[row.event_type],
      occurredAt: row.occurred_at,
      ...(row.bounce_message ? { bounceMessage: row.bounce_message } : {}),
    })
  }
  return out
}

/**
 * Pure. Worst-first one-line summary of a message's rollup, e.g.
 * "1 bounced · 2 delivered" — or null when the message has no events at all
 * (list surfaces render an em dash; absence must never read as non-delivery).
 * `worst` drives the pill colour, `text` the label + tooltip.
 */
export function summarizeDelivery(
  rollup: Map<string, AddressDeliveryStatus> | undefined,
): { worst: AddressDeliveryStatus['status']; text: string } | null {
  if (!rollup || rollup.size === 0) return null
  const counts = new Map<AddressDeliveryStatus['status'], number>()
  for (const { status } of rollup.values()) counts.set(status, (counts.get(status) ?? 0) + 1)
  const text = SUMMARY_ORDER.filter((s) => counts.has(s)).map((s) => `${counts.get(s)} ${s}`).join(' · ')
  const worst = SUMMARY_ORDER.find((s) => counts.has(s))!
  return { worst, text }
}

/** Pure. Spec §3 warning rule. `addresses` are the only addresses reported. */
export function computeBouncedWarnings(rows: DeliveryEventRow[], addresses: string[], nowMs: number): BouncedWarning[] {
  const asked = new Set(addresses.map((a) => a.toLowerCase()))
  const latestBad = new Map<string, DeliveryEventRow>()      // Permanent bounce | complaint
  const latestDelivered = new Map<string, string>()          // addr → occurred_at
  for (const row of rows) {
    const isBad = isBadEvent(row)
    for (const addr of row.recipients) {
      const key = addr.toLowerCase()
      if (!asked.has(key)) continue
      if (isBad) {
        const prev = latestBad.get(key)
        if (!prev || row.occurred_at > prev.occurred_at) latestBad.set(key, row)
      } else if (row.event_type === 'delivered') {
        const prev = latestDelivered.get(key)
        if (!prev || row.occurred_at > prev) latestDelivered.set(key, row.occurred_at)
      }
    }
  }
  const out: BouncedWarning[] = []
  for (const [addr, row] of latestBad) {
    if (nowMs - Date.parse(row.occurred_at) > WARN_WINDOW_MS) continue // stale signal
    const delivered = latestDelivered.get(addr)
    if (delivered && delivered > row.occurred_at) continue // self-healed
    out.push({ email: addr, occurredAt: row.occurred_at, reason: row.bounce_message })
  }
  return out.sort((a, b) => a.email.localeCompare(b.email))
}

/**
 * Batch per-message rollups for list surfaces (Email Log page + CSV export).
 * The outer Map is keyed by `provider_message_id` as given; the inner Map's
 * keys are LOWERCASED addresses (per `rollupDeliveryEvents`) — callers must
 * lowercase before `.get()`.
 *
 * A failed lookup returns an EMPTY map (the page renders its empty state and is
 * never blocked). The CSV export passes `{ strict: true }` and gets the error
 * thrown instead: a blank Delivery column on every row would be a wrong download.
 */
export async function getDeliveryForMessages(
  messageIds: string[],
  opts: { strict?: boolean } = {},
): Promise<Map<string, Map<string, AddressDeliveryStatus>>> {
  const ids = [...new Set(messageIds.filter(Boolean))]
  const out = new Map<string, Map<string, AddressDeliveryStatus>>()
  if (ids.length === 0) return out
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  let rows: DeliveryEventRow[]
  try {
    // Chunked for the URL AND paged per chunk: a page of messages with many
    // recipients easily passes PostgREST's 1000-row ceiling, which used to
    // drop events silently.
    rows = await selectAllInChunks<DeliveryEventRow>(ids, (chunk) =>
      admin.from('email_delivery_events').select(SELECT_COLS).in('provider_message_id', chunk).order('occurred_at', { ascending: true }),
    )
  } catch (e) {
    console.error('[delivery-status] lookup failed', { error: e })
    if (opts.strict) throw e
    return out // surfaces render their empty state; never block the page
  }
  const byMessage = new Map<string, DeliveryEventRow[]>()
  for (const row of rows) {
    const list = byMessage.get(row.provider_message_id) ?? []
    list.push(row)
    byMessage.set(row.provider_message_id, list)
  }
  for (const [id, list] of byMessage) out.set(id, rollupDeliveryEvents(list))
  return out
}

/**
 * Known-bounced lookup for compose-time warnings. Two reads, split by what is
 * rare and what is plentiful:
 *  1. every bad signal (bounce/complaint) for the asked addresses in the
 *     12-month window — rare, so read ALL of them (chunked + paged; no cap);
 *  2. per address with a bad signal, the ONE delivered event that could clear
 *     it: the newest one after its latest bad signal (GIN @> + limit 1).
 * A single mixed read used to be cut at PostgREST's 1000-row ceiling, oldest
 * first — delivered events (the bulk) pushed out the newest bounces and the
 * deliveries that clear old ones, silently. Errors log and return [] —
 * warnings are advisory and never block the compose surface.
 *
 * `failed` is true when a read errored — compose surfaces say so (advisory only):
 *  - the bad-event read failed: `addresses` is empty and means "could not check";
 *  - the bad-event read worked but a "did a later delivery clear it?" check failed:
 *    `addresses` still holds every bad address NOT proven cleared (known bounces keep
 *    warning), and `failed` says the clearing check was incomplete.
 */
export async function getKnownBouncedLookup(addresses: string[]): Promise<{ addresses: BouncedWarning[]; failed: boolean }> {
  const lowered = [...new Set(addresses.filter(Boolean).map((a) => a.toLowerCase()))]
  if (lowered.length === 0) return { addresses: [], failed: false }
  const nowMs = Date.now()
  const since = new Date(nowMs - WARN_WINDOW_MS).toISOString()
  const asked = new Set(lowered)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  let bad: DeliveryEventRow[]
  try {
    bad = await selectAllInChunks<DeliveryEventRow>(
      lowered,
      (chunk) => admin.from('email_delivery_events').select(SELECT_COLS)
        .in('event_type', BAD_EVENT_TYPES)
        .overlaps('recipients', chunk)
        // A bad signal older than 12 months cannot warn (stale rule).
        .gte('occurred_at', since)
        .order('occurred_at', { ascending: true }),
      { chunkSize: ADDRESS_CHUNK },
    )
  } catch (e) {
    console.error('[delivery-status] bounce lookup failed', { error: e })
    return { addresses: [], failed: true }
  }
  const latestBadAt = new Map<string, string>()
  for (const row of bad) {
    if (!isBadEvent(row)) continue
    for (const addr of row.recipients) {
      const key = addr.toLowerCase()
      if (!asked.has(key)) continue
      const prev = latestBadAt.get(key)
      if (!prev || row.occurred_at > prev) latestBadAt.set(key, row.occurred_at)
    }
  }
  const delivered: DeliveryEventRow[] = []
  let failed = false
  const pending = [...latestBadAt]
  for (let i = 0; i < pending.length && !failed; i += DELIVERED_CHECKS_AT_ONCE) {
    // Settle each check on its own: one that errors must not discard the clears the others found.
    const found = await Promise.all(pending.slice(i, i + DELIVERED_CHECKS_AT_ONCE).map(async ([addr, badAt]) => {
      try {
        const { data, error } = await admin.from('email_delivery_events').select(SELECT_COLS)
          .eq('event_type', 'delivered')
          .contains('recipients', [addr])
          .gt('occurred_at', badAt)
          .order('occurred_at', { ascending: false })
          .limit(1)
        if (error) throw error
        return { rows: (data ?? []) as DeliveryEventRow[], ok: true as const }
      } catch (e) {
        console.error('[delivery-status] bounce clearing check failed', { error: e })
        return { rows: [] as DeliveryEventRow[], ok: false as const }
      }
    }))
    for (const f of found) {
      delivered.push(...f.rows)
      if (!f.ok) failed = true
    }
  }
  // computeBouncedWarnings still applies the whole rule (the tested contract). An address whose
  // clearing check failed (or never ran) carries no delivered row, so it stays in the warnings.
  return { addresses: computeBouncedWarnings([...bad, ...delivered], lowered, nowMs), failed }
}

/** Warnings only (a failed lookup reads as none) — for callers with no way to say "could not check". */
export async function getKnownBouncedAddresses(addresses: string[]): Promise<BouncedWarning[]> {
  return (await getKnownBouncedLookup(addresses)).addresses
}
