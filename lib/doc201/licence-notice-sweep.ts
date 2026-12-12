// lib/doc201/licence-notice-sweep.ts
// The TS half of the daily security licence notice sweep and of "Notify now" (PR 2; migration 20261203100000). SQL owns eligibility, cadence,
// routing and the re-check at send time (doc201_licence_notice_*): this file only
//   1. reads the registry switches (buildLicenceChannels) and calls enqueue ONCE with them (a switched-off kind creates no rows),
//   2. claims rows in batches and, per row, re-checks the registry AT DELIVERY, words the notice from the members the context returned,
//        in_app: deliver_in_app (refuses with members_changed when the surviving members differ: re-read and retry once),
//        email : verify_claim (freezes the WHOLE provider request) immediately before sendEmail, which sends EXACTLY the frozen request.
// REGISTRY. The six kinds are mandatory and route_via_registry = false: recipients are decided in SQL. The switches are read with
// getNotificationMetaStrict (enabled + channels), NOT resolveDispatch: the documents kill switch makes its gate return `legacy` with channels
// and would ignore enabled = false, which is the disable-first backout (Fable F8). A registry read failure throws: nothing is enqueued.
// DELIVERY DAY. context / deliver_in_app / verify_claim / email_result get p_today NULL (the database PHT clock); only enqueue gets `today`.
// TIME BUDGET. Checked before every row, not just every claim: on the deadline the unstarted claimed rows are released (doc201_licence_notice_release:
// pending again, attempt refunded) and timeBudgetHit is set. A run that ends at maxBatches with a full last batch sets backlog.
// MANUAL (Notify now): actor + ids + key set: one enqueue, claim only that batch, its own 20 s deadline; rows not reached stay pending and
// their guards report `queued`. LOGGING (h14): constant messages, allowlisted ids only.
import 'server-only'
import { todayPHT } from '@/lib/datetime/pht'
import { getNotificationMetaStrict } from '@/lib/notifications/registry'
import { sendEmail, type SendEmailResult } from '@/lib/notifications/email'
import { outboxOutcome } from '@/lib/notifications/outbox-outcome'
import type { NotificationSource } from '@/lib/notifications/registry-types'
import {
  LICENCE_NOTICE_KEYS, buildLicenceNoticeContent,
  type LicenceNoticeContent, type LicenceNoticeMember, type LicenceRecipientRole, type LicenceStage, type TrainingOfficer,
} from './licence-notice-content'
import { loadTrainingOfficer } from './training-officer-server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

type Channel = 'in_app' | 'email'
export type LicenceChannels = Record<LicenceRecipientRole, Record<LicenceStage, Channel[]>>

export type LicenceSweepOptions = {
  /** PHT day key (tests / replays); production callers never choose it. Default todayPHT(). */
  today?: string
  /** Wall-clock deadline of the claim loop (epoch ms); default now + 240 s (cron) or now + 20 s (manual). */
  deadlineMs?: number
  claimBatch?: number
  maxBatches?: number
  send?: typeof sendEmail
  /** Absolute app URL for the email button (default NEXT_PUBLIC_APP_URL). */
  appUrl?: string | null
  actorUserId?: string
  employeeIds?: string[]
  batchKey?: string
}

export type LicenceSweepResult = {
  rows: number; members: number; droppedMembers: number; suppressedRows: number; hrUnreachable: number
  claimed: number; inAppSent: number; emailSent: number; emailRetry: number
  suppressedRegistryOff: number; suppressedEmail: number; suppressedByRpc: number; membersChanged: number; staleClaims: number
  errors: number; timeBudgetHit: boolean
  /** The claim loop ended at maxBatches with the last batch still full: more rows may be due and wait for the next run. */
  backlog: boolean
  results: { employeeId: string; status: string }[]
}

type ClaimRow = {
  id: number; stage: LicenceStage; recipient_role: LicenceRecipientRole; recipient_user_id: string | null; employee_id: string | null
  detachment_id: string | null; channel: Channel; batch_key: string; attempts: number; claim_token: string; lineup: boolean
}
type MemberJson = {
  employee_id: string; guard_name: string; guard_code: string | null; detachment_name: string | null; licence_expiry_date: string | null; stage: LicenceStage
}
type ContextRow = { id: number; recipient_name: string | null; recipient_email: string | null; members: MemberJson[] | null }

