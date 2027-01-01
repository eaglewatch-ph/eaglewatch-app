// lib/deployment-stats/weekly-digest-send.ts
//
// Delivery of the Monday "Deployment statistics" email (PR 5b, Task 8; plan docs/brainstorms/2026-11-11-stats-weekly-digest-monthly-pdf-pr5-plan.md).
//
//   ensureDigestWeek   the ONLY path that freezes a week: the first builder freezes ALL SIX scope rows (owner + the five departments) from one
//                      loaded dataset in one multi-row insert, behind the Sunday gate. What was emailed is the stored row, forever.
//   claimDigestSend    the week x scope x recipient claim + frozen to/from envelope (`deployment_stat_digest_sends`).
//   runWeeklyDigest    the cron body: per-kind gates, snapshot, optional in-app row (its own once-per-week step), then per scope (owner, then each
//                      department): recipients, claims, sends. The owner kind and the department kind have their own enabled / channel / cadence
//                      gates, audiences and opt-outs.
//
// Every read of the new tables tolerates their absence (the code deploys before the migration): `schema_missing`. Logs carry constant
// messages only (h14); every Supabase `.error` is checked (h19). The service-role client `sb` comes from withCronHealth.
import 'server-only'
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { sendEmail, type SendEmailResult } from '@/lib/notifications/email'
import { planAudience } from '@/lib/notifications/audience'
import { resolveAudience } from '@/lib/notifications/resolve-audience'
import type { AudienceTarget } from '@/lib/notifications/registry-types'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { ensureAttachmentDecision, readAttachmentDecision } from './digest-attachment'
import { buildStatHeadlines } from './headlines'
import { loadKpiAppFill } from './kpi-fill-load'
import { buildKpiTable } from './kpi-table'
import { KPI_SHEET_ROWS } from './kpi-sheet-data'
import { loadImportState, loadStats } from './load'
import { MISSING_COLUMN_CODES, MISSING_TABLE_CODES, hasCode } from './schema-errors'
import {
  DEPARTMENT_SCOPE_KEYS, buildWeeklyDigest, digestSendMonday, digestWeek, type DigestFigure, type DigestScope, type DigestWeek,
} from './weekly-digest'

// The Supabase boundary is untyped while the generated DB types lag the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = SupabaseClient<any, any, any>

export const DIGEST_KIND = 'deployment_stats.weekly_digest'
export const DEPARTMENT_DIGEST_KIND = 'deployment_stats.weekly_digest_department'
export const STALE_CLAIM_MINUTES = 15

const WEEKS = 'deployment_stat_digest_weeks'
const SENDS = 'deployment_stat_digest_sends'
const NOON_RUN_UTC_HOUR = 4 // the 12:00 PHT run (cron `0 0,4 * * 1`)

const ALL_SCOPES: DigestScope[] = ['owner', ...DEPARTMENT_SCOPE_KEYS]

type KindGateReason = 'disabled' | 'email_channel_off' | 'cadence_off'

export type DigestScopeResult = { built: boolean; sent: number; alreadySent: number; failed: number; paused: number }

export type DigestRunResult = {
  skipped?: true
  reason?: 'not_monday' | KindGateReason | 'schema_missing' | 'sunday_not_computed' | 'attachment_unreadable'
  /** Set when ONE kind is gated off while the other runs (both off => `skipped` with the owner kind's reason). */
  kindSkipped?: { owner?: KindGateReason; department?: KindGateReason }
  week?: string
  /** True when THIS run froze the week (all six scope rows are frozen together). */
  built?: boolean
  /** One entry per scope the run sent for (owner only when the owner kind ran). The counters below are the sums. */
  byScope?: Partial<Record<DigestScope, DigestScopeResult>>
  sent: number
  alreadySent: number
  inFlight: number
  failed: number
  paused: number
  /** Held by the daily email reserve (a deliberate drop, like `paused`: not a failure, never degrades the run). */
  held: number
  inactive: number
  optedOut: number
  noAddress: number
  degraded?: true
  degraded_detail?: string
}

/** One stored (frozen) scope row of a week. */
export type DigestWeekRow = {
  week_start: string
  scope: DigestScope
  built_at: string
  sunday_computed_at: string
  covered_through: string | null
  provisional: boolean
  figures: { this: DigestFigure[]; prev: DigestFigure[] }
  subject: string
  html: string
  text_body: string
  attachment: 'attached' | 'failed' | null
}

