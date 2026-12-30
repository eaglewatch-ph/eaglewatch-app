// lib/post-inspections/automation.ts
// Server-only, service-role. PR6 automation orchestrator: missed-round sweep +
// end-of-shift digest, per enabled detachment. Composes the pure modules
// (missed-round, end-of-shift-digest, serious-alert already wired on submit).
// No-ops when the admin client isn't configured (dev), like process-findings.ts.
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { inspectionDateForShift, phtMinuteOfDay } from './rounds'
import { assignmentCoverage, shiftEndMinuteFor, normToShiftTimeline } from './coverage'
import { deriveMissedRounds, type MissedRound } from './missed-round'
import { SUBMITTED_DAR_STATES } from './dar-attribution'
import {
  computeBelowTargetAreas, decideShiftDigest, buildShiftDigestMessage,
  readDigestCursor,
} from './end-of-shift-digest'
import type { ComplianceCell } from './compliance'
import type { AssignmentCoverage } from './coverage'
import type {
  InspectionAssignment, InspectionQuadrantPost, InspectionRoundWindow, InspectionShift, PoolPost,
} from './types'
import { adminNoticeDelivered, supervisorNoticeDelivered } from '@/lib/notifications/notice-delivered'

/* eslint-disable @typescript-eslint/no-explicit-any */

const SHIFTS: InspectionShift[] = ['DS', 'NS']
const DIGEST_CURSOR_KEY = 'post_inspections.shift_digest_cursor'

// Shift digest bookkeeping lives in the ONE cursor JSON (#2246a), per (detachment, shift, leg):
//   `<det>:<shift>:<leg>`         = effDate  the leg is delivered for that occurrence
//   `<det>:<shift>:<leg>:emailed` = effDate  the provider accepted the leg's email (a retry then sends in-app only)
//   `<det>:<shift>:<leg>:tries`   = `<effDate>:<n>`  attempts so far (capped, so a leg that never lands cannot retry hourly forever)
//   `<det>:<shift>`               = effDate  legacy whole-shift key: written once BOTH legs are done (an older deploy then sees the
//                                            shift as digested) and honoured as "both done" when read. One leg done ⇒ the key is not
//                                            written, so during a mixed-version deploy window the old code may re-send both legs.
// The keys are values, so the next effDate overwrites them; settled legs also drop their emailed/tries entries.
const LEGS = ['admin', 'supervisor'] as const
type DigestLeg = typeof LEGS[number]
const MAX_LEG_ATTEMPTS = 3

export type EnabledDetachment = { id: string; name: string; target_pct: number }

export async function loadEnabledInspectionDetachments(sb: any): Promise<EnabledDetachment[]> {
  const { data, error } = await sb.from('inspection_configs')
    .select('target_pct, detachments!detachment_id(id, name)')
    .eq('enabled', true)
  // supabase-js returns errors: a failed read must not look like "no detachment is enabled" (an ok run with detachments: 0).
  // Throwing makes withCronHealth record a failed run; the constant message is what lands on the Cron Health page.
  if (error) {
    console.error('[automation] enabled detachments read failed', { code: error.code ?? 'unknown' })
    throw new Error('post-inspections automation: enabled detachments read failed')
  }
  return ((data ?? []) as any[])
    .map((r) => ({ id: r.detachments?.id, name: r.detachments?.name ?? 'Detachment', target_pct: r.target_pct ?? 90 }))
    .filter((d) => d.id)
}

type RefData = {
  /** Every reference query succeeded. loadRefData turns a query error into an empty list (the new-finding path has always tolerated that), so
   *  anything that must NOT act on a short read (superseding a pending nudge as "caught up") checks this first. */
  readOk: boolean
  windows: InspectionRoundWindow[]
  assignments: InspectionAssignment[]
  posts: PoolPost[]
  membership: InspectionQuadrantPost[]
}

