// lib/movements/discipline-notice.ts
// Server-only: delivers the notice a filed discipline-case Request Back To Duty owes the admins (continues eaglewatch-ph/eaglewatch#3416). The committed row IS the outbox: a
// request_back_to_duty with rbtd_is_discipline_case = true and discipline_notice_sent_at NULL is owed (migration 20270215100000). It is delivered from the submit that filed it
// (kickDisciplineNotice, fire-and-forget), from a retry that hits the one-open-RBTD refusal (kickOwedDisciplineNoticesForGuard) and from the discipline-notice-sweep cron
// (sweepDisciplineNotices, every 15 minutes), so a lost save reply or a stopped server still ends with the notice sent.
//
// Protocol (one deliverer at a time per row), the shape of lib/mcdo-stores/import/notice-outbox.ts:
//   claim   ONE conditional UPDATE sets a fresh token + claimed_at on a row that is owed and unclaimed, or whose claim is older than 15 minutes, and returns the row.
//   send    (a notice already in the inbox for the movement counts as delivered) fireMovementNotification with the row's own guard / detachment / submitted_by / violation count (admin client: the cron has no session).
//   finish  success => ONE token-checked UPDATE stamps discipline_notice_sent_at and clears the claim. Failure => the claim is released, the row stays owed and backs off: the same UPDATE adds one to
//           discipline_notice_attempts and sets discipline_notice_next_attempt_at (15 min, doubling, capped at 2 h; migration 20270215100200). The cron sweep reads only rows that are due, so rows
//           that keep failing cannot spend every run's start budget and hide a deliverable row filed after them. The two kicks call deliverDisciplineNotice directly and ignore the back-off.
// Delivery is AT-LEAST-ONCE (owner decision 2026-12-07 for the McDo notices): a worker that dies between the inbox insert and the stamp may repeat the inbox copy once, after the lease.
// A row still owed 24 hours after it was filed is given up (stamped, counted as abandoned so the run reports degraded), as email-retry abandons a queued email after 24 h.
// Nothing here throws. Logs: constant messages, `{ op, code }` only (h14).
import 'server-only'
import { randomUUID } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { fireMovementNotification } from './notifications'

type Admin = ReturnType<typeof createAdminClient>

/** A claim older than this may be taken over (no deliverer lives that long: the cron is capped at 60 s, a server action at 300 s). */
export const DISCIPLINE_NOTICE_LEASE_MS = 15 * 60_000
/** The sweep leaves a row alone this long after it was filed, so it never races the submit that filed it. */
export const DISCIPLINE_NOTICE_SWEEP_MIN_AGE_MS = 2 * 60_000
/** A row still owed this long after it was filed is given up. */
export const DISCIPLINE_NOTICE_GIVE_UP_AFTER_MS = 24 * 60 * 60_000
/** After a failed delivery the sweep leaves the row alone this long; every further failure doubles it. */
export const DISCIPLINE_NOTICE_BACKOFF_BASE_MS = 15 * 60_000
/** The back-off never grows past this. */
export const DISCIPLINE_NOTICE_BACKOFF_MAX_MS = 2 * 60 * 60_000
const SWEEP_LIMIT = 20

/** How long the sweep leaves a row alone after its `attempts`-th failed delivery (1 = the first). */
const backoffMs = (attempts: number) => Math.min(DISCIPLINE_NOTICE_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 10), DISCIPLINE_NOTICE_BACKOFF_MAX_MS)

export type DisciplineNoticeOutcome = 'sent' | 'not_owed' | 'failed' | 'lost'

export type DisciplineNoticeOpts = {
  /** Epoch-ms clock (tests). Defaults to Date.now. */
  now?: () => number
}

const iso = (ms: number) => new Date(ms).toISOString()
const codeOf = (e: unknown): string | undefined => (typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined)
const TABLE = 'guard_movement_reports'

