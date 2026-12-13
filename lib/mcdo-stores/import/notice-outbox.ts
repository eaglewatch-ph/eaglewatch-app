// lib/mcdo-stores/import/notice-outbox.ts
// Server-only: delivers the notices a committed McDo import owes (#3152). mcdo_import_commit stores them on the import row INSIDE the commit transaction
// (`notices` + the delivery columns); this module delivers them afterwards, from the Confirm that landed (`afterCommit`) and from the mcdo-form-send cron
// (`sweepImportNotices`, every minute), so a lost answer or a stopped server still ends with every notice delivered.
//
// Protocol (one deliverer at a time per import, progress per item):
//   claim   ONE conditional UPDATE sets a fresh token + lease on a committed row that still owes notices and is unclaimed or whose lease is older than 15 minutes.
//   item    each not-yet-delivered item, in the fixed order of noticeList(): a guard UPDATE (token-checked, committed, still owed: the item's DISPATCH INSTANT; 0 rows = the claim
//           was lost or an Undo cancelled the rest, STOP, nothing sent), the render + send, then ONE token-checked progress write (delivered / emailed indices, lease refreshed;
//           0 rows = STOP; a write ERROR keeps the index in memory and the next write carries it). A failing item is recorded and the pass CONTINUES with the next one.
//   finish  all delivered => notices_sent_at set, claim cleared; otherwise the claim is released with the progress kept and the pass reports failure.
// A failure is NEVER counted as delivered (judgeOutcome): a throw, an inbox copy that was expected and not written, an email-only item whose sends all failed. The Undo
// transaction cancels what is still owed (trigger mcdo_store_imports_notices_on_revert), so no item of an undone import starts after the Undo commits.
// Delivery is AT-LEAST-ONCE (owner decision 2026-12-07 s84): an item whose worker died after the send but before its progress write is retried in full; the provider key
// (idempotencyBase) collapses a repeated email with unchanged content within 24 h, and an inbox copy written just before the crash may repeat once.
// The emailed marker (`notices_emailed`, per item index) only serves the ADMIN items (their audience is the admin registry): a retry then asks for the inbox copy only. A CONTACT item's
// audience is the store's CURRENT post, re-read at each attempt (a relink since the first attempt moves it), so the marker cannot say who was emailed: its retry restricts nothing and
// relies on the per-recipient provider key (`<base>:<recipient>:<payload hash>`), under which the original post's emails collapse and a new post's supervisors get theirs (#3223).
// Logs: constant messages, `{ op, code }` only (h14).
import 'server-only'
import { randomUUID } from 'node:crypto'
import type { createAdminClient } from '@/lib/supabase/admin'
import { readImportNotices, noticeList } from './notices'
import { renderNoticeItem, judgeOutcome, type NoticeOutcome } from './lifecycle-notify'

type Admin = ReturnType<typeof createAdminClient>

/** A claim older than this may be taken over (no deliverer lives that long: the cron is capped at 60 s, a server action at 300 s). */
export const NOTICE_LEASE_MS = 15 * 60_000
/** A row still owed this long after its commit that a run could not start or finish is a step error (Cron health). */
export const NOTICE_STUCK_AFTER_MS = 30 * 60_000
const SWEEP_LIMIT = 20

export type DeliverOpts = {
  /** Live epoch-ms clock for the lease and the item-start budget (never the run's fixed start time). Defaults to Date.now. */
  now?: () => number
  /** An item is STARTED only while now() <= this (epoch ms). Omit = no time limit. */
  startItemsUntil?: number
  /** Epoch ms every email of this pass must end by (the cron route's limit minus a margin), passed down as each send's `notAfter`: a slow provider reply
   *  can then not outlive the route. A send cut by it is an ordinary unsuccessful one (parked by the notifier's 'queue' path). Omit = the default send bounds. */
  sendNotAfter?: number
}

export type DeliverResult = {
  outcome: 'done' | 'incomplete' | 'not_owed' | 'lost' | 'unreadable'
  /** Items (or writes) that failed in this pass; > 0 makes the sweep report a step error. */
  failed: number
  /** The pass stopped because the item-start budget ran out. */
  timedOut?: boolean
}

const iso = (ms: number) => new Date(ms).toISOString()
const codeOf = (e: unknown): string | undefined => (typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined)
const ints = (x: unknown): number[] => (Array.isArray(x) ? x.filter((n): n is number => Number.isInteger(n)) : [])