async function loadRefData(sb: any, detId: string): Promise<RefData> {
  const [winRes, asgRes, postRes, memRes] = await Promise.all([
    sb.from('inspection_round_windows').select('*').eq('detachment_id', detId),
    sb.from('inspection_assignments').select('*').eq('detachment_id', detId).eq('is_active', true),
    sb.from('detachment_posts').select('id, post_code, post_name, shift_filter, command_role, post_type, is_active, display_order').eq('detachment_id', detId),
    sb.from('inspection_quadrant_posts').select('quadrant_id, post_id, inspection_quadrants!inner(detachment_id)').eq('inspection_quadrants.detachment_id', detId),
  ])
  return {
    readOk: !winRes.error && !asgRes.error && !postRes.error && !memRes.error,
    windows: (winRes.data ?? []) as InspectionRoundWindow[],
    assignments: (asgRes.data ?? []) as InspectionAssignment[],
    posts: (postRes.data ?? []) as PoolPost[],
    membership: (memRes.data ?? []) as InspectionQuadrantPost[],
  }
}

/** post_id -> post_name, for area labels. */
function areaLabelForAssignment(a: InspectionAssignment, posts: PoolPost[]): string {
  const p = posts.find((x) => x.id === a.supervisory_post_id)
  return p?.post_name || p?.post_code || 'Area'
}

/** Non-voided submissions for one detachment/shift/effDate. round_no + post_id only. */
async function loadShiftSubmissions(sb: any, detId: string, shift: InspectionShift, effDate: string) {
  const { data, error } = await sb.from('inspection_submissions')
    .select('post_id, round_no')
    .eq('detachment_id', detId).eq('shift', shift).eq('inspection_date', effDate)
    .is('voided_at', null)
  return { rows: (data ?? []) as { post_id: string; round_no: number | null }[], ok: !error }
}

/**
 * Assignments whose supervisory post has a SUBMITTED DAR for this shift/effDate.
 *
 * Deliberately NOT in loadRefData: that runs once per detachment, before any
 * shift is known, and effDate is derived per shift (NS pivots at noon). This
 * mirrors loadShiftSubmissions, which has the same per-shift scope.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadShiftDarFiled(
  sb: any, cov: AssignmentCoverage[], shift: InspectionShift, effDate: string,
): Promise<Set<string>> {
  const postIds = [...new Set(cov.map((a) => a.supervisoryPostId))]
  if (postIds.length === 0) return new Set()
  const { data, error } = await sb.from('dar_entries')
    .select('post_id')
    .in('post_id', postIds)
    .eq('work_date', effDate)
    .eq('shift', shift)
    .in('draft_or_submitted', SUBMITTED_DAR_STATES as unknown as string[])
  // supabase-js returns errors, it does not throw. A read failure must NOT be
  // read as "no DAR anywhere" — that would silently re-enable the false-finding
  // behaviour this gate exists to stop, so we fail closed and throw.
  //
  // Blast radius, precisely: this abandons the REST of that detachment's pass —
  // its remaining shift's sweep and its end-of-shift digest — because neither
  // the shift loop nor sweepMissedRoundsForDetachment catches. The outer
  // per-detachment try/catch in runPostInspectionsAutomation contains it there,
  // so other detachments still run, and the next hourly tick self-heals. Same
  // blast radius as loadRefData throwing, which is the existing precedent.
  // Constant message + code only (h14): a raw PostgREST message is free text.
  if (error) throw new Error(`post-inspections automation: DAR lookup failed (${error.code ?? 'unknown'})`)
  const filedPosts = new Set(((data ?? []) as { post_id: string }[]).map((r) => r.post_id))
  return new Set(cov.filter((a) => filedPosts.has(a.supervisoryPostId)).map((a) => a.assignmentId))
}

/** A missed-round nudge is retried at most this many times per finding, then the row is marked 'gave_up' (hourly cron, both notifiers insert
 *  the in-app row BEFORE emailing, so an endless retry could repeat rows). */
const MAX_NUDGE_ATTEMPTS = 3

type NudgeState = 'pending' | 'pending_emailed' | 'sent' | 'superseded' | 'gave_up'

/** Write the nudge state onto the finding's own `details` (read-modify-write on the details we already hold). The new keys are ignored by every
 *  reader of inspection_findings.details (they pick named keys: eff_date, shift, assignment_id, the DAR attribution keys). A failed update is
 *  logged, never thrown: the notice itself already happened. */