export type EnsureDigestWeekResult =
  | { row: DigestWeekRow; built: boolean; partial?: true }
  | { skipped: 'schema_missing' | 'sunday_not_computed' }
  | { error: 'read' }
  /** First-Monday week whose PDF decision could not be read: nothing was frozen; the caller retries (the 12:00 run). */
  | { error: 'attachment_read' }

const emptyCounts = (): Pick<DigestRunResult, 'sent' | 'alreadySent' | 'inFlight' | 'failed' | 'paused' | 'held' | 'inactive' | 'optedOut' | 'noAddress'> =>
  ({ sent: 0, alreadySent: 0, inFlight: 0, failed: 0, paused: 0, held: 0, inactive: 0, optedOut: 0, noAddress: 0 })

export const digestIdempotencyKey = (weekStart: string, scope: DigestScope, recipientId: string): string =>
  `deployment-stats-digest/${weekStart}/${scope}/${recipientId}`

// ── Snapshot ─────────────────────────────────────────────────────────────────

/**
 * The stored row for (week, scope); when the week is absent, the Sunday gate and then the build that freezes every scope.
 * Shared by the Monday cron (scope 'owner', later each department) and "email me last week's digest now": both go through
 * the same gate and the same freeze, so a manual send can never freeze a different copy.
 */
export async function ensureDigestWeek(sb: Sb, week: DigestWeek, scope: DigestScope, now: Date): Promise<EnsureDigestWeekResult> {
  const existing = await readWeekRow(sb, week.weekStart, scope)
  if ('skipped' in existing || 'error' in existing) return existing
  if (existing.row) return { row: existing.row, built: false }

  // ── Sunday gate (only for an absent week) ──
  // The week's Sunday must have been recomputed since Monday 00:00 PHT after the week. The rollup computes days ascending and throws on
  // the first error, so a fresh Sunday computed_at means the whole week was recomputed. Bound from the week, NOT from `now`.
  const boundMs = new Date(phtDayBoundsUtc(digestSendMonday(week.weekStart)).gteUtc).getTime()
  const gate = (await sb.from('deployment_stat_import_state').select('computed_at').eq('day', week.weekEnd).maybeSingle()) as
    { data: { computed_at: string | null } | null; error: { code?: string } | null }
  if (gate.error) {
    if (hasCode(gate.error, MISSING_TABLE_CODES) || hasCode(gate.error, MISSING_COLUMN_CODES)) return { skipped: 'schema_missing' }
    console.error('[stats-digest] sunday gate read failed')
    return { error: 'read' }
  }
  const computedAt = gate.data?.computed_at ?? null
  if (!computedAt || new Date(computedAt).getTime() < boundMs) return { skipped: 'sunday_not_computed' }

  // ── Pre-step: the first-Monday PDF attachment decision (P17) is resolved here, before anything is frozen. It is stored (failure
  // included) so every scope row copies ONE outcome; a read error freezes nothing. Only the Sunday-gated path renders (no wasted render). ──
  const decision = await ensureAttachmentDecision(sb, week.weekStart, now.toISOString())
  if (decision && 'skipped' in decision) return decision
  if (decision && 'error' in decision) return { error: 'attachment_read' }
  const attachment: 'attached' | 'failed' | null = decision?.status ?? null

  // ── Build all six scopes from one dataset ──
  const today = phtDateOf(now.toISOString())
  const [rows, importState, fill, prevSnapshots] = await Promise.all([
    loadStats({ from: week.prev2Start, to: week.weekEnd }, sb),
    loadImportState(week.prev2Start, week.weekEnd, sb),
    loadKpiAppFill(sb, today, week.weekEnd),
    sb.from(WEEKS).select('scope, figures').eq('week_start', week.prevStart),
  ])
  if (prevSnapshots.error) {
    console.error('[stats-digest] previous week snapshot read failed')
    return { error: 'read' }
  }
  const emailedByScope = new Map<string, DigestFigure[]>()
  for (const r of (prevSnapshots.data ?? []) as { scope: string; figures: { this?: DigestFigure[] } | null }[]) {
    if (Array.isArray(r.figures?.this)) emailedByScope.set(r.scope, r.figures.this)
  }

  const thisWeek = buildStatHeadlines(rows, { from: week.weekStart, to: week.weekEnd, prevFrom: week.prevStart, prevTo: week.prevEnd }, importState)
  const prevWeek = buildStatHeadlines(
    rows, { from: week.prevStart, to: week.prevEnd, prevFrom: week.prev2Start, prevTo: addDaysPHT(week.prevStart, -1) }, importState,
  )
  const kpiTable = buildKpiTable(KPI_SHEET_ROWS, fill, { throughYear: Number(week.weekEnd.slice(0, 4)) })
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

  const frozen = ALL_SCOPES.map((s) => {
    const d = buildWeeklyDigest({
      week, scope: s, thisWeek, prevWeek, importState, kpiTable, emailedPrev: emailedByScope.get(s) ?? null, appUrl,
      ...(attachment ? { attachmentNote: attachment } : {}),
    })
    return {
      week_start: week.weekStart,
      scope: s,
      sunday_computed_at: computedAt,
      covered_through: d.coveredThrough,
      provisional: d.provisional,
      figures: d.figures,
      subject: d.subject,
      html: d.html,
      text_body: d.text,
      attachment,
    }
  })

  const ins = await sb.from(WEEKS).upsert(frozen, { onConflict: 'week_start,scope', ignoreDuplicates: true }).select('scope')
  if (ins.error) {
    if (hasCode(ins.error, MISSING_TABLE_CODES)) return { skipped: 'schema_missing' }
    console.error('[stats-digest] snapshot insert failed')
    return { error: 'read' }
  }
  // `built` only when THIS run's insert won the requested scope; either way the stored row is what is sent.
  const won = ((ins.data ?? []) as { scope: string }[]).some((r) => r.scope === scope)
  const stored = await readWeekRow(sb, week.weekStart, scope)
  if ('skipped' in stored || 'error' in stored) return stored
  if (!stored.row) return { error: 'read' }
  return { row: stored.row, built: won, ...(fill?.partial ? { partial: true as const } : {}) }
}

