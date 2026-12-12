// lib/doc201/overdue-digest.ts
// The weekly HR digest of overdue hard-copy promises (owner extra c), sent from inside the daily doc201-promise-sweep run on a PHT Monday.
// SQL owns the numbers (doc201_overdue_digest_figures: the same projection as the badges / the Overview counts). The once-per-ISO-week claim
// lives in the database too (doc201_digest_claim_take, the dq_notify_claims shape, never an app read-then-insert): two concurrent runs send
// once. A claim has a lifecycle (lib/doc201/digest-claims.ts): taken before the send, marked delivered after it, given back when the send
// fails or finds the kind disabled; a claim whose run died (or whose release failed) is reclaimed by the next run after the stale window.
// This file words the digest and sends it through notifyAdmins (the registry kind's audience + channels). Counts and detachment names only;
// constant log text (h14).
import { dayOfWeekPHT } from '@/lib/datetime/pht'
import { markDigestDelivered, releaseDigestClaim, takeDigestClaim } from './digest-claims'
import { adminNoticeDelivered } from '@/lib/notifications/notice-delivered'

export const DOC201_OVERDUE_DIGEST_KIND = 'doc201.overdue_promises_digest'
/** doc201_digest_claims.kind of this digest (the HR licence notice uses 'license_offscreen_digest'); window_key = the ISO week of the run. */
export const OVERDUE_CLAIM_KIND = 'overdue_digest'

export type OverdueDigestTop = { detachment_id: string; name: string; overdue: number; with_supervisor_overdue: number; worst_overdue_days: number }
export type OverdueDigestTotals = {
  overdue: number; with_supervisor_overdue: number; current_lane: number; pending_lane: number; guards: number; detachments: number; worst_overdue_days: number
}

export type OverdueDigestResult = {
  /** sent = delivered; nothing = no overdue promise; already_sent = this ISO week was delivered; in_progress = another run holds an
   *  undelivered claim younger than the stale window (probably mid-send; not a failure); disabled = the registry kind is off (at the gate, or
   *  found off at delivery, in which case the claim was given back); failed = nothing (or not everything) went out, or the gate could not be read. */
  digest: 'sent' | 'skipped_not_monday' | 'disabled' | 'nothing' | 'already_sent' | 'in_progress' | 'failed'
  digestOverdue?: number
  /** The notice WENT OUT but the claim could not be stamped delivered. The week stays reclaimable: a manual re-run after the stale window
   *  could send it again (a possible duplicate beats a lost notice). Cron health shows this as degraded. */
  deliveredMarkFailed?: boolean
}

type NotifyFn = (n: { type: string; priority: 'medium'; title: string; body: string; payload: Record<string, unknown>; strictRegistry: true; idempotencyBase: string; allFailed: 'queue' | 'caller-retries' }) => Promise<{ inAppExpected: boolean; inAppRowId: string | null; skipped?: 'disabled'; emailFailed?: boolean }>

const plural = (n: number, w: string, many = w + "s") => `${n} ${n === 1 ? w : many}`

/** Pure wording. `top` is already ordered (most overdue first). */
export function buildOverdueDigest(totals: OverdueDigestTotals, top: OverdueDigestTop[], week: string): { title: string; body: string; payload: Record<string, unknown> } {
  const lines = [
    `${plural(totals.overdue, 'hard copy', 'hard copies')} ${totals.overdue === 1 ? 'is' : 'are'} past the due date across ${plural(totals.detachments, 'detachment')}.`,
    `${totals.with_supervisor_overdue} of them ${totals.with_supervisor_overdue === 1 ? 'is' : 'are'} with a supervisor. The longest wait is ${plural(totals.worst_overdue_days, 'day')}.`,
    '',
    'Most overdue by detachment:',
    ...top.map((t) => `- ${t.name}: ${t.overdue} overdue (${t.with_supervisor_overdue} with a supervisor), longest ${plural(t.worst_overdue_days, 'day')}`),
  ]
  return {
    title: `${plural(totals.overdue, 'hard copy', 'hard copies')} overdue this week`,
    body: lines.join('\n'),
    payload: { week, count: totals.overdue, ...totals },
  }
}