async function setNudgeState(sb: any, dedupeKey: string, details: Record<string, unknown>, detId: string, shift: InspectionShift, nudge: NudgeState, attempts: number) {
  const { error } = await sb.from('inspection_findings')
    .update({ details: { ...details, nudge, nudge_attempts: attempts } }).eq('dedupe_key', dedupeKey)
  if (error) console.error('[automation] missed_round nudge state update failed', { detachmentId: detId, shift, code: error.code ?? 'unknown' })
}

/** A claimed nudge is left alone by other runs for this long (a send takes seconds; the cron is hourly). A run that died mid-send is retried after. */
const NUDGE_CLAIM_LEASE_MS = 15 * 60_000

const claimIsLive = (details: Record<string, unknown>, nowMs: number): boolean => {
  const at = typeof details.nudge_claimed_at === 'string' ? Date.parse(details.nudge_claimed_at) : NaN
  return Number.isFinite(at) && nowMs - at < NUDGE_CLAIM_LEASE_MS
}

/** Claim the right to send this finding's nudge BEFORE sending: ONE conditional update that bumps `nudge_attempts` from the value this run read
 *  (and stamps the lease). An overlapping run that read the same row updates zero rows and skips; a failed write skips too. Because the attempt
 *  is persisted before the send, a lost state write afterwards cannot make the cap (MAX_NUDGE_ATTEMPTS) reset. Shared by the first send and
 *  the retries. Returns the claimed details, or null when this run must not send. */
async function claimNudge(
  sb: any, det: EnabledDetachment, shift: InspectionShift, dedupeKey: string, details: Record<string, unknown>, attemptsBefore: number, nowMs: number,
): Promise<Record<string, unknown> | null> {
  const claimed = { ...details, nudge_attempts: attemptsBefore + 1, nudge_claimed_at: new Date(nowMs).toISOString() }
  const { data, error } = await sb.from('inspection_findings').update({ details: claimed })
    .eq('dedupe_key', dedupeKey).eq('details->>nudge_attempts', String(attemptsBefore)).select('id')
  if (error) { console.error('[automation] missed_round nudge claim failed', { detachmentId: det.id, shift, code: error.code ?? 'unknown' }); return null }
  return Array.isArray(data) && data.length > 0 ? claimed : null
}

/** Nudge the detachment supervisors for one missed-round finding and record where it landed. The send happens only after a successful claim.
 *  An accepted email is remembered ('pending_emailed') so the retry delivers the in-app copy only; a throw keeps the row pending;
 *  delivered ⇒ 'sent'. `attemptsBefore` is the attempt count this run read from the row (0 for a row it just inserted). */
async function nudgeMissedRound(
  sb: any, det: EnabledDetachment, m: MissedRound, details: Record<string, unknown>, prior: 'pending' | 'pending_emailed', attemptsBefore: number, nowMs: number,
): Promise<void> {
  const claimed = await claimNudge(sb, det, m.shift, m.dedupeKey, details, attemptsBefore, nowMs)
  if (!claimed) return
  const { nudge_claimed_at: _lease, ...settled } = claimed
  let nudge: NudgeState = prior
  try {
    const res = await notifySupervisors({
      allFailed: 'queue',
      type: 'post_inspections.missed_round', priority: 'high', detachmentId: det.id,
      title: `Missed inspection round — ${m.areaLabel}`,
      body: `${m.areaLabel} is behind on ${m.shift} rounds (${m.filedRounds} of ${m.expectedByNow} expected). Please file your pending inspections.`,
      payload: { assignment_id: m.assignmentId, shift: m.shift, eff_date: m.effDate },
      restrictChannels: prior === 'pending_emailed' ? ['in_app'] : undefined,
    })
    nudge = supervisorNoticeDelivered(res) ? 'sent' : res.emailSent || prior === 'pending_emailed' ? 'pending_emailed' : 'pending'
  } catch (err) { console.error('[automation] missed_round nudge failed', err) }
  await setNudgeState(sb, m.dedupeKey, settled, det.id, m.shift, nudge, attemptsBefore + 1)
}

/** Retry the nudges of this shift's still-open findings left 'pending' / 'pending_emailed' (current effDate only; legacy rows without a
 *  nudge key are never selected). Selected independently of this pass's derived keys. Runs ONLY on trusted reads (the caller checks), so a
 *  failed read can never look like "caught up". Returns false when its own pending-findings read failed (the caller counts it). */