async function readWeekRow(sb: Sb, weekStart: string, scope: DigestScope):
  Promise<{ row: DigestWeekRow | null } | { skipped: 'schema_missing' } | { error: 'read' }> {
  const { data, error } = await sb.from(WEEKS).select('*').eq('week_start', weekStart).eq('scope', scope).maybeSingle()
  if (error) {
    if (hasCode(error, MISSING_TABLE_CODES)) return { skipped: 'schema_missing' }
    console.error('[stats-digest] snapshot read failed')
    return { error: 'read' }
  }
  return { row: (data as DigestWeekRow | null) ?? null }
}

// ── Claims ───────────────────────────────────────────────────────────────────

export type DigestClaim =
  | { status: 'claimed'; token: string; toEmail: string; fromEmail: string; reclaimed: boolean }
  | { status: 'already_sent' }
  | { status: 'skipped'; reason: string }
  | { status: 'in_flight' }
  | { status: 'error' }

/**
 * Take the send of (week, scope, recipient): (i) a fresh INSERT with the CURRENT envelope; (ii) otherwise re-claim a released or stale
 * (> STALE_CLAIM_MINUTES) unsent row in place, keeping its FROZEN envelope (so the Idempotency-Key always carries the same request);
 * (iii) otherwise report why nothing can be claimed. A plain supabase-js update: no column-relative increment, no RPC.
 */