const CRON_BUDGET_MS = 240_000
const MANUAL_BUDGET_MS = 20_000
const DEFAULT_FROM = 'noreply@eaglewatch.app'
const SOURCE_OF: Record<LicenceRecipientRole, NotificationSource> = { guard: 'personal', supervisor: 'supervisor', hr: 'admin' }
const ROLES: LicenceRecipientRole[] = ['guard', 'supervisor', 'hr']
const STAGES: LicenceStage[] = ['expiring', 'expired', 'expired_on_duty']

/** The enqueue advisory lock timed out (SQLSTATE 55P03): the daily run holds it. A manual caller says so; it is never a raw error. */
export class LicenceNoticeBusyError extends Error {
  constructor() { super('licence notice run is busy'); this.name = 'LicenceNoticeBusyError' }
}

export function emptyLicenceSweepResult(): LicenceSweepResult {
  return {
    rows: 0, members: 0, droppedMembers: 0, suppressedRows: 0, hrUnreachable: 0, claimed: 0, inAppSent: 0, emailSent: 0, emailRetry: 0,
    suppressedRegistryOff: 0, suppressedEmail: 0, suppressedByRpc: 0, membersChanged: 0, staleClaims: 0, errors: 0, timeBudgetHit: false, backlog: false, results: [],
  }
}

/** Registry switches of all eight kinds (the guard has no on-duty kind: its list stays empty). Disabled => empty lists. Throws when the registry cannot be read. */
export async function buildLicenceChannels(): Promise<LicenceChannels> {
  const empty = () => ({ expiring: [], expired: [], expired_on_duty: [] })
  const out = { guard: empty(), supervisor: empty(), hr: empty() } as LicenceChannels
  for (const role of ROLES) {
    for (const stage of STAGES) {
      const key = LICENCE_NOTICE_KEYS[role][stage]
      if (!key) continue
      const meta = await getNotificationMetaStrict(SOURCE_OF[role], key)
      const chans = Array.isArray(meta.channels) ? (meta.channels as string[]) : []
      out[role][stage] = meta.enabled ? (['in_app', 'email'] as const).filter((c) => chans.includes(c)) : []
    }
  }
  return out
}

type Ctx = {
  sb: AdminClient; officer: TrainingOfficer; send: typeof sendEmail; appUrl: string | null; channels: LicenceChannels
}
type RowOutcome = 'inAppSent' | 'emailSent' | 'emailRetry' | 'registryOff' | 'emailSuppressed' | 'rpcSuppressed' | 'membersChanged' | 'stale'

async function suppress(sb: AdminClient, row: ClaimRow, reason: 'registry_off' | 'email_suppressed' | 'no_email'): Promise<boolean> {
  const { data, error } = await sb.rpc('doc201_licence_notice_suppress', { p_id: row.id, p_token: row.claim_token, p_reason: reason })
  if (error) throw new Error('doc201_licence_notice_suppress failed')
  return data === true
}

async function readContext(sb: AdminClient, ids: number[]): Promise<Map<number, ContextRow>> {
  const { data, error } = await sb.rpc('doc201_licence_notice_context', { p_ids: ids, p_today: null })
  if (error) throw new Error('doc201_licence_notice_context failed')
  return new Map(((Array.isArray(data) ? data : []) as ContextRow[]).map((c) => [c.id, c]))
}

function toMembers(c: ContextRow | undefined): LicenceNoticeMember[] {
  return (c?.members ?? []).map((m) => ({
    employeeId: m.employee_id, guardName: m.guard_name, guardCode: m.guard_code, detachmentName: m.detachment_name, licenceExpiryDate: m.licence_expiry_date,
  }))
}

function wordNotice(x: Ctx, row: ClaimRow, c: ContextRow | undefined, today: string): { content: LicenceNoticeContent; ids: string[] } {
  const members = toMembers(c)
  // Manual rows are always a full notice of the ticked guards: only the cron's pool clock makes a row "N more / New this week".
  const lineup = row.batch_key.startsWith('manual:') || row.lineup !== false
  const content = buildLicenceNoticeContent({
    stage: row.stage, role: row.recipient_role, members, today, detachmentId: row.detachment_id, officer: x.officer, lineup,
    recipientName: c?.recipient_name ?? null,
  })
  return { content, ids: members.map((m) => m.employeeId) }
}