export type OverdueDigestDeps = {
  today: string
  /** The registry kind is on (a disabled kind sends nothing and takes no claim). Pass the error-checked read: a THROW fails closed (reported failed, no claim). */
  isEnabled: () => Promise<boolean>
  notify: NotifyFn
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function runOverdueDigest(sb: any, deps: OverdueDigestDeps): Promise<OverdueDigestResult> {
  if (dayOfWeekPHT(deps.today) !== 1) return { digest: 'skipped_not_monday' }
  try {
    if (!(await deps.isEnabled())) return { digest: 'disabled' }
  } catch (e) {
    console.error('[doc201-overdue-digest] registry read failed; sending and claiming nothing', { error: e })
    return { digest: 'failed' }
  }

  const { data, error } = await sb.rpc('doc201_overdue_digest_figures', { p_today: deps.today })
  if (error) throw new Error('doc201_overdue_digest_figures failed')
  const j = (data ?? {}) as { status?: string; week?: string; totals?: OverdueDigestTotals; top?: OverdueDigestTop[] }
  if (j.status === 'nothing') return { digest: 'nothing', digestOverdue: 0 }
  if (j.status !== 'figures' || !j.totals || !j.week) return { digest: 'skipped_not_monday' }

  const week = j.week
  const claim = await takeDigestClaim(sb, OVERDUE_CLAIM_KIND, week)   // throws on an RPC error: the route fails the run
  if (claim.status === 'already_sent') return { digest: 'already_sent' }
  if (claim.status === 'in_progress') return { digest: 'in_progress' }

  const release = async (): Promise<boolean> => {
    try {
      await releaseDigestClaim(sb, OVERDUE_CLAIM_KIND, week, claim.token)
      return true
    } catch (e) {
      // The claim stays undelivered: the next run after the stale window reclaims it and sends.
      console.error('[doc201-overdue-digest] claim release failed; the week is reclaimable after the stale window', { error: e })
      return false
    }
  }

  const content = buildOverdueDigest(j.totals, j.top ?? [], week)
  try {
    // strictRegistry: a failed registry read after the claim throws (-> release, failed) instead of an in-app-only send that keeps the claim.
    const res = await deps.notify({ type: DOC201_OVERDUE_DIGEST_KIND, priority: 'medium', ...content, strictRegistry: true,
      // The week's claim is marked delivered once the in-app row is written, whatever happened to the email: nothing re-sends it, so the queue owns it.
      allFailed: 'queue',
      // Stable per ISO week: a stale-claim re-send of the same week is one provider email per recipient (#2293).
      idempotencyBase: `doc201.overdue_digest:${week}` })
    if (res.skipped === 'disabled') {
      // Switched off since the gate: nothing went out, so give the week back (a later run after re-enabling can still send it).
      if (!(await release())) return { digest: 'failed', digestOverdue: j.totals.overdue }
      return { digest: 'disabled' }
    }
    if (!adminNoticeDelivered(res)) throw new Error(res.inAppExpected ? 'digest in-app row was not written' : 'digest email was not delivered')
  } catch (e) {
    console.error('[doc201-overdue-digest] send failed; releasing the weekly claim', { error: e })
    await release()
    return { digest: 'failed', digestOverdue: j.totals.overdue }
  }

  // Delivered. Stamp the claim; a failure here must NOT turn into a failed send (it went out) and is surfaced as a flag instead.
  let marked = false
  try {
    marked = await markDigestDelivered(sb, OVERDUE_CLAIM_KIND, week, claim.token)
  } catch (e) {
    console.error('[doc201-overdue-digest] marking the claim delivered failed', { error: e })
  }
  if (!marked) {
    console.error('[doc201-overdue-digest] the notice went out but the claim is not marked delivered; a re-run after the stale window could send it again')
    return { digest: 'sent', digestOverdue: j.totals.overdue, deliveredMarkFailed: true }
  }
  return { digest: 'sent', digestOverdue: j.totals.overdue }
}