export async function claimDigestSend(
  sb: Sb,
  a: { weekStart: string; scope: DigestScope; recipientId: string; toEmail: string; fromEmail: string; now: Date },
): Promise<DigestClaim> {
  const token = randomUUID()
  const nowIso = a.now.toISOString()
  const fresh = await sb.from(SENDS).upsert(
    { week_start: a.weekStart, scope: a.scope, recipient_id: a.recipientId, to_email: a.toEmail, from_email: a.fromEmail, claim_token: token, claimed_at: nowIso },
    { onConflict: 'week_start,scope,recipient_id', ignoreDuplicates: true },
  ).select('to_email, from_email')
  if (fresh.error) { console.error('[stats-digest] claim insert failed'); return { status: 'error' } }
  const freshRow = ((fresh.data ?? []) as { to_email: string; from_email: string }[])[0]
  if (freshRow) return { status: 'claimed', token, toEmail: freshRow.to_email, fromEmail: freshRow.from_email, reclaimed: false }

  const staleIso = new Date(a.now.getTime() - STALE_CLAIM_MINUTES * 60_000).toISOString()
  const re = await sb.from(SENDS)
    .update({ claim_token: token, claimed_at: nowIso })
    .eq('week_start', a.weekStart).eq('scope', a.scope).eq('recipient_id', a.recipientId)
    .is('sent_at', null).is('skipped_reason', null)
    .or(`claim_token.is.null,claimed_at.lt.${staleIso}`)
    .select('to_email, from_email')
  if (re.error) { console.error('[stats-digest] claim update failed'); return { status: 'error' } }
  const reRow = ((re.data ?? []) as { to_email: string; from_email: string }[])[0]
  if (reRow) return { status: 'claimed', token, toEmail: reRow.to_email, fromEmail: reRow.from_email, reclaimed: true }

  const cur = await sb.from(SENDS).select('sent_at, skipped_reason')
    .eq('week_start', a.weekStart).eq('scope', a.scope).eq('recipient_id', a.recipientId).maybeSingle()
  if (cur.error) { console.error('[stats-digest] claim read failed'); return { status: 'error' } }
  const row = cur.data as { sent_at: string | null; skipped_reason: string | null } | null
  if (!row) return { status: 'error' }
  if (row.sent_at) return { status: 'already_sent' }
  if (row.skipped_reason) return { status: 'skipped', reason: row.skipped_reason }
  return { status: 'in_flight' }
}

/** Token-fenced release: the claim goes back to NULL, the row and its frozen envelope stay. Best effort (a failed release only delays the retry to the stale window). */
async function releaseClaim(sb: Sb, weekStart: string, scope: DigestScope, recipientId: string, token: string): Promise<void> {
  const { error } = await sb.from(SENDS).update({ claim_token: null })
    .eq('week_start', weekStart).eq('scope', scope).eq('recipient_id', recipientId).eq('claim_token', token)
  if (error) console.error('[stats-digest] claim release failed')
}

// ── Run ──────────────────────────────────────────────────────────────────────

type RegistryRow = {
  key: string
  enabled: boolean | null
  channels: string[] | null
  mandatory: boolean | null
  audience: AudienceTarget[] | null
  email_digest_cadence: string | null
}
type Sendable = { toEmail: string } | { skip: 'inactive' | 'no_address' | 'channel_off' | 'opted_out' }
/** `defer`: the preferences could not be read, so whether this person opted out is UNKNOWN (lib/notifications/kind-opt-out.ts: not "nobody opted out").
 *  No claim, no skipped_reason (that stamp is permanent): the next run retries. */
type Eligibility = Sendable | { defer: 'prefs_unreadable' }
type Counts = ReturnType<typeof emptyCounts>
/** The week's stored PDF as Resend wants it (`content` is base64). */
type DigestPdf = { filename: string; content: string }
type RecipientFacts = {
  profiles: Map<string, { email: string | null; status: string | null; manager_classifications: string[] | null }>
  prefs: Map<string, { channel_email: boolean | null; prefs: Record<string, unknown> | null }>
  /** Candidates whose preferences chunk failed to read. */
  prefsUnreadable: Set<string>
}

/** Why a kind does not run (null = it runs). Each kind has its own enabled / email channel / cadence switches. */
function gateOf(meta: RegistryRow | null): KindGateReason | null {
  if (!meta || meta.enabled !== true) return 'disabled'
  if (!(meta.channels ?? []).includes('email')) return 'email_channel_off'
  if (meta.email_digest_cadence === 'off') return 'cadence_off'
  return null
}

/** The owner kind's in-app copy: kind enabled and `in_app` among its channels (independent of the email channel and cadence). */
const inAppOn = (meta: RegistryRow | null): boolean => meta?.enabled === true && (meta.channels ?? []).includes('in_app')

