// lib/augmentation/nudge.ts
//
// PR5c Task 5c-2: two daily automations layered on top of the augmentation
// admin queue, both fired from the existing augmentation-autocomplete cron
// (app/api/cron/augmentation-autocomplete/route.ts) so there's no new
// schedule to babysit:
//   1. Stale-pending nudge — a `pending` report that has sat un-reviewed for
//      STALE_PENDING_THRESHOLD_DAYS (2 days) gets ONE digest notification to
//      the Deployment audience (mirrors augmentation_filed's audience — this
//      is the same "needs review" concern, just escalated). Rate-limited per
//      report via `augmentation_reports.last_nudged_at` so the same report
//      doesn't re-fire every night (STALE_PENDING_RATE_LIMIT_HOURS = 48h,
//      i.e. re-nudge at most once every 2 days) — mirrors the discipline
//      stalled-case throttle concept
//      (app/dashboard/admin/discipline-cases/lib/nudge-throttle.ts:canNudge),
//      reimplemented locally here since that module lives under a
//      discipline-specific app/ path.
//   2. Closeout-due digest — reports that are `approved`, past their
//      `end_date`, and not yet `completed_at` (the same
//      isAwaitingCloseout predicate as lib/augmentation/derived.ts, expressed
//      as a SQL filter) get ONE digest notification to the accounting
//      audience (mirrors augmentation_closeout_summary / idof.accounting_notice
//      — this is a billing concern). No per-row cursor: the daily cron
//      cadence itself rate-limits this to at most once a day.
//
// Both digests list up to 5 site names + "+N more" (mirrors
// lib/idof/paper-trail-nudge.ts:buildPaperTrailNudgeMessage). Defensive by
// design: a notifyAdmins failure is caught/logged and never escapes
// runAugmentationNudges, so a notification outage can't fail (page) the
// nightly cron.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayPHT } from '@/lib/datetime/pht'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

/** A pending report is "stale" once it's been un-reviewed this long. */
export const STALE_PENDING_THRESHOLD_DAYS = 2
/** Minimum gap between two nudges for the same report (48h = 2 days). */
export const STALE_PENDING_RATE_LIMIT_HOURS = 48

/**
 * True when a fresh stale-pending nudge is allowed for a report: never
 * nudged before, or the last nudge is older than `rateLimitHours`.
 * tz-agnostic — compares absolute instants, same shape as the discipline
 * throttle (app/dashboard/admin/discipline-cases/lib/nudge-throttle.ts:canNudge).
 */
export function canNudge(
  lastNudgedAtISO: string | null,
  nowISO: string,
  rateLimitHours: number = STALE_PENDING_RATE_LIMIT_HOURS,
): boolean {
  if (!lastNudgedAtISO) return true
  const last = new Date(lastNudgedAtISO).getTime()
  const now = new Date(nowISO).getTime()
  if (Number.isNaN(last) || Number.isNaN(now)) return true
  return now - last >= rateLimitHours * 3_600_000
}

export type NudgeSiteRow = {
  id: string
  detachmentName: string
  /** Tenant (20260925100000) — optional, appended when present. Blank is
   *  NEVER flagged/warned/nagged (decision 1: not every detachment uses
   *  JRFs) — just omitted cleanly, matching lib/augmentation/notify.ts
   *  tenantJrfTail(). */
  tenantName?: string | null
}

/** Up to 5 site names, then "+N more" — mirrors buildPaperTrailNudgeMessage.
 *  A site with a tenant on file reads "Site A for BDO" — tenant appended,
 *  never flagged as missing when absent. */
function formatSiteList(rows: NudgeSiteRow[]): string {
  const shown = rows.slice(0, 5)
  const more = rows.length - shown.length
  const list = shown
    .map((r) => (r.tenantName ? `${r.detachmentName} for ${r.tenantName}` : r.detachmentName))
    .join(', ')
  return more > 0 ? `${list}, +${more} more` : list
}

export function buildStalePendingNudgeMessage(rows: NudgeSiteRow[]): { title: string; body: string } {
  const n = rows.length
  return {
    title: `${n} augmentation ${n === 1 ? 'report' : 'reports'} awaiting review`,
    body: `${n} pending augmentation ${n === 1 ? 'report has' : 'reports have'} sat un-reviewed for ${STALE_PENDING_THRESHOLD_DAYS}+ days: ${formatSiteList(rows)}. Open the Daily Reports queue to review.`,
  }
}

export function buildCloseoutDueDigestMessage(rows: NudgeSiteRow[]): { title: string; body: string } {
  const n = rows.length
  return {
    title: `${n} augmentation ${n === 1 ? 'report' : 'reports'} awaiting closeout`,
    body: `${n} approved augmentation ${n === 1 ? 'report is' : 'reports are'} past their end date and still need closeout verification: ${formatSiteList(rows)}. Open the Daily Reports queue to verify.`,
  }
}