/** The rows this outbox owes: an RBTD saved with the discipline flag whose notice has not been stamped. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const owed = (q: any) => q.eq('movement_type', 'request_back_to_duty').eq('rbtd_is_discipline_case', true).is('discipline_notice_sent_at', null)

/** Deliver the notice one movement owes. Resolves with how the pass ended; never throws. */
export async function deliverDisciplineNotice(admin: Admin, movementId: string, opts: DisciplineNoticeOpts = {}): Promise<DisciplineNoticeOutcome> {
  const now = opts.now ?? Date.now
  const token = randomUUID()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = () => (admin as any).from(TABLE)

  // 1. claim
  let row: { id: string; guard_id: string; detachment_id: string | null; movement_type: string; submitted_by: string | null; rbtd_violation_count: number | null; discipline_notice_attempts: number | null } | undefined
  try {
    const { data, error } = await owed(rows().update({ discipline_notice_claim: token, discipline_notice_claimed_at: iso(now()) }).eq('id', movementId))
      .or(`discipline_notice_claim.is.null,discipline_notice_claimed_at.lt.${iso(now() - DISCIPLINE_NOTICE_LEASE_MS)}`)
      .select('id, guard_id, detachment_id, movement_type, submitted_by, rbtd_violation_count, discipline_notice_attempts')
    if (error) {
      console.error('[discipline-notice] claim failed', { op: 'claim', code: codeOf(error) })
      return 'failed'
    }
    row = Array.isArray(data) ? data[0] : undefined
  } catch (e) {
    console.error('[discipline-notice] claim failed', { op: 'claim', code: codeOf(e) })
    return 'failed'
  }
  if (!row) return 'not_owed'
  const failedBefore = Number(row.discipline_notice_attempts ?? 0)

  /** Give the claim back (the row stays owed) and record the failed attempt with its back-off. A failed release is harmless: the lease runs out. */
  const release = async () => {
    const attempts = failedBefore + 1
    try {
      const { error } = await rows()
        .update({ discipline_notice_claim: null, discipline_notice_claimed_at: null, discipline_notice_attempts: attempts, discipline_notice_next_attempt_at: iso(now() + backoffMs(attempts)) })
        .eq('id', movementId).eq('discipline_notice_claim', token)
      if (error) console.error('[discipline-notice] release failed', { op: 'release', code: codeOf(error) })
    } catch (e) {
      console.error('[discipline-notice] release failed', { op: 'release', code: codeOf(e) })
    }
  }

  // 2. send. A notice already in the inbox for this movement counts as delivered (the old app notified rows filed between the migration and this deploy; a stamp that errored leaves the same trace): stamp it, send nothing.
  let delivered = false
  let inInbox = false
  let checked = false
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (admin as any).from('notifications').select('id').eq('kind', 'movement_discipline_case_filed').eq('related_movement_id', movementId).limit(1)
    if (error) console.error('[discipline-notice] inbox check failed', { op: 'inbox_check', code: codeOf(error) })
    else { checked = true; inInbox = Array.isArray(data) && data.length > 0 }
  } catch (e) {
    console.error('[discipline-notice] inbox check failed', { op: 'inbox_check', code: codeOf(e) })
  }
  if (!checked) {
    // The check could not be read: sending now could repeat a notice that is already out, so the row stays owed and is retried (fail closed).
  } else if (inInbox) {
    delivered = true
  } else if (!row.submitted_by) {
    console.error('[discipline-notice] row has no filer', { op: 'send' })   // the notice names the filer; nothing to send until the 24 h give-up
  } else {
    try {
      delivered = await fireMovementNotification('movement_discipline_case_filed', {
        movementId: row.id,
        guardId: row.guard_id,
        detachmentId: row.detachment_id || null,
        movementType: row.movement_type,
        actorUserId: row.submitted_by,
        violationCount: Number(row.rbtd_violation_count ?? 0),
      }, { client: admin })
    } catch (e) {
      console.error('[discipline-notice] send failed', { op: 'send', code: codeOf(e) })
    }
  }
  if (!delivered) {
    await release()
    return 'failed'
  }

  // 3. finish: ONE token-checked stamp. 0 rows = the claim was taken over (the lease ran out): that deliverer owns the row now.
  try {
    const { data, error } = await rows()
      .update({ discipline_notice_sent_at: iso(now()), discipline_notice_claim: null, discipline_notice_claimed_at: null })
      .eq('id', movementId).eq('discipline_notice_claim', token).is('discipline_notice_sent_at', null)
      .select('id')
    if (error) {
      // The notice went out but is not recorded: the claim stays, and the row is delivered again after the lease (at-least-once).
      console.error('[discipline-notice] stamp failed', { op: 'stamp', code: codeOf(error) })
      return 'failed'
    }
    if (!Array.isArray(data) || data.length === 0) return 'lost'
  } catch (e) {
    console.error('[discipline-notice] stamp failed', { op: 'stamp', code: codeOf(e) })
    return 'failed'
  }
  return 'sent'
}

export type DisciplineNoticeSweepResult = {
  /** Owed rows this run looked at (older than the minimum age, younger than the give-up age). */
  scanned: number
  sent: number
  /** Rows whose delivery failed this run (they stay owed and are retried after their back-off). */
  failed: number
  /** Rows given up this run (owed for more than 24 h). */
  abandoned: number
  /** Owed rows (any age) whose next attempt is still in the future: they are not read this run and are retried when due. */
  waiting: number
  /** True when the count of waiting rows could not be read (set only then). */
  waitingUnknown?: true
}

/** Deliver every owed notice older than 2 minutes that is due (never tried first, then retries whose back-off is over), oldest first, and give up the ones owed for more than 24 h (the discipline-notice-sweep cron). One failing row never stops the
 *  others. Throws only when the owed rows cannot be read at all (a failed run on Cron health); a row that failed or was given up is reported in the result, never thrown. */