export async function runWeeklyDigest(sb: Sb, now: Date): Promise<DigestRunResult> {
  const result: DigestRunResult = { ...emptyCounts() }
  const lateRun = now.getUTCHours() >= NOON_RUN_UTC_HOUR
  const details: string[] = []
  const skip = (reason: NonNullable<DigestRunResult['reason']>): DigestRunResult => ({ ...result, skipped: true, reason })

  // 1. Which week (PHT)
  const today = phtDateOf(now.toISOString())
  const week = digestWeek(today)
  if (!week) return skip('not_monday')

  // 2. Registry switches: the owner kind gates ONLY the owner scope, the department kind gates ONLY the department scopes.
  const reg = await sb.from('notification_registry')
    .select('key, enabled, channels, mandatory, audience, email_digest_cadence')
    .eq('source', 'admin').in('key', [DIGEST_KIND, DEPARTMENT_DIGEST_KIND])
  if (reg.error) throw new Error('weekly digest: registry read failed')
  const metas = (reg.data ?? []) as RegistryRow[]
  const ownerMeta = metas.find((m) => m.key === DIGEST_KIND) ?? null
  const deptMeta = metas.find((m) => m.key === DEPARTMENT_DIGEST_KIND) ?? null
  // The owner scope runs (is frozen) when the owner kind emails OR publishes in-app; its email loop only when it emails.
  const ownerEmailGate = gateOf(ownerMeta)
  const ownerInApp = inAppOn(ownerMeta)
  const ownerGate = ownerInApp ? null : ownerEmailGate
  const deptGate = gateOf(deptMeta)
  if (ownerGate && deptGate) return skip(ownerGate)
  if (ownerGate || deptGate) result.kindSkipped = { ...(ownerGate ? { owner: ownerGate } : {}), ...(deptGate ? { department: deptGate } : {}) }
  result.week = week.weekStart
  const scopes: DigestScope[] = [...(ownerGate ? [] : ['owner' as const]), ...(deptGate ? [] : DEPARTMENT_SCOPE_KEYS)]

  // 3-4. The frozen snapshot (Sunday gate inside). The first call freezes all six scopes; the others just read their stored row.
  const rows = new Map<DigestScope, DigestWeekRow>()
  let built = false
  for (const scope of scopes) {
    const snap = await ensureDigestWeek(sb, week, scope, now)
    if ('error' in snap) {
      if (snap.error === 'attachment_read') {
        // Nothing was frozen (a stored row is the only truth); the 12:00 run retries. Visible in cron health, not a thrown failure.
        return { ...skip('attachment_unreadable'), degraded: true as const, degraded_detail: 'Monthly PDF decision unreadable; no digest frozen this run' }
      }
      throw new Error('weekly digest: snapshot read failed')
    }
    if ('skipped' in snap) {
      if (snap.skipped === 'schema_missing') return skip('schema_missing')
      // A missing digest is visible in cron health; a wrong one is not. Only the 12:00 run reports it.
      return {
        ...skip('sunday_not_computed'),
        ...(lateRun ? { degraded: true as const, degraded_detail: 'Sunday not computed by 12:00 PHT; no digest this week' } : {}),
      }
    }
    rows.set(scope, snap.row)
    if (scope === scopes[0]) {
      built = snap.built
      if (snap.partial) details.push('KPI app fill partial')
    }
  }
  result.built = built

  // 5. In-app copy of the owner digest: its OWN once-per-week step (not a side effect of winning the snapshot insert), so a manual send
  // that froze the week first, or a failed publish at 08:00, is still delivered by the next run.
  const ownerRow = rows.get('owner')
  if (ownerRow && ownerInApp) {
    const inApp = await publishInAppOnce(sb, week.weekStart, ownerRow)
    if (inApp === 'failed') details.push('in-app notice failed')
    else if (inApp === 'unreadable') details.push('in-app notice dedupe unreadable; not published')
  }

  // 6. Recipients and their eligibility, from ONE batched read covering both audiences
  const resolveIds = async (meta: RegistryRow): Promise<string[]> => [...new Set(await resolveAudience(planAudience(meta.audience ?? [])))]
  const ownerEmails = !!ownerRow && !ownerEmailGate
  const ownerAudience = ownerEmails && ownerMeta ? await resolveIds(ownerMeta) : []
  const deptAudience = !deptGate && deptMeta ? await resolveIds(deptMeta) : []
  if (ownerEmails && ownerAudience.length === 0) details.push('owner audience resolved empty')
  const facts = await readRecipientFacts(sb, [...new Set([...ownerAudience, ...deptAudience])])

  const recipients = new Map<DigestScope, Map<string, Sendable>>()
  const deferred = new Set<string>()
  // A super admin who is also a department manager gets only the owner email, but ONLY when the owner kind will actually email them
  // (owner kind on, and they are eligible and not opted out). Otherwise they keep their department email (Fable P3).
  const ownerEmailed = new Set<string>()
  if (ownerEmails) {
    const m = new Map<string, Sendable>()
    for (const id of ownerAudience) {
      const e = eligibilityOf(facts, id, DIGEST_KIND, ownerMeta?.mandatory === true)
      if ('defer' in e) { deferred.add(id); continue }
      m.set(id, e)
      if ('toEmail' in e) ownerEmailed.add(id)
    }
    recipients.set('owner', m)
  }
  for (const scope of DEPARTMENT_SCOPE_KEYS) {
    if (deptGate || !deptMeta) break
    const m = new Map<string, Sendable>()
    for (const id of deptAudience) {
      if (ownerEmailed.has(id) || !facts.profiles.get(id)?.manager_classifications?.includes(scope)) continue
      const e = eligibilityOf(facts, id, DEPARTMENT_DIGEST_KIND, deptMeta.mandatory === true)
      if ('defer' in e) { deferred.add(id); continue }
      m.set(id, e)
    }
    recipients.set(scope, m)
  }
  if (deferred.size > 0) {
    console.error('[stats-digest] preference read failed; recipients deferred')
    // The 08:00 run is retried at 12:00; the 12:00 run has no later run, and a manual re-run works only today (runWeeklyDigest skips not_monday).
    details.push(lateRun
      ? `preferences unavailable: ${deferred.size} recipient(s) not emailed this week (no later run; re-run manually today, Monday PHT, or they are missed this week)`
      : `preferences unavailable: ${deferred.size} recipient(s) not emailed this run (retried next run)`)
  }

  // 7. One claim + send per scope x recipient. The stored PDF is read ONCE for the run, only when a frozen row promises it.
  const fromEmail = process.env.RESEND_FROM_EMAIL ?? 'noreply@eaglewatch.app'
  result.byScope = {}
  let mismatch = false
  let pdf: DigestPdf | null = null
  if ([...rows.values()].some((r) => r.attachment === 'attached')) {
    const stored = await readAttachmentDecision(sb, week.weekStart)
    if (stored && 'status' in stored && stored.status === 'attached') pdf = { filename: stored.filename, content: stored.contentBase64 }
  }
  if ([...rows.values()].some((r) => r.attachment === 'failed')) details.push('monthly PDF could not be attached')
  for (const scope of scopes) {
    if (scope === 'owner' && !ownerEmails) continue // in-app only: the owner copy is frozen and published, never emailed
    const row = rows.get(scope)!
    if (row.attachment === 'attached' && !pdf) {
      // The frozen note promises a file we cannot read now: send nothing (no claim is taken) and let the 12:00 run retry.
      console.error('[stats-digest] attachment bytes unavailable at send time')
      if (!details.includes('PDF attachment unavailable; digest not sent')) details.push('PDF attachment unavailable; digest not sent')
      result.byScope[scope] = { built, sent: 0, alreadySent: 0, failed: 0, paused: 0 }
      continue
    }
    const tally = await deliverScope(sb, {
      week: week.weekStart, scope, kind: scope === 'owner' ? DIGEST_KIND : DEPARTMENT_DIGEST_KIND, row,
      recipients: recipients.get(scope) ?? new Map(), fromEmail, now, pdf: row.attachment === 'attached' ? pdf : null,
    })
    for (const k of Object.keys(tally.counts) as (keyof Counts)[]) result[k] += tally.counts[k]
    if (tally.mismatch) mismatch = true
    result.byScope[scope] = {
      built, sent: tally.counts.sent, alreadySent: tally.counts.alreadySent, failed: tally.counts.failed, paused: tally.counts.paused,
    }
  }

  // 8. Health
  if (mismatch) details.push('idempotency payload mismatch')
  if (result.failed > 0) details.push(`${result.failed} send(s) failed`)
  if (lateRun && result.inFlight > 0) details.push(`${result.inFlight} send(s) still in flight at 12:00`)
  if (details.length > 0) {
    result.degraded = true
    result.degraded_detail = details.join('; ')
  }
  return result
}