export type AugmentationNudgeResult = {
  /** Reports that were actually nudged this run (notify succeeded + stamped). */
  stalePendingNudged: number
  /** Reports currently awaiting closeout (informational — counted whether or
   *  not the digest notify succeeded, since it's just a snapshot of the queue). */
  closeoutDueCount: number
}

/** Chunk size for the last_nudged_at stamp UPDATE ... IN (CLAUDE.md hard rule:
 *  never stuff 100+ ids into .in()). Stale-pending lists are normally tiny,
 *  but stay defensive. */
const STAMP_CHUNK_SIZE = 50

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stampNudged(sb: any, ids: string[], nowISO: string): Promise<void> {
  for (let i = 0; i < ids.length; i += STAMP_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + STAMP_CHUNK_SIZE)
    const { error } = await sb
      .from('augmentation_reports')
      .update({ last_nudged_at: nowISO })
      .in('id', chunk)
    if (error) console.error('[augmentation nudge] failed to stamp last_nudged_at', error)
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runStalePendingNudge(sb: any, nowISO: string): Promise<number> {
  const staleCutoffISO = new Date(
    new Date(nowISO).getTime() - STALE_PENDING_THRESHOLD_DAYS * 24 * 3_600_000,
  ).toISOString()

  const { data: rows, error } = await sb
    .from('augmentation_reports')
    .select('id, last_nudged_at, tenant_name, detachment:detachments!detachment_id(name)')
    .eq('review_status', 'pending')
    .lt('created_at', staleCutoffISO)
    .order('created_at', { ascending: true })

  if (error) throw new Error(`stale-pending read failed — ${error.message}`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const due = ((rows ?? []) as any[])
    .filter((r) => canNudge(r.last_nudged_at ?? null, nowISO))
    .map((r) => ({
      id: String(r.id),
      detachmentName: r.detachment?.name ?? 'Unknown site',
      tenantName: r.tenant_name ?? null,
    }) as NudgeSiteRow)

  if (due.length === 0) return 0

  const { title, body } = buildStalePendingNudgeMessage(due)
  try {
    await notifyAdmins({ allFailed: 'queue', type: 'augmentation_stale_pending', priority: 'medium', title, body })
  } catch (e) {
    // Notify failed — don't stamp (leave un-nudged reports eligible again
    // tomorrow) and don't count them as nudged.
    console.error('[augmentation nudge] stale-pending notifyAdmins failed', e)
    return 0
  }

  await stampNudged(sb, due.map((r) => r.id), nowISO)
  return due.length
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runCloseoutDueDigest(sb: any, today: string): Promise<number> {
  const { data: rows, error } = await sb
    .from('augmentation_reports')
    .select('id, tenant_name, detachment:detachments!detachment_id(name)')
    .eq('review_status', 'approved')
    .is('completed_at', null)
    .lt('end_date', today)
    .order('end_date', { ascending: true })

  if (error) throw new Error(`closeout-due read failed — ${error.message}`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const due = ((rows ?? []) as any[]).map(
    (r) => ({
      id: String(r.id),
      detachmentName: r.detachment?.name ?? 'Unknown site',
      tenantName: r.tenant_name ?? null,
    }) as NudgeSiteRow,
  )

  if (due.length === 0) return 0

  const { title, body } = buildCloseoutDueDigestMessage(due)
  try {
    await notifyAdmins({ allFailed: 'queue', type: 'augmentation_closeout_due', priority: 'medium', title, body })
  } catch (e) {
    console.error('[augmentation nudge] closeout-due notifyAdmins failed', e)
  }

  return due.length
}

/**
 * Run both automations. Each section is isolated in its own try/catch so a
 * failure in one (a bad read, a thrown notify) can't take down the other or
 * escape this function — the caller (the augmentation-autocomplete cron) must
 * be able to call this unconditionally without it ever failing the run.
 */
export async function runAugmentationNudges(
  supabase: SupabaseClient,
  opts: { nowISO?: string } = {},
): Promise<AugmentationNudgeResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const nowISO = opts.nowISO ?? new Date().toISOString()
  const today = todayPHT()

  let stalePendingNudged = 0
  let closeoutDueCount = 0

  try {
    stalePendingNudged = await runStalePendingNudge(sb, nowISO)
  } catch (e) {
    console.error('[augmentation nudge] stale-pending section failed', e)
  }

  try {
    closeoutDueCount = await runCloseoutDueDigest(sb, today)
  } catch (e) {
    console.error('[augmentation nudge] closeout-due section failed', e)
  }

  return { stalePendingNudged, closeoutDueCount }
}