async function retryPendingNudges(sb: any, det: EnabledDetachment, shift: InspectionShift, effDate: string, missed: MissedRound[], nowMs: number): Promise<boolean> {
  const { data, error } = await sb.from('inspection_findings').select('id, dedupe_key, details')
    .eq('detachment_id', det.id).eq('kind', 'missed_round').eq('status', 'open')
    .eq('details->>shift', shift).eq('details->>eff_date', effDate)
    .in('details->>nudge', ['pending', 'pending_emailed'])
  if (error) { console.error('[automation] missed_round pending read failed', { detachmentId: det.id, shift, code: error.code ?? 'unknown' }); return false }
  for (const f of (data ?? []) as { id: string; dedupe_key: string; details: Record<string, unknown> | null }[]) {
    const details = f.details ?? {}
    const attempts = Number(details.nudge_attempts) || 0
    const prior = details.nudge as 'pending' | 'pending_emailed'
    const current = missed.find((x) => x.assignmentId === details.assignment_id)
    if (!current) {
      // No longer behind (caught up), or the assignment ended: a "you are behind" nudge would now be wrong.
      await setNudgeState(sb, f.dedupe_key, details, det.id, shift, 'superseded', attempts)
      continue
    }
    if (current.dedupeKey !== f.dedupe_key) {
      // A newer milestone: supersede only once its finding durably EXISTS (it nudges on its own); otherwise keep this one pending.
      const { data: successor, error: succErr } = await sb.from('inspection_findings').select('id').eq('dedupe_key', current.dedupeKey).maybeSingle()
      if (!succErr && successor) await setNudgeState(sb, f.dedupe_key, details, det.id, shift, 'superseded', attempts)
      continue
    }
    if (attempts >= MAX_NUDGE_ATTEMPTS) {
      console.error('[automation] missed_round nudge gave up', { detachmentId: det.id, shift, attempt: attempts })
      await setNudgeState(sb, f.dedupe_key, details, det.id, shift, 'gave_up', attempts)
      continue
    }
    if (claimIsLive(details, nowMs)) continue // another run is sending this nudge right now
    await nudgeMissedRound(sb, det, current, details, prior, attempts, nowMs)
  }
  return true
}

/**
 * Missed-round sweep for one detachment: for each shift, derive assignments that
 * are behind on rounds, retry the pending nudges of earlier passes (before any
 * insert, so a row created this pass is never retried in the same run), then
 * (per newly-created finding) insert a missed_round finding + nudge the
 * detachment supervisors once. The finding's `details.nudge` records the
 * outcome (#2246b) so a nudge whose in-app copy did not land is retried.
 *
 * Every read behind "who is behind" must be trusted (#2289): a short read would create findings and nudge supervisors about rounds that were
 * filed. On an untrusted read that shift's whole step (retry AND create) is skipped, logged and counted in `readFailures`, never thrown.
 */