/**
 * The in-app copy of the owner digest, once per week. Idempotent by an existing admin_notifications row of this kind whose payload carries the
 * week (the cron-notice pattern of experience-drain-watch / experience-milestone-nudge; no new table). notifyAdmins swallows an insert failure and
 * reports it as `inAppRowId: null`, so that is checked too. `failed` / `unreadable` publish nothing and are retried by the next run.
 * Two overlapping runs can both pass the read; the partial unique index on (payload->>'week_start') for this kind makes the second insert a 23505,
 * which surfaces as a null row id. The read is then repeated: a row that now exists is the other run's notice, so the answer is 'already', not a failure.
 */
async function publishInAppOnce(sb: Sb, weekStart: string, row: DigestWeekRow): Promise<'published' | 'already' | 'failed' | 'unreadable'> {
  const existing = () => sb.from('admin_notifications').select('id')
    .eq('type', DIGEST_KIND).filter('payload->>week_start', 'eq', weekStart).limit(1).maybeSingle()
  const { data, error } = await existing()
  if (error) { console.error('[stats-digest] in-app dedupe read failed'); return 'unreadable' }
  if (data) return 'already'
  try {
    const res = await notifyAdmins({
      allFailed: 'queue',
      type: DIGEST_KIND, priority: 'low', title: row.subject, body: row.text_body, payload: { week_start: weekStart }, restrictChannels: ['in_app'],
    })
    if (res.inAppExpected && !res.inAppRowId) {
      const again = await existing()
      if (!again.error && again.data) return 'already' // lost the race to an overlapping run: the notice exists
      console.error('[stats-digest] in-app notice not stored')
      return 'failed'
    }
    return 'published'
  } catch {
    console.error('[stats-digest] in-app notice failed')
    return 'failed'
  }
}