async function deliverOne(x: Ctx, row: ClaimRow, ctx: Map<number, ContextRow>, today: string): Promise<RowOutcome> {
  if (!x.channels[row.recipient_role][row.stage].includes(row.channel)) return (await suppress(x.sb, row, 'registry_off')) ? 'registryOff' : 'stale'
  const kind = LICENCE_NOTICE_KEYS[row.recipient_role][row.stage]
  if (!kind) return (await suppress(x.sb, row, 'registry_off')) ? 'registryOff' : 'stale'
  let c = ctx.get(row.id)

  if (row.channel === 'in_app') {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { content, ids } = wordNotice(x, row, c, today)
      const { data, error } = await x.sb.rpc('doc201_licence_notice_deliver_in_app', {
        p_id: row.id, p_token: row.claim_token, p_title: content.title, p_body: content.body, p_href: content.href, p_member_ids: ids, p_today: null,
      })
      if (error) throw new Error('doc201_licence_notice_deliver_in_app failed')
      const status = (data as { status?: string } | null)?.status
      if (status === 'sent' || status === 'already_sent') return 'inAppSent'
      if (status === 'suppressed') return 'rpcSuppressed'
      if (status === 'stale_claim') return 'stale'
      if (status !== 'members_changed') throw new Error('doc201_licence_notice_deliver_in_app refused')
      if (attempt === 0) c = (await readContext(x.sb, [row.id])).get(row.id)
    }
    return 'membersChanged'
  }

  if (!c?.recipient_email || c.recipient_email.trim() === '') return (await suppress(x.sb, row, 'no_email')) ? 'emailSuppressed' : 'stale'
  const from = process.env.RESEND_FROM_EMAIL ?? DEFAULT_FROM
  let frozen: { to: string; from: string; subject: string; html: string } | null = null
  let key = ''
  for (let attempt = 0; attempt < 2 && !frozen; attempt++) {
    const { content, ids } = wordNotice(x, row, c, today)
    // R9-6: the fence is re-verified IMMEDIATELY before the send; it also freezes the whole provider request on the first call.
    const { data, error } = await x.sb.rpc('doc201_licence_notice_verify_claim', {
      p_id: row.id, p_token: row.claim_token, p_member_ids: ids,
      p_payload: { to: c?.recipient_email ?? '', from, subject: content.emailSubject, html: content.emailHtml(x.appUrl) }, p_today: null,
    })
    if (error) throw new Error('doc201_licence_notice_verify_claim failed')
    const v = data as { status?: string; payload?: { to: string; from: string; subject: string; html: string }; idempotency_key?: string } | null
    if (v?.status === 'ok' && v.payload && v.idempotency_key) { frozen = v.payload; key = v.idempotency_key; break }
    if (v?.status === 'suppressed') return 'rpcSuppressed'
    if (v?.status === 'stale_claim') return 'stale'
    if (v?.status !== 'members_changed') throw new Error('doc201_licence_notice_verify_claim refused')
    if (attempt === 0) c = (await readContext(x.sb, [row.id])).get(row.id)
    if (!c?.recipient_email) return (await suppress(x.sb, row, 'no_email')) ? 'emailSuppressed' : 'stale'
  }
  if (!frozen) return 'membersChanged'

  const source = SOURCE_OF[row.recipient_role]
  let result: SendEmailResult
  try {
    result = await x.send({
      to: frozen.to, from: frozen.from, subject: frozen.subject, html: frozen.html, idempotencyKey: key,
      log: { source, kind, resourceType: 'employees', resourceId: row.employee_id ?? undefined },
      throttle: { source, kind },
    })
  } catch {
    result = { ok: false, error: 'send threw' }
  }
  const outcome = outboxOutcome(result)
  if (outcome.bucket === 'skipped') return (await suppress(x.sb, row, 'email_suppressed')) ? 'emailSuppressed' : 'stale'
  const report = async (o: 'sent' | 'retry') => x.sb.rpc('doc201_licence_notice_email_result', {
    p_id: row.id, p_token: row.claim_token, p_outcome: o, p_error_code: o === 'retry' ? 'send_failed' : null, p_today: null,
  })
  let r = await report(outcome.bucket === 'sent' ? 'sent' : 'retry')
  // The mail is out but the stamp failed: one more try before the lease expiry re-sends it (at-least-once, documented).
  if (r.error && outcome.bucket === 'sent') r = await report('sent')
  if (r.error) throw new Error('doc201_licence_notice_email_result failed')
  if ((r.data as { status?: string } | null)?.status === 'stale_claim') return 'stale'
  return outcome.bucket === 'sent' ? 'emailSent' : 'emailRetry'
}

