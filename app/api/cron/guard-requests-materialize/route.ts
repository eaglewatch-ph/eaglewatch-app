// app/api/cron/guard-requests-materialize/route.ts
//
// Nightly (00:00 PHT) Vercel cron — replaces the pg_cron job of the same name.
// State changes stay in SQL: `cron_materialize_due_requests()` materializes
// approved requests due in the catch-up window (via `materialize_one_request`,
// the single authoritative write path), auto-returns Swap/Consec day-offs, and
// stamps the blocked-materialization audit breadcrumbs — then returns one row
// per event instead of inserting `notifications` rows itself. This route fires
// the notifications through `fanOutNotifications`, which consults the registry
// per kind (route_via_registry / enabled / channels / user opt-outs) — the
// reason for the move: the headless pg_cron RPC could never resolve a registry
// audience, keeping request_materialized / request_auto_returned /
// request_materialization_blocked stuck on legacy hardcoded recipients.
//
// Closed-target transfers (plan 2026-11-11-revert-closed-store-guard, 3b-1 B8): the route ALWAYS passes p_emit_store_closed: true, which
// turns on the NEW event `blocked_store_closed` (one per request, once). It maps to the same materialization_blocked notification with
// payload block_reason 'store_closed' + the target store's name and closing date (read here from the request's admin_assigned_detachment_id:
// the SQL row carries no store info). The old argument-less rpc is never called by this route (the SQL default only keeps the OLD app safe
// during the migration-first interval; a new app against the old function would fail on the named argument, so roll back app first).
//
// Stuck transfers (co-guard vote integrity PR): after the run the route calls guard_request_stuck_sweep (counts only: stuck_total /
// pending_total / unkeyed_total), then delivers the stuck-transfer notices recorded in guard_request_stuck_transfers: a notice to the filing
// supervisor (materialization_blocked, block_reason 'still_busy') and an admin inbox notice (admin kind guard_request.transfer_stuck), each with
// its own durable stamp. GUARANTEE: the IN-APP notice is at-least-once per channel per approval episode, deduped by an existence check before each
// send (a notice created at or after the episode's approved_at); EMAIL is best effort (it rides the in-app send, the personal email path has no
// idempotency key and the provider key lasts 24 h), repeated only when the in-app existence check also missed, and lost if the provider fails.
// The loop pages the table by request_id (100 a page, at most 50 pages a run) and stops starting rows 200 s after the handler began
// (maxDuration is 300) so the cron-health row is always written; whatever is left goes out the next night.
//
// Failure shape: the RPC's state changes commit before fan-out runs, and a
// materialized request is never revisited (materialized_movement_id guard), so
// a failed fan-out means that notification is lost — surfaced as a `degraded`
// run (amber, non-paging) rather than a hard failure. The exception is the expired-licence duty block (enforce mode): the SQL returns
// blocked_licence / blocked_licence_return on EVERY run until this route confirms delivery, so after the loop it calls
// guard_request_licence_hold_mark_notified with the ids whose fan-out succeeded; a failed fan-out is simply retried next run.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { guardRequestsMaterialize } from '@/lib/cron-health/registry'
import { fanOutNotifications, type NotificationEvent } from '@/lib/guard-requests/notifications'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { REQUEST_TYPE_TO_MOVEMENT_TYPE } from '@/lib/quick-file/available-types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { RequestStatus, RequestType } from '@/lib/guard-requests/types'
import { adminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

/** Row shape of cron_materialize_due_requests() (out_-prefixed to dodge
 *  plpgsql variable/column ambiguity — see the migration comment). */
type MaterializeEventRow = {
  out_event: 'materialized' | 'auto_returned' | 'blocked' | 'blocked_store_closed' | 'blocked_licence' | 'blocked_licence_return'
  out_request_id: string
  out_guard_status: string | null
}

const EVENT_FOR: Record<MaterializeEventRow['out_event'], NotificationEvent> = {
  materialized: 'materialized',
  auto_returned: 'auto_returned',
  blocked: 'materialization_blocked',
  blocked_store_closed: 'materialization_blocked',
  // Expired-licence duty block (enforce mode only): a transfer the nightly run refused (EWL01) / a guard left on a day-off because the return
  // could not be proven (rev 5, F5). Both reach HR and the supervisor as the existing blocked notice with their own block_reason.
  blocked_licence: 'materialization_blocked',
  blocked_licence_return: 'materialization_blocked',
}

type RequestRow = {
  id: string
  request_type: RequestType
  subject_guard_id: string
  filing_supervisor_id: string
  detachment_id: string
  /** The transfer's target store (set at approval); the closed-target notice names it. */
  admin_assigned_detachment_id: string | null
  start_date: string
  end_date: string | null
  status: RequestStatus
  /** The approval episode and the materialized movement: they identify an event instance for the once-only notice key. */
  approved_at: string | null
  materialized_movement_id: string | null
}

/** A stable id of ONE event instance for fanOutNotifications' once-only claim: request + event + the episode that identifies it (the movement for
 *  `materialized`, else the approval time; a re-approval or a new movement is a new notice). Per-event extras keep two instances of one episode
 *  apart (the closed target store, the guard status, the end date). No episode value, no key: behaviour unchanged. */
function eventKeyFor(ev: MaterializeEventRow, req: RequestRow): string | undefined {
  const episode = ev.out_event === 'materialized' ? (req.materialized_movement_id ?? req.approved_at) : req.approved_at
  if (!episode) return undefined
  const extra =
    ev.out_event === 'blocked_store_closed' ? req.admin_assigned_detachment_id
    : ev.out_event === 'blocked' ? ev.out_guard_status
    : ev.out_event === 'auto_returned' ? req.end_date
    : null
  return [req.id, ev.out_event, episode, ...(extra ? [extra] : [])].join('|')
}

// ---- stuck transfers -------------------------------------------------------------------------------------------------------------------

const STUCK_MIN_NIGHTS = 7
const STUCK_ADMIN_KIND = 'guard_request.transfer_stuck'
const STUCK_PAGE_SIZE = 100
const STUCK_MAX_PAGES = 50
/** No new stuck-transfer row is started once this long has passed since the handler began (maxDuration is 300 s). */
const STUCK_DEADLINE_MS = 200_000
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

type StuckRow = {
  request_id: string
  /** The episode key, as PostgREST returned it: kept a STRING (microseconds) for the stamp's equality filter, never parsed to a Date. */
  approved_at: string
  night_count: number
  first_night: string
  last_night: string
  supervisor_notified_at: string | null
  admin_notified_at: string | null
}

/** The request as the delivery reads it: the approval episode (approved_at, the RAW string) and the materialized link decide whether the stuck row is still current. */
type StuckRequestRow = RequestRow & { approved_at: string | null; materialized_movement_id: string | null }

type StuckStats = { delivered: number; failures: number; unstarted: number; capped: boolean; readFailedCode: string | null }

/** The sweep's counts, or null when it failed (the caller turns that into an amber detail). */
function readSweep(data: unknown): { stuck: number; pending: number; unkeyed: number } | null {
  const row = Array.isArray(data) ? data[0] : data
  if (row === null || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
  return { stuck: n(r.stuck_total), pending: n(r.pending_total), unkeyed: n(r.unkeyed_total) }
}

/** True when a notice of this channel already exists for THIS approval episode (created at or after approved_at AND carrying the same episode key in
 *  its payload, so a late notice of an earlier episode never stands in for this one). A failed check answers false: at-least-once matters more than a
 *  possible repeat. */
async function noticeExists(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any, channel: 'supervisor' | 'admin', row: StuckRow,
): Promise<boolean> {
  try {
    const q = channel === 'supervisor'
      ? sb.from('notifications').select('id')
          .eq('kind', 'request_materialization_blocked').eq('related_request_id', row.request_id)
          .eq('payload->>block_reason', 'still_busy').eq('payload->>episode', row.approved_at).gte('created_at', row.approved_at).limit(1)
      : sb.from('admin_notifications').select('id')
          .eq('type', STUCK_ADMIN_KIND).eq('resource_type', 'guard_request').eq('resource_id', row.request_id)
          .eq('payload->>episode', row.approved_at).gte('created_at', row.approved_at).limit(1)
    const { data, error } = await q
    return !error && Array.isArray(data) && data.length > 0
  } catch {
    return false
  }
}

/** Records that a channel was delivered. The filters carry the RAW approved_at and require the stamp to be NULL: 0 rows back means the row
 *  was reset (a new episode) or already stamped, which is reported as a failure rather than guessed at. */
async function stampChannel(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any, col: 'supervisor_notified_at' | 'admin_notified_at', row: StuckRow,
): Promise<boolean> {
  try {
    const { data, error } = await sb
      .from('guard_request_stuck_transfers')
      .update({ [col]: new Date().toISOString() })
      .eq('request_id', row.request_id)
      .eq('approved_at', row.approved_at)
      .is(col, null)
      .select('request_id')
    return !error && Array.isArray(data) && data.length > 0
  } catch {
    return false
  }
}

async function deliverStuckTransfers(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any, startedAt: number,
): Promise<StuckStats> {
  const stats: StuckStats = { delivered: 0, failures: 0, unstarted: 0, capped: false, readFailedCode: null }
  let cursor = NIL_UUID
  for (let page = 0; page < STUCK_MAX_PAGES; page++) {
    const { data, error } = await sb
      .from('guard_request_stuck_transfers')
      .select('request_id, approved_at, night_count, first_night, last_night, supervisor_notified_at, admin_notified_at')
      .not('stuck_at', 'is', null)
      .or('supervisor_notified_at.is.null,admin_notified_at.is.null')
      .order('request_id')
      .gt('request_id', cursor)
      .limit(STUCK_PAGE_SIZE)
    if (error) { stats.readFailedCode = typeof error.code === 'string' ? error.code : 'unknown'; return stats }
    const rows: StuckRow[] = data ?? []
    if (rows.length === 0) return stats

    let requests: StuckRequestRow[] = []
    try {
      requests = await selectAllInChunks<StuckRequestRow>(rows.map((r) => r.request_id), (chunk) =>
        sb.from('guard_requests')
          .select('id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, status, approved_at, materialized_movement_id')
          .in('id', chunk))
    } catch {
      stats.failures += rows.length
      cursor = rows[rows.length - 1].request_id
      if (rows.length < STUCK_PAGE_SIZE) return stats
      continue
    }
    const byId = new Map(requests.map((r) => [r.id, r]))

    for (let i = 0; i < rows.length; i++) {
      if (Date.now() - startedAt >= STUCK_DEADLINE_MS) { stats.unstarted += rows.length - i; return stats }
      const row = rows[i]
      const request = byId.get(row.request_id)
      if (!request) continue   // the request is gone (its stuck row goes with it)
      // The stuck row was read before this send: skip (send nothing, stamp nothing, count nothing) a request that is no longer the SAME approved,
      // unmaterialized episode (cancelled, undone, re-approved = a new approved_at, or applied since); the next sweep deletes or restarts its row.
      if (request.status !== 'approved' || request.materialized_movement_id !== null || request.approved_at !== row.approved_at) continue
      let rowFailed = false

      if (row.supervisor_notified_at === null) {
        let ok = false
        try {
          if (await noticeExists(sb, 'supervisor', row)) ok = true
          else {
            const res = await fanOutNotifications(request, 'materialization_blocked', {
              extraPayload: { block_reason: 'still_busy', request_type: request.request_type, first_night: row.first_night, nights: row.night_count, episode: row.approved_at },
              // this leg stamps delivery: a failed audience read must throw (stamp stays NULL, retried next night), never resolve to a smaller audience (#2322)
              strictAudience: true,
            })
            // Delivered = rows written, or a genuine nothing-to-send reason. "sent" with 0 rows proves nothing went out.
            ok = !!res && (res.inserted > 0 || res.reason !== 'sent')
          }
        } catch { ok = false }
        if (!(ok && (await stampChannel(sb, 'supervisor_notified_at', row)))) { rowFailed = true; stats.failures++ }
      }

      if (row.admin_notified_at === null) {
        let ok = false
        try {
          if (await noticeExists(sb, 'admin', row)) ok = true
          else {
            const res = await notifyAdmins({
              allFailed: 'queue',
              type: STUCK_ADMIN_KIND,
              priority: 'high',
              detachmentId: request.detachment_id,
              resourceType: 'guard_request',
              resourceId: row.request_id,
              title: 'Transfer request has not started',
              body: `An approved transfer was not applied on ${row.night_count} nightly runs since ${row.first_night} (a guard or store record was busy, or the request changed). It keeps retrying; open the request to check it or cancel it.`,
              payload: { request_id: row.request_id, request_type: request.request_type, first_night: row.first_night, nights: row.night_count, episode: row.approved_at },
              idempotencyBase: `${STUCK_ADMIN_KIND}:${row.request_id}:${row.approved_at}`,
            })
            ok = res.skipped === 'disabled' || adminNoticeDelivered(res)
          }
        } catch { ok = false }
        if (!(ok && (await stampChannel(sb, 'admin_notified_at', row)))) { rowFailed = true; stats.failures++ }
      }
      if (!rowFailed) stats.delivered++
    }
    cursor = rows[rows.length - 1].request_id
    if (rows.length < STUCK_PAGE_SIZE) return stats
    if (page === STUCK_MAX_PAGES - 1) stats.capped = true
  }
  return stats
}

export const GET = withCronHealth(guardRequestsMaterialize, async (sb) => {
  const startedAt = Date.now()
  const { data, error } = await sb.rpc('cron_materialize_due_requests', { p_emit_store_closed: true })
  // Constant message + the SQLSTATE only: never the database's own text (h14).
  if (error) throw new Error(`cron_materialize_due_requests failed (code ${error.code ?? 'unknown'})`)
  const events: MaterializeEventRow[] = data ?? []

  const counts = {
    materialized: events.filter((e) => e.out_event === 'materialized').length,
    autoReturned: events.filter((e) => e.out_event === 'auto_returned').length,
    blocked: events.filter((e) => e.out_event === 'blocked').length,
    blockedStoreClosed: events.filter((e) => e.out_event === 'blocked_store_closed').length,
    blockedLicence: events.filter((e) => e.out_event === 'blocked_licence').length,
    blockedLicenceReturn: events.filter((e) => e.out_event === 'blocked_licence_return').length,
  }
  const ids = [...new Set(events.map((e) => e.out_request_id))]
  const requests: RequestRow[] = await selectAllInChunks<RequestRow>(ids, (chunk) =>
    sb
      .from('guard_requests')
      .select('id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, status, approved_at, materialized_movement_id')
      .in('id', chunk),
  )
  const byId = new Map(requests.map((r) => [r.id, r]))

  // The closed target stores, for the blocked_store_closed notices only. A failed read must not cost the notice: it goes out with null
  // store fields and the renderer's generic wording ("the target store").
  const closedIds = [...new Set(
    events.filter((e) => e.out_event === 'blocked_store_closed')
      .map((e) => byId.get(e.out_request_id)?.admin_assigned_detachment_id)
      .filter((id): id is string => typeof id === 'string'),
  )]
  const closedStores = new Map<string, { name: string | null; end_date: string | null }>()
  if (closedIds.length > 0) {
    try {
      const rows = await selectAllInChunks<{ id: string; name: string | null; end_date: string | null }>(closedIds, (chunk) =>
        sb.from('detachments').select('id, name, end_date').in('id', chunk),
      )
      for (const d of rows) closedStores.set(d.id, { name: d.name ?? null, end_date: d.end_date ?? null })
    } catch {
      // keep the empty map
    }
  }

  // Sequential on purpose: nightly volume is single-digit-to-tens, and each
  // fan-out already parallelizes its own lookups. Awaited (unlike the action
  // call sites' fire-and-forget) — an unawaited promise in a cron lambda can
  // be killed at response time.
  let fanoutFailures = 0
  // Licence events whose notice was delivered: the SQL stops re-sending them once these are marked.
  const licenceDelivered = new Set<string>()
  if (events.length > 0) await fanOutEvents()
  async function fanOutEvents() {
  for (const ev of events) {
    const req = byId.get(ev.out_request_id)
    if (!req) {
      fanoutFailures++
      continue
    }
    const extraPayload =
      ev.out_event === 'materialized'
        ? { movement_type: REQUEST_TYPE_TO_MOVEMENT_TYPE[req.request_type] }
        : ev.out_event === 'auto_returned'
          ? { request_type: req.request_type }
          : ev.out_event === 'blocked_licence' || ev.out_event === 'blocked_licence_return'
            ? { block_reason: ev.out_event === 'blocked_licence' ? 'licence' : 'licence_return', request_type: req.request_type }
          : ev.out_event === 'blocked_store_closed'
            ? {
                block_reason: 'store_closed',
                request_type: req.request_type,
                store_name: closedStores.get(req.admin_assigned_detachment_id ?? '')?.name ?? null,
                end_date: closedStores.get(req.admin_assigned_detachment_id ?? '')?.end_date ?? null,
              }
            : { guard_status: ev.out_guard_status, request_type: req.request_type }
    try {
      const isLicence = ev.out_event === 'blocked_licence' || ev.out_event === 'blocked_licence_return'
      // A licence notice stamps delivery: a failed registry or recipient read must THROW (retried next run), never resolve to a smaller audience that
      // would read as delivered (same as the stuck-transfer leg, #2322).
      // eventKey: a repeat of this event (the nightly re-run of a licence-hold notice, a re-processed event) writes no second inbox row and sends no second email.
      const eventKey = eventKeyFor(ev, req)
      const res = await fanOutNotifications(req, EVENT_FOR[ev.out_event], {
        extraPayload, ...(isLicence ? { strictAudience: true } : {}), ...(eventKey ? { eventKey } : {}),
      })
      // "sent" with 0 rows proves nothing went out: leave that licence notice unmarked so the next run sends it again.
      if (isLicence && !(res && res.reason === 'sent' && res.inserted === 0)) {
        licenceDelivered.add(ev.out_request_id)
      }
    } catch {
      fanoutFailures++
    }
  }
  }

  // Stuck transfers: the sweep first (counts only), then delivery. A failed sweep never fails the run (amber).
  const details: string[] = []
  if (fanoutFailures > 0) {
    details.push(`${fanoutFailures} of ${events.length} notification fan-outs failed (state changes already committed; licence notices are retried next run, any other notice is lost)`)
  }
  // One call after the loop, never throwing: a failure only turns the run amber (the licence notices are then sent again next run).
  if (licenceDelivered.size > 0) {
    try {
      const marked = await sb.rpc('guard_request_licence_hold_mark_notified', { p_request_ids: [...licenceDelivered] })
      if (marked.error) details.push(`licence notices sent but not marked delivered (code ${marked.error.code ?? 'unknown'}); they will be sent again next run`)
    } catch {
      details.push('licence notices sent but not marked delivered; they will be sent again next run')
    }
  }
  const sweepReply = await sb.rpc('guard_request_stuck_sweep', { p_min_nights: STUCK_MIN_NIGHTS })
  const sweep = sweepReply.error ? null : readSweep(sweepReply.data)
  if (sweepReply.error || !sweep) {
    details.push(`stuck-transfer check failed (code ${sweepReply.error?.code ?? 'unknown'})`)
  }
  const stuckStats = await deliverStuckTransfers(sb, startedAt)
  if (sweep && sweep.stuck > 0) {
    details.push(`${sweep.stuck} approved transfer(s) not applied on ${STUCK_MIN_NIGHTS}+ nightly runs (a guard or store record was busy, or the request changed); see each request's activity`)
  }
  if (sweep && sweep.unkeyed > 0) details.push(`${sweep.unkeyed} approved transfer(s) have no approval time; the stuck check cannot track them`)
  if (stuckStats.readFailedCode) details.push(`stuck-transfer notices could not be read (code ${stuckStats.readFailedCode})`)
  if (stuckStats.failures > 0) details.push(`${stuckStats.failures} stuck-transfer notice(s) could not be delivered or recorded (retried next run)`)
  if (stuckStats.unstarted > 0) details.push(`${stuckStats.unstarted} stuck-transfer notice(s) pending (time limit reached; sent next run)`)
  if (stuckStats.capped) details.push('stuck-transfer notice(s) pending beyond this run\'s page limit (sent next run)')

  const result = {
    ...counts,
    ...(sweep ? { stuckTotal: sweep.stuck, stuckPending: sweep.pending, unkeyedTotal: sweep.unkeyed } : {}),
    stuckDelivered: stuckStats.delivered,
  }
  if (details.length > 0) return { ...result, degraded: true, degraded_detail: details.join('; ') }
  // A cheap no-op only when there was nothing at all: no events, the sweep ran clean, nothing stuck or pending.
  if (events.length === 0 && sweep && sweep.pending === 0 && stuckStats.delivered === 0) return { ...counts, skipped: true }
  return result
})