/** The claim + send loop for ONE scope (one frozen row, one kind). Counters are per scope; the caller sums them. */
async function deliverScope(
  sb: Sb,
  a: { week: string; scope: DigestScope; kind: string; row: DigestWeekRow; recipients: Map<string, Sendable>; fromEmail: string; now: Date; pdf: DigestPdf | null },
): Promise<{ counts: Counts; mismatch: boolean }> {
  const { week, scope, kind, row, now } = a
  const counts = emptyCounts()
  let mismatch = false
  const nowIso = now.toISOString()
  for (const [id, elig] of a.recipients) {
    if ('skip' in elig) {
      if (elig.skip === 'inactive') counts.inactive += 1
      else if (elig.skip === 'no_address') counts.noAddress += 1
      else counts.optedOut += 1
      // Someone who left or opted out after a first attempt must not be retried: record it on their existing row (first-time
      // ineligible recipients have no row: to_email is NOT NULL). Only an unsent, unclaimed-or-stale row is touched.
      const staleIso = new Date(now.getTime() - STALE_CLAIM_MINUTES * 60_000).toISOString()
      const { error } = await sb.from(SENDS).update({ skipped_reason: elig.skip })
        .eq('week_start', week).eq('scope', scope).eq('recipient_id', id)
        .is('sent_at', null).is('skipped_reason', null).or(`claim_token.is.null,claimed_at.lt.${staleIso}`)
      if (error) console.error('[stats-digest] skip stamp failed')
      continue
    }

    const claim = await claimDigestSend(sb, { weekStart: week, scope, recipientId: id, toEmail: elig.toEmail, fromEmail: a.fromEmail, now })
    if (claim.status === 'already_sent') { counts.alreadySent += 1; continue }
    if (claim.status === 'in_flight') { counts.inFlight += 1; continue }
    if (claim.status === 'skipped') {
      if (claim.reason === 'inactive') counts.inactive += 1
      else if (claim.reason === 'no_address') counts.noAddress += 1
      else counts.optedOut += 1
      continue
    }
    if (claim.status === 'error') { counts.failed += 1; continue }

    let sent: SendEmailResult
    try {
      sent = await sendEmail({
        to: claim.toEmail,
        from: claim.fromEmail,
        subject: row.subject,
        html: row.html,
        ...(a.pdf ? { attachments: [{ filename: a.pdf.filename, content: a.pdf.content }] } : {}),
        idempotencyKey: digestIdempotencyKey(week, scope, id),
        log: { source: 'admin', kind, resourceType: WEEKS, resourceId: `${week}:${scope}` },
      })
    } catch {
      // Ambiguous: Resend may or may not have it. Release; the retry reuses the same key and the identical payload.
      console.error('[stats-digest] send threw')
      await releaseClaim(sb, week, scope, id, claim.token)
      counts.failed += 1
      continue
    }

    if (sent.ok) {
      const stamp = await sb.from(SENDS).update({ sent_at: nowIso })
        .eq('week_start', week).eq('scope', scope).eq('recipient_id', id).eq('claim_token', claim.token).select('recipient_id')
      const stamped = !stamp.error && ((stamp.data ?? []) as unknown[]).length === 1
      if (stamped) { counts.sent += 1; continue }
      // Delivered (or accepted) but not recorded: give the claim back so the next run retries with the same key (Resend returns the original).
      console.error('[stats-digest] sent stamp failed')
      await releaseClaim(sb, week, scope, id, claim.token)
      counts.failed += 1
      continue
    }

    await releaseClaim(sb, week, scope, id, claim.token)
    if (sent.suppressed === 'paused' || sent.suppressed === 'email_disabled') { counts.paused += 1; continue }
    if (sent.suppressed === 'daily_reserve') { counts.held += 1; continue }
    counts.failed += 1
    if (sent.error.includes('invalid_idempotent_request')) {
      // Cannot come from an address/sender change (the envelope, subject, HTML are frozen): a defect.
      console.error('[stats-digest] idempotency payload mismatch')
      mismatch = true
    }
  }
  return { counts, mismatch }
}