export async function sweepMissedRoundsForDetachment(
  sb: any, det: EnabledDetachment, nowMs: number, ref: RefData,
): Promise<{ created: number; readFailures: number }> {
  let created = 0
  let readFailures = 0
  for (const shift of SHIFTS) {
    const effDate = inspectionDateForShift(shift, nowMs)
    const cov = assignmentCoverage(
      ref.assignments.filter((a) => a.shift === shift), ref.posts, ref.membership,
      (a) => areaLabelForAssignment(a, ref.posts),
    )
    if (cov.length === 0) continue
    const submissions = await loadShiftSubmissions(sb, det.id, shift, effDate)
    if (!ref.readOk || !submissions.ok) {
      console.error('[automation] missed_round sweep skipped: reads untrusted', { detachmentId: det.id, shift })
      readFailures++
      continue
    }
    const darFiledAssignmentIds = await loadShiftDarFiled(sb, cov, shift, effDate)
    const missed = deriveMissedRounds({
      detId: det.id, shift, windows: ref.windows, assignments: cov, submissions: submissions.rows, effDate, nowMs,
      darFiledAssignmentIds,
    })
    // Trust gate (above): every read behind "still behind / caught up" succeeded (loadShiftDarFiled throws, so reaching here covers it).
    if (!(await retryPendingNudges(sb, det, shift, effDate, missed, nowMs))) readFailures++
    for (const m of missed) {
      // Idempotency: only insert + nudge when this dedupe_key is new. A failed lookup must not read as "new" (a duplicate nudge).
      const { data: existing, error: existingErr } = await sb.from('inspection_findings')
        .select('id').eq('dedupe_key', m.dedupeKey).maybeSingle()
      if (existingErr) {
        console.error('[automation] missed_round existing-finding read failed', { detachmentId: det.id, shift, code: existingErr.code ?? 'unknown' })
        readFailures++
        continue
      }
      if (existing) continue
      const details = { assignment_id: m.assignmentId, supervisory_post_id: m.supervisoryPostId,
        shift: m.shift, eff_date: m.effDate, expected: m.expectedByNow, filed: m.filedRounds, behind_by: m.behindBy,
        nudge: 'pending', nudge_attempts: 0 }
      const { error: insErr } = await sb.from('inspection_findings').insert({
        detachment_id: det.id, submission_id: null, kind: 'missed_round', severity: 'warning',
        title: m.title, details, dedupe_key: m.dedupeKey,
      })
      if (insErr) {
        // dedupe_key is UNIQUE: 23505 means an overlapping run created it first, which owns the nudge.
        if (insErr.code === '23505') continue
        console.error('[automation] missed_round insert failed', { detachmentId: det.id, shift, code: insErr.code ?? 'unknown' })
        readFailures++
        continue
      }
      created++
      await nudgeMissedRound(sb, det, m, details, 'pending', 0, nowMs)
    }
  }
  return { created, readFailures }
}

/**
 * End-of-shift digest for one detachment: for each shift whose window has just
 * closed (and not already digested for this effDate), summarize below-target
 * areas + new findings and fire admin + supervisor notifications. Each leg
 * (admin / supervisor) has its own cursor entry, so a retry delivers only the
 * leg that did not land, and only its in-app copy once its email was accepted
 * (see the key list above). Advances the cursor on every completed-shift check
 * (fired or not) so steady state is quiet.
 */