export async function sweepDisciplineNotices(admin: Admin, opts: DisciplineNoticeOpts & { limit?: number; startRowsUntil?: number } = {}): Promise<DisciplineNoticeSweepResult> {
  const now = opts.now ?? Date.now
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = () => (admin as any).from(TABLE)
  const result: DisciplineNoticeSweepResult = { scanned: 0, sent: 0, failed: 0, abandoned: 0, waiting: 0 }

  // 1. give up what has been owed too long (one statement; a claim does not matter: the 24 h are over)
  {
    const { data, error } = await owed(rows().update({ discipline_notice_sent_at: iso(now()), discipline_notice_claim: null, discipline_notice_claimed_at: null }))
      .lt('created_at', iso(now() - DISCIPLINE_NOTICE_GIVE_UP_AFTER_MS))
      .select('id')
    if (error) {
      console.error('[discipline-notice] give-up failed', { op: 'give_up', code: codeOf(error) })
      result.failed += 1
    } else {
      result.abandoned = Array.isArray(data) ? data.length : 0
      if (result.abandoned > 0) console.error('[discipline-notice] notices given up after 24 h', { op: 'give_up', count: result.abandoned })
    }
  }

  // 2. deliver the rest, oldest first, in two passes: rows never tried (next attempt NULL) first, then the retries that are due. Within a pass, batch after batch (keyset on created_at, id)
  //    while the start budget lasts. Rows whose delivery was unsuccessful stay owed and are passed over within this run (the cursor) and across runs (their back-off). Never-tried rows
  //    go first so that no number of older retries can use up the run's start budget ahead of a notice that has not been attempted yet.
  const batch = opts.limit ?? SWEEP_LIMIT
  const passes: ((q: any) => any)[] = [   // eslint-disable-line @typescript-eslint/no-explicit-any
    (q) => q.is('discipline_notice_next_attempt_at', null),
    (q) => q.lte('discipline_notice_next_attempt_at', iso(now())),
  ]
  let budgetSpent = false
  for (const pass of passes) {
    let cursor: { created_at: string; id: string } | null = null
    while (!budgetSpent) {
      let q = pass(owed(rows().select('id, created_at'))).lte('created_at', iso(now() - DISCIPLINE_NOTICE_SWEEP_MIN_AGE_MS))
      if (cursor) q = q.or(`created_at.gt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.gt.${cursor.id})`)
      const { data, error } = await q.order('created_at', { ascending: true }).order('id', { ascending: true }).limit(batch)
      if (error) {
        console.error('[discipline-notice] owed read failed', { op: 'sweep_read', code: codeOf(error) })
        throw new Error('discipline notice read failed')
      }
      const page = (Array.isArray(data) ? data : []) as { id: string; created_at: string }[]
      for (const r of page) {
        if (opts.startRowsUntil !== undefined && now() > opts.startRowsUntil) { budgetSpent = true; break }
        result.scanned += 1
        const outcome = await deliverDisciplineNotice(admin, r.id, opts)
        if (outcome === 'sent') result.sent += 1
        else if (outcome === 'failed') result.failed += 1
        // 'not_owed' / 'lost': another deliverer has it (or it was stamped since the read): nothing to count
      }
      if (budgetSpent || page.length < batch) break
      cursor = { created_at: page[page.length - 1].created_at, id: page[page.length - 1].id }
    }
  }

  // 3. the owed rows still waiting out a back-off, so the run can say so (Cron health reads only the newest run, and a waiting row is not read above)
  try {
    const { count, error } = await owed(rows().select('id', { count: 'exact', head: true })).gt('discipline_notice_next_attempt_at', iso(now()))
    if (error) {
      console.error('[discipline-notice] waiting count failed', { op: 'waiting_count', code: codeOf(error) })
      result.waitingUnknown = true   // an unreadable count must not read as "nothing waiting": the run reports degraded
    } else result.waiting = count ?? 0
  } catch (e) {
    console.error('[discipline-notice] waiting count failed', { op: 'waiting_count', code: codeOf(e) })
    result.waitingUnknown = true
  }
  return result
}

/** Deliver the notice of a movement just filed, without blocking the caller (the submit): fire-and-forget, never throws, never rejects. */
export function kickDisciplineNotice(movementId: string): void {
  void (async () => {
    try {
      await deliverDisciplineNotice(createAdminClient(), movementId)
    } catch (e) {
      console.error('[discipline-notice] kick failed', { op: 'kick', code: codeOf(e) })
    }
  })()
}

/** A retry after a lost save reply is refused by the one-open-RBTD rule; the open request it names may still owe its notice: deliver it now, without blocking the refusal. */
export function kickOwedDisciplineNoticesForGuard(guardId: string): void {
  void (async () => {
    try {
      const admin = createAdminClient()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await owed((admin as any).from(TABLE).select('id')).eq('guard_id', guardId).order('created_at', { ascending: true }).limit(5)
      if (error) {
        console.error('[discipline-notice] guard read failed', { op: 'kick_read', code: codeOf(error) })
        return
      }
      for (const r of (Array.isArray(data) ? data : []) as { id: string }[]) await deliverDisciplineNotice(admin, r.id)
    } catch (e) {
      console.error('[discipline-notice] kick failed', { op: 'kick', code: codeOf(e) })
    }
  })()
}