/** Deliver what the import still owes. Resolves with how the pass ended (never throws for a failed item or write). */
export async function deliverImportNotices(admin: Admin, importId: string, opts: DeliverOpts = {}): Promise<DeliverResult> {
  const now = opts.now ?? Date.now
  const token = randomUUID()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const imports = () => (admin as any).from('mcdo_store_imports')
  /** The token-checked row filter: the claim is still ours, the import still committed, something still owed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mine = (q: any) => q.eq('id', importId).eq('status', 'committed').is('notices_sent_at', null).eq('notices_claim', token)

  // 1. claim
  let claimed: { notices: unknown; notices_done: unknown; notices_emailed: unknown } | undefined
  try {
    const { data, error } = await imports()
      .update({ notices_claim: token, notices_claimed_at: iso(now()) })
      .eq('id', importId).eq('status', 'committed').not('notices', 'is', null).is('notices_sent_at', null)
      .or(`notices_claim.is.null,notices_claimed_at.lt.${iso(now() - NOTICE_LEASE_MS)}`)
      .select('notices, notices_done, notices_emailed')
    if (error) {
      console.error('[mcdo-import] notice claim failed', { op: 'notices_claim', code: codeOf(error) })
      return { outcome: 'incomplete', failed: 1 }
    }
    claimed = Array.isArray(data) ? data[0] : undefined
  } catch (e) {
    console.error('[mcdo-import] notice claim failed', { op: 'notices_claim', code: codeOf(e) })
    return { outcome: 'incomplete', failed: 1 }
  }
  if (!claimed) return { outcome: 'not_owed', failed: 0 }

  let failed = 0
  const done = new Set(ints(claimed.notices_done))
  const emailed = new Set(ints(claimed.notices_emailed))
  const arrays = () => ({ notices_done: [...done].sort((a, b) => a - b), notices_emailed: [...emailed].sort((a, b) => a - b) })
  /** Release the claim with the progress kept (an end of the pass that is not "all delivered"). */
  const release = async () => {
    try {
      const { error } = await imports().update({ notices_claim: null, notices_claimed_at: null, ...arrays() }).eq('id', importId).eq('notices_claim', token)
      if (error) { failed += 1; console.error('[mcdo-import] notice claim release failed', { op: 'notices_release', code: codeOf(error) }) }
    } catch (e) {
      failed += 1
      console.error('[mcdo-import] notice claim release failed', { op: 'notices_release', code: codeOf(e) })
    }
  }

  const notices = readImportNotices(claimed.notices)
  if (!notices) {
    console.error('[mcdo-import] notices unreadable', { op: 'notices_unreadable' })
    await release()
    return { outcome: 'unreadable', failed: failed + 1 }
  }
  const items = noticeList(notices)

  // 2. the items not yet delivered, in order
  let timedOut = false
  for (let i = 0; i < items.length; i++) {
    if (done.has(i)) continue
    if (opts.startItemsUntil !== undefined && now() > opts.startItemsUntil) { timedOut = true; break }

    // the dispatch instant: still ours, still committed, still owed (an Undo that committed first cancels the rest: 0 rows, nothing is sent)
    try {
      const { data, error } = await mine(imports().update({ notices_claimed_at: iso(now()) })).select('id')
      if (error) { failed += 1; console.error('[mcdo-import] notice guard failed', { op: 'notices_guard', code: codeOf(error) }); continue }
      if (!Array.isArray(data) || data.length === 0) return { outcome: 'lost', failed }
    } catch (e) {
      failed += 1
      console.error('[mcdo-import] notice guard failed', { op: 'notices_guard', code: codeOf(e) })
      continue
    }

    let outcome: NoticeOutcome | null = null
    try {
      outcome = await renderNoticeItem(admin, notices, items[i], {
        idempotencyBase: `mcdo_import.notice:${importId}:${i}`,
        ...(opts.sendNotAfter !== undefined ? { notAfter: opts.sendNotAfter } : {}),
        ...(emailed.has(i) && items[i].kind !== 'contact' ? { restrictChannels: ['in_app' as const] } : {}),
      })
    } catch (e) {
      failed += 1
      console.error('[mcdo-import] notice item failed', { op: 'notices_item', code: codeOf(e) })
    }
    if (!outcome) continue
    const judged = judgeOutcome(outcome)
    let changed = false
    if (judged.delivered) {
      done.add(i); changed = true
      if (emailed.delete(i)) changed = true
    } else {
      failed += 1
      console.error('[mcdo-import] notice not delivered', { op: 'notices_not_delivered' })
      // The email was accepted but its inbox copy was not written: an admin item's retry asks for the inbox copy only (a contact item's retry re-sends and the provider key collapses repeats).
      if (judged.emailAccepted && !emailed.has(i)) { emailed.add(i); changed = true }
    }
    if (!changed) continue

    // progress: one token-checked write, the lease refreshed. 0 rows = the claim is gone (an Undo, a takeover): stop. An ERROR keeps the index in memory; the next write carries it.
    try {
      const { data, error } = await mine(imports().update({ ...arrays(), notices_claimed_at: iso(now()) })).select('id')
      if (error) { failed += 1; console.error('[mcdo-import] notice progress write failed', { op: 'notices_progress', code: codeOf(error) }); continue }
      if (!Array.isArray(data) || data.length === 0) return { outcome: 'lost', failed }
    } catch (e) {
      failed += 1
      console.error('[mcdo-import] notice progress write failed', { op: 'notices_progress', code: codeOf(e) })
    }
  }

  // 3. finish: everything delivered => mark the row; otherwise give the claim back with the progress kept
  if (items.every((_, i) => done.has(i))) {
    try {
      const { data, error } = await imports()
        .update({ notices_sent_at: iso(now()), notices_claim: null, notices_claimed_at: null, notices_done: arrays().notices_done, notices_emailed: [] })
        .eq('id', importId).eq('notices_claim', token).select('id')
      if (error) { failed += 1; console.error('[mcdo-import] notice finish failed', { op: 'notices_finish', code: codeOf(error) }); return { outcome: 'incomplete', failed } }
      if (!Array.isArray(data) || data.length === 0) return { outcome: 'lost', failed }
    } catch (e) {
      failed += 1
      console.error('[mcdo-import] notice finish failed', { op: 'notices_finish', code: codeOf(e) })
      return { outcome: 'incomplete', failed }
    }
    return { outcome: 'done', failed: 0 }   // a progress write that failed on the way was carried by the write that followed: nothing is left to retry
  }
  await release()
  return { outcome: 'incomplete', failed, ...(timedOut ? { timedOut: true } : {}) }
}