/**
 * Profiles and preferences of every candidate recipient, from ONE batched read (h12: chunked). A profiles read error throws (we cannot
 * say who may be emailed). A preferences read error does NOT fail open: that chunk's ids go to `prefsUnreadable` and are deferred (an
 * unreadable preference is not "nobody opted out", lib/notifications/kind-opt-out.ts).
 */
async function readRecipientFacts(sb: Sb, ids: string[]): Promise<RecipientFacts> {
  const facts: RecipientFacts = { profiles: new Map(), prefs: new Map(), prefsUnreadable: new Set() }
  for (const chunk of chunkIds(ids)) {
    const [p, u] = await Promise.all([
      // pii-read: service-role — the weekly cron passes the service-role client
      sb.from('profiles').select('id, email, status, manager_classifications').in('id', chunk),
      sb.from('user_notification_preferences').select('user_id, channel_email, prefs').in('user_id', chunk),
    ])
    if (p.error) throw new Error('weekly digest: could not read recipient eligibility')
    for (const r of (p.data ?? []) as { id: string; email: string | null; status: string | null; manager_classifications: string[] | null }[]) facts.profiles.set(r.id, r)
    if (u.error) for (const id of chunk) facts.prefsUnreadable.add(id)
    else for (const r of (u.data ?? []) as { user_id: string; channel_email: boolean | null; prefs: Record<string, unknown> | null }[]) facts.prefs.set(r.user_id, r)
  }
  return facts
}

/**
 * May this person be emailed THIS kind? Active profile, an address, preferences readable (else `defer`), `channel_email !== false`, and (unless the kind is mandatory) not opted out
 * of THIS kind. Opt-out reads like ci-ops-digest and fanOutNotifications do for an OPTIONAL kind: only an explicit `prefs[kind] === false`
 * opts out; a missing row, a missing key or `true` mean "on".
 */
function eligibilityOf(facts: RecipientFacts, id: string, kind: string, mandatory: boolean): Eligibility {
  const p = facts.profiles.get(id)
  const email = p?.email?.trim() ?? ''
  const pr = facts.prefs.get(id)
  if (!p || p.status !== 'active') return { skip: 'inactive' }
  if (!email) return { skip: 'no_address' }
  if (facts.prefsUnreadable.has(id)) return { defer: 'prefs_unreadable' }
  if (pr?.channel_email === false) return { skip: 'channel_off' }
  if (!mandatory && pr?.prefs?.[kind] === false) return { skip: 'opted_out' }
  return { toEmail: email }
}