export async function runLicenceNoticeSweep(sb: AdminClient, opts: LicenceSweepOptions = {}): Promise<LicenceSweepResult> {
  const today = opts.today ?? todayPHT()
  const manual = !!(opts.actorUserId && opts.employeeIds && opts.batchKey)
  const res = emptyLicenceSweepResult()
  const channels = await buildLicenceChannels()

  const { data, error } = await sb.rpc('doc201_licence_notice_enqueue', {
    p_today: today, p_channels: channels,
    ...(manual ? { p_actor: opts.actorUserId, p_employee_ids: opts.employeeIds, p_batch_key: opts.batchKey } : {}),
  })
  if (error) {
    if ((error as { code?: string }).code === '55P03') throw new LicenceNoticeBusyError()
    throw new Error('doc201_licence_notice_enqueue failed')
  }
  const d = (data ?? {}) as Record<string, any>
  res.rows = d.rows ?? 0; res.members = d.members ?? 0; res.droppedMembers = d.dropped_members ?? 0
  res.suppressedRows = d.suppressed_rows ?? 0; res.hrUnreachable = d.hr_unreachable ?? 0
  res.results = (Array.isArray(d.results) ? d.results : []).map((r: { employee_id: string; status: string }) => ({ employeeId: r.employee_id, status: r.status }))

  const claimBatch = opts.claimBatch ?? 100
  const maxBatches = opts.maxBatches ?? 30
  const deadlineMs = opts.deadlineMs ?? Date.now() + (manual ? MANUAL_BUDGET_MS : CRON_BUDGET_MS)
  const officer = await loadTrainingOfficer()
  const send = opts.send ?? sendEmail
  const appUrl = opts.appUrl !== undefined ? opts.appUrl : (process.env.NEXT_PUBLIC_APP_URL ?? null)

  for (let batch = 0; batch < maxBatches; batch++) {
    if (Date.now() >= deadlineMs) { res.timeBudgetHit = true; return res }
    const { data: cd, error: cErr } = await sb.rpc('doc201_licence_notice_claim', { p_limit: claimBatch, p_batch_key: manual ? opts.batchKey : null })
    if (cErr) throw new Error('doc201_licence_notice_claim failed')
    const rows = (Array.isArray(cd) ? cd : []) as ClaimRow[]
    if (rows.length === 0) return res
    res.claimed += rows.length

    let ctx: Map<number, ContextRow>
    try {
      ctx = await readContext(sb, rows.map((r) => r.id))
    } catch {
      // Without the facts nothing can be worded and no row was started: hand the whole batch back (attempt refunded, #2144) so an
      // outage never burns the attempts of rows nobody tried to deliver, and stop (another claim would only take the same rows back).
      // The rows still count as errors: the run is degraded either way.
      console.error('[doc201-licence-sweep] context read failed', { code: 'context_read', count: rows.length })
      res.errors += rows.length
      await releaseClaims(sb, rows)
      return res
    }
    const x: Ctx = { sb, officer, send, appUrl, channels: await buildLicenceChannels() }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      // The budget is checked before EVERY row (a batch is up to 100 sends): stop cleanly and hand the unstarted claims back.
      if (Date.now() >= deadlineMs) {
        res.timeBudgetHit = true
        const unstarted = rows.slice(i)
        if (!(await releaseClaims(sb, unstarted))) res.errors += unstarted.length
        return res
      }
      try {
        const out = await deliverOne(x, row, ctx, today)
        if (out === 'inAppSent') res.inAppSent++
        else if (out === 'emailSent') res.emailSent++
        else if (out === 'emailRetry') res.emailRetry++
        else if (out === 'registryOff') res.suppressedRegistryOff++
        else if (out === 'emailSuppressed') res.suppressedEmail++
        else if (out === 'rpcSuppressed') res.suppressedByRpc++
        else if (out === 'membersChanged') res.membersChanged++
        else res.staleClaims++
      } catch (e) {
        // Leave the row 'sending': the lease expires and it is reclaimed (the third expired attempt fails it with lease_expired).
        res.errors++
        console.error('[doc201-licence-sweep] notice delivery failed', { noticeId: row.id, stage: row.stage, role: row.recipient_role, error: e })
      }
    }
    if (rows.length < claimBatch) return res
  }
  // Every batch was full: rows may still be due. The next run picks them up, but the run must not look clean.
  res.backlog = true
  return res
}

/** Hand claimed-but-unstarted rows back (pending, attempt refunded). False when that failed: the leases then expire on their own. Never throws. */
async function releaseClaims(sb: AdminClient, rows: ClaimRow[]): Promise<boolean> {
  if (rows.length === 0) return true
  try {
    const { error } = await sb.rpc('doc201_licence_notice_release', { p_ids: rows.map((r) => r.id), p_tokens: rows.map((r) => r.claim_token) })
    if (error) throw new Error('doc201_licence_notice_release failed')
    return true
  } catch {
    console.error('[doc201-licence-sweep] release failed', { code: 'release', count: rows.length })
    return false
  }
}