/** Deliver every committed import that still owes notices, oldest first (the mcdo-form-send cron, every tick). One failing row never stops the others; after the loop ONE aggregated
 *  error is thrown when any row failed, or when a row owed for more than 30 minutes could not be started or finished in this run (=> a step error on Cron health). */
export async function sweepImportNotices(admin: Admin, opts: DeliverOpts = {}): Promise<{ rows: number }> {
  const now = opts.now ?? Date.now
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any).from('mcdo_store_imports')
    .select('id, committed_at')
    .eq('status', 'committed').not('notices', 'is', null).is('notices_sent_at', null)
    .order('committed_at', { ascending: true }).order('id', { ascending: true })
    .limit(SWEEP_LIMIT)
  if (error) {
    console.error('[mcdo-import] owed notices read failed', { op: 'notices_sweep_read', code: codeOf(error) })
    throw new Error('mcdo import notices read failed')
  }
  const rows = (Array.isArray(data) ? data : []) as { id: string; committed_at: string | null }[]
  let failedRows = 0
  let stuckRows = 0
  for (const row of rows) {
    const committed = row.committed_at ? Date.parse(row.committed_at) : NaN
    const old = Number.isFinite(committed) && now() - committed > NOTICE_STUCK_AFTER_MS
    if (opts.startItemsUntil !== undefined && now() > opts.startItemsUntil) {
      if (old) stuckRows += 1
      continue
    }
    try {
      const r = await deliverImportNotices(admin, row.id, opts)
      if (r.failed > 0) failedRows += 1
      else if (r.outcome === 'incomplete' && old) stuckRows += 1
    } catch (e) {
      failedRows += 1
      console.error('[mcdo-import] notice delivery threw', { op: 'notices_sweep_row', code: codeOf(e) })
    }
  }
  if (failedRows + stuckRows > 0) {
    console.error('[mcdo-import] owed notices not all delivered', { op: 'notices_sweep', failed: failedRows, stuck: stuckRows })
    throw new Error('mcdo import notices incomplete')
  }
  return { rows: rows.length }
}