export async function runShiftDigestForDetachment(
  sb: any, det: EnabledDetachment, nowMs: number, ref: RefData, cursor: Record<string, string>,
): Promise<{ cursor: Record<string, string>; fired: number; readFailures: number }> {
  const next: Record<string, string> = { ...cursor }
  let fired = 0
  let readFailures = 0
  // A failed windows/assignments read makes shiftEndMinuteFor fall back to 18:00/06:00: the digest could fire early and consume the occurrence.
  if (!ref.readOk) {
    console.error('[automation] shift digest skipped: reference read failed', { detachmentId: det.id })
    return { cursor: next, fired, readFailures: 1 }
  }
  for (const shift of SHIFTS) {
    // Each shift is isolated: a network-level throw in one shift's reads must
    // not reject the whole function and discard a sibling shift's already-fired
    // cursor advance (which would re-send that digest next hour).
    try {
      const hasAssignments = ref.assignments.some((a) => a.shift === shift)
      if (!hasAssignments) continue   // detachment doesn't run this shift — no digest
      const shiftEnd = shiftEndMinuteFor(ref.windows, shift)
      const nowNorm = normToShiftTimeline(phtMinuteOfDay(nowMs), shift)
      if (nowNorm < shiftEnd) continue                       // shift not over yet
      const effDate = inspectionDateForShift(shift, nowMs)
      const base = `${det.id}:${shift}`
      const legDone = (leg: DigestLeg) => next[`${base}:${leg}`] === effDate || next[base] === effDate
      if (LEGS.every(legDone)) continue                      // already digested

      // Compliance for this det/effDate (single day), filtered to this shift.
      // Every read below must succeed: a failed one is NOT "zero findings" (that settles both legs and drops a pending leg's keys, losing the
      // digest). Skip this shift untouched (no `next` write yet) and let the next hourly pass retry.
      const readFailed = (read: 'compliance' | 'sub_findings' | 'missed_findings', error: { code?: string } | null | undefined): boolean => {
        if (!error) return false
        console.error('[automation] shift digest read failed; retrying next run', { detachmentId: det.id, shift, read, code: error.code ?? 'unknown' })
        readFailures++
        return true
      }
      const { data: rpcRows, error: rpcErr } = await sb.rpc('get_inspection_compliance', {
        p_detachment_id: det.id, p_from: effDate, p_to: effDate,
      })
      if (readFailed('compliance', rpcErr)) continue
      const cells = ((rpcRows ?? []) as ComplianceCell[]).filter((c) => c.shift === shift)
      const below = computeBelowTargetAreas(cells, det.target_pct)

      // New findings for this shift = submission-linked findings whose submission is
      // in this shift/effDate + missed_round findings tagged for this shift/effDate.
      const { count: subFindings, error: subErr } = await sb.from('inspection_findings')
        .select('id, inspection_submissions!inner(shift, inspection_date)', { count: 'exact', head: true })
        .eq('detachment_id', det.id)
        .eq('inspection_submissions.shift', shift)
        .eq('inspection_submissions.inspection_date', effDate)
      if (readFailed('sub_findings', subErr)) continue
      const { count: missedFindings, error: missedErr } = await sb.from('inspection_findings')
        .select('id', { count: 'exact', head: true })
        .eq('detachment_id', det.id).eq('kind', 'missed_round')
        .eq('details->>eff_date', effDate).eq('details->>shift', shift)
      if (readFailed('missed_findings', missedErr)) continue
      const newFindings = (subFindings ?? 0) + (missedFindings ?? 0)
      const decision = decideShiftDigest(below.length, newFindings)
      if (decision.fire) {
        const { title, body } = buildShiftDigestMessage(det.name, shift, effDate, below, newFindings)
        const payload = { shift, eff_date: effDate, below_target: below.length, new_findings: newFindings }
        for (const leg of LEGS) {
          if (legDone(leg)) continue
          const legKey = `${base}:${leg}`
          const triesKey = `${legKey}:tries`
          const emailedKey = `${legKey}:emailed`
          const prior = next[triesKey]?.startsWith(`${effDate}:`) ? Number(next[triesKey].slice(effDate.length + 1)) || 0 : 0
          if (prior >= MAX_LEG_ATTEMPTS) {
            // Both notifiers insert the in-app row BEFORE emailing, so an hourly retry that never lands could repeat forever: stop and say so.
            console.error('[automation] shift digest leg gave up', { detachmentId: det.id, shift, kind: leg, attempt: prior })
            next[legKey] = effDate
            continue
          }
          next[triesKey] = `${effDate}:${prior + 1}`
          // An accepted email for THIS occurrence is on record: deliver the inbox copy only.
          const restrictChannels = next[emailedKey] === effDate ? (['in_app'] as ('in_app' | 'email')[]) : undefined
          const idempotencyBase = `post_inspections.shift_digest:${det.id}:${shift}:${effDate}:${leg}`
          try {
            let emailSent: boolean
            let delivered: boolean
            if (leg === 'admin') {
              const res = await notifyAdmins({ allFailed: 'queue', type: 'post_inspections.shift_digest', priority: 'medium',
                detachmentId: det.id, resourceType: 'detachments', resourceId: det.id, title, body, payload, restrictChannels, idempotencyBase })
              emailSent = res.emailSent
              delivered = adminNoticeDelivered(res)
            } else {
              // The morning summary lists missed rounds only: a digest holding anything else stays in the inbox.
              const inboxVia = below.length === 0 && (subFindings ?? 0) === 0 ? ('daily-summary' as const) : undefined
              const res = await notifySupervisors({ allFailed: 'queue', inboxVia, type: 'post_inspections.shift_digest', priority: 'medium',
                detachmentId: det.id, title, body, payload, restrictChannels, idempotencyBase })
              emailSent = res.emailSent
              delivered = supervisorNoticeDelivered(res)
            }
            if (emailSent) next[emailedKey] = effDate
            if (delivered) next[legKey] = effDate
          } catch (err) {
            console.error('[automation] shift digest leg failed', { detachmentId: det.id, shift, kind: leg, error: err })
          }
        }
        fired++
      } else {
        // Nothing to report: the occurrence is complete for both legs.
        for (const leg of LEGS) next[`${base}:${leg}`] = effDate
      }
      // Settled legs drop their bookkeeping; the legacy key follows only when BOTH legs are done.
      for (const leg of LEGS) {
        if (legDone(leg)) { delete next[`${base}:${leg}:emailed`]; delete next[`${base}:${leg}:tries`] }
      }
      if (LEGS.every(legDone)) next[base] = effDate
    } catch (err) {
      console.error('[automation] shift digest failed', { detachmentId: det.id, shift, error: err })
    }
  }
  return { cursor: next, fired, readFailures }
}

/** Full automation pass over all enabled detachments. Returns a summary payload. */
export async function runPostInspectionsAutomation(sb: any, nowMs: number): Promise<Record<string, unknown>> {
  if (!hasAdminClient()) return { skipped: true, reason: 'no_admin_client' }
  const dets = await loadEnabledInspectionDetachments(sb)
  let missedCreated = 0
  let digestsFired = 0
  let readFailures = 0
  let detachmentFailures = 0

  // Read the digest cursor once, then persist it INCREMENTALLY after each
  // detachment — so if a later detachment or the final write throws, digests
  // already fired earlier in the pass are never re-sent on the next hourly tick.
  // A failed read must NOT look like "no cursor": that re-digests every shift (a second email each). Skip the digest pass this run.
  const { data: cursorRow, error: cursorReadErr } = await sb.from('app_settings').select('value').eq('key', DIGEST_CURSOR_KEY).maybeSingle()
  const digestReadable = !cursorReadErr
  if (cursorReadErr) console.error('[automation] shift digest cursor read failed; skipping the digest pass', { code: cursorReadErr.code ?? 'unknown' })
  let cursor = readDigestCursor((cursorRow?.value as string | undefined) ?? '{}')
  let cursorWriteFailures = 0

  for (const det of dets) {
    try {
      const ref = await loadRefData(sb, det.id)
      const swept = await sweepMissedRoundsForDetachment(sb, det, nowMs, ref)
      missedCreated += swept.created
      readFailures += swept.readFailures
      if (!digestReadable) continue
      const res = await runShiftDigestForDetachment(sb, det, nowMs, ref, cursor)
      cursor = res.cursor
      digestsFired += res.fired
      readFailures += res.readFailures
      // Persist after each detachment (best-effort) so committed digests are durable. supabase-js RETURNS errors: check it, log it, count it.
      try {
        const { error: persistErr } = await sb.from('app_settings').upsert({ key: DIGEST_CURSOR_KEY, value: JSON.stringify(cursor) }, { onConflict: 'key' })
        if (persistErr) throw persistErr
      } catch (err) {
        cursorWriteFailures++
        console.error('[automation] cursor persist failed', { detachmentId: det.id, error: err })
      }
    } catch (err) {
      // A throw (e.g. the DAR lookup) abandons this detachment's sweep and digest: count it so the run is not reported ok.
      detachmentFailures++
      console.error('[automation] detachment pass failed', { detachmentId: det.id, error: err })
    }
  }

  // Anything that left work undone this pass marks the run degraded (amber, non-paging): the next hourly pass retries it.
  const causes = [
    ...(readFailures > 0 ? [`read failures: ${readFailures}`] : []),
    ...(detachmentFailures > 0 ? [`detachment passes failed: ${detachmentFailures}`] : []),
    ...(digestReadable ? [] : ['digest cursor read failed']),
    ...(cursorWriteFailures > 0 ? [`cursor writes failed: ${cursorWriteFailures}`] : []),
  ]
  return {
    detachments: dets.length, missed_rounds_created: missedCreated, digests_fired: digestsFired,
    ...(readFailures > 0 ? { read_failures: readFailures } : {}),
    ...(detachmentFailures > 0 ? { detachment_failures: detachmentFailures } : {}),
    ...(digestReadable ? {} : { digest_skipped: 'cursor_read_failed' }),
    ...(cursorWriteFailures > 0 ? { cursor_write_failures: cursorWriteFailures } : {}),
    ...(causes.length > 0 ? { degraded: true, degraded_detail: causes.join('; ') } : {}),
  }
}
