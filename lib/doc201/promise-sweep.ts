// lib/doc201/promise-sweep.ts
// The TS half of the daily hard-copy promise sweep (doc201 hard/soft copy, plan R6-3/R6-4/R8-5/R9-5..R9-7). SQL owns every eligibility
// and routing rule (doc201_promise_notice_*, migration 20261109150100 section 5): this file only SUBTRACTS what the registry, the kill
// switch and the recipient's preferences do not allow, delivers what the claimed outbox rows ask for, and sends the email leg.
//   1. candidates -> filter -> doc201_promise_notice_enqueue (called even with no rows: its suppression sweep must run)
//   2. claim in batches; per row re-check registry enabled + channel + preferences AT DELIVERY (R8-5), then
//        in_app: doc201_promise_notice_deliver_in_app (one transaction: token fence, eligibility, inbox row, 'sent')
//        email : doc201_promise_notice_verify_claim immediately before sendEmail, then outboxOutcome ->
//                sent | suppress('email_suppressed') (deliberate drop, no retry) | email_result('retry') (real failure)
// DISPATCH. Dispatcher 'documents' (the expiring-documents sweep's: closed union, one kill switch NOTIF_REGISTRY_DOCUMENTS_OFF). The
// seeded registry rows are route_via_registry=false: the recipients are decided in SQL (the guard's accounts, the promiser, the assigned +
// covering supervisors, which already applies the PHT coverage window via doc201_hard_copy_supervisor_users), so the registry audience is
// informational and NEVER widens or replaces the SQL recipients. resolveDispatch is used for what it does decide: `skip` = the kind is
// switched off in the registry; the kill switch / a routed audience only change the recipient source ('legacy' / 'registry'), and the legacy
// recipients ARE the SQL ones, so both still deliver. Hence no admin-client supervisor resolver (R9-5) is needed in TS.
// PREFERENCES. readOptedOutUserIds (kind-opt-out.ts) for guards and supervisors alike (one user_notification_preferences blob). An
// unreadable blob means DELIVER (the keepOptedIn rule); an opt-out found at delivery suppresses 'opt_out' (reversible: opting back in
// before the reminder is obsolete gets it through the next enqueue).
// EMAIL. Never added to process-notification-emails (R9-6): the outbox owns the email leg, at-least-once with the single verify -> send window.
// LOGGING (h14): constant messages, allowlisted ids / enums only.
import 'server-only'
import { todayPHT } from '@/lib/datetime/pht'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { readOptedOutUserIds } from '@/lib/notifications/kind-opt-out'
import { sendEmail, type SendEmailResult } from '@/lib/notifications/email'
import { outboxOutcome } from '@/lib/notifications/outbox-outcome'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { chunkIds } from '@/lib/supabase/chunked-in'
import {
  buildPromiseNoticeContent, promiseNoticeKey, promiseNoticeSource,
  type PromiseNoticeFacts, type PromiseNoticeKind,
} from './promise-notice-content'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type PromiseSweepOptions = {
  /** PHT day key (tests / replays); default todayPHT(). */
  today?: string
  /** Wall-clock deadline for the claim loop (epoch ms); default now + 240 s (the route allows 300 s). */
  deadlineMs?: number
  /** Rows per claim (1..500 in the RPC). */
  claimBatch?: number
  /** Hard cap on claim batches per run. */
  maxBatches?: number
  /** Enqueue rows per RPC call. */
  enqueueChunk?: number
  send?: (args: Parameters<typeof sendEmail>[0]) => Promise<SendEmailResult>
  /** Absolute app URL for the email button (default NEXT_PUBLIC_APP_URL). */
  appUrl?: string | null
}

export type PromiseSweepResult = {
  candidates: number
  enqueueRows: number
  enqueued: number
  reactivated: number
  suppressedLifecycle: number
  suppressedObsolete: number
  claimed: number
  inAppSent: number
  emailSent: number
  emailRetry: number
  suppressedOptOut: number
  suppressedRegistryOff: number
  suppressedEmail: number
  suppressedByRpc: number
  staleClaims: number
  errors: number
  timeBudgetHit: boolean
}

type Candidate = { promise_id: string; employee_id: string; kind: PromiseNoticeKind; recipient_user_id: string; recipient_role: string; source: string }
type ClaimRow = {
  id: number; promise_id: string; employee_id: string; kind: PromiseNoticeKind
  recipient_user_id: string; recipient_role: string; channel: 'in_app' | 'email'; attempts: number; claim_token: string
}
type ContextRow = PromiseNoticeFacts & { id: number; recipient_email: string | null }

const DEFAULT_BUDGET_MS = 240_000
const DISPATCHER = 'documents' as const

export function emptyPromiseSweepResult(): PromiseSweepResult {
  return {
    candidates: 0, enqueueRows: 0, enqueued: 0, reactivated: 0, suppressedLifecycle: 0, suppressedObsolete: 0, claimed: 0,
    inAppSent: 0, emailSent: 0, emailRetry: 0, suppressedOptOut: 0, suppressedRegistryOff: 0, suppressedEmail: 0, suppressedByRpc: 0,
    staleClaims: 0, errors: 0, timeBudgetHit: false,
  }
}

type KindPolicy = { off: boolean; inApp: boolean; email: boolean }

/** Registry decision for one (source, kind): off when switched off or the channel is not allowed. Fresh per call site (the registry read
 *  itself is memoised for 30 s in getNotificationMeta). */
async function kindPolicy(source: 'personal' | 'supervisor', key: string): Promise<KindPolicy> {
  const d = await resolveDispatch(source, key, {}, DISPATCHER)
  if (d.mode === 'skip') return { off: true, inApp: false, email: false }
  return { off: false, inApp: d.channels.includes('in_app'), email: d.channels.includes('email') }
}

/** Recipients (of `userIds`) who switched `key` off. Unreadable preferences => nobody (deliver). */
async function optedOutSet(sb: AdminClient, userIds: string[], key: string): Promise<Set<string>> {
  const r = await readOptedOutUserIds(sb, [...new Set(userIds)], key)
  return r.known ? r.ids : new Set()
}

/** profiles.email for the given users (chunked, h12). A failed read yields an empty map (the email leg then simply is not enqueued). */
async function emailsFor(sb: AdminClient, userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const chunk of chunkIds([...new Set(userIds)])) {
    // pii-read: service-role — the sweep cron passes the service-role client
    const { data, error } = await sb.from('profiles').select('id, email').in('id', chunk)
    if (error || !Array.isArray(data)) {
      console.error('[doc201-promise-sweep] recipient email read failed', { code: 'profiles_read' })
      continue
    }
    for (const row of data as { id: string; email: string | null }[]) if (row.email) out.set(row.id, row.email)
  }
  return out
}

async function enqueue(sb: AdminClient, today: string, rows: unknown[], chunk: number, res: PromiseSweepResult): Promise<void> {
  const parts: unknown[][] = []
  for (let i = 0; i < rows.length; i += chunk) parts.push(rows.slice(i, i + chunk))
  if (parts.length === 0) parts.push([])   // the suppression sweep inside the RPC must run even with nothing to add
  for (const p of parts) {
    const { data, error } = await sb.rpc('doc201_promise_notice_enqueue', { p_today: today, p_rows: p })
    if (error) throw new Error('doc201_promise_notice_enqueue failed')
    const d = (data ?? {}) as Record<string, number>
    res.enqueued += d.enqueued ?? 0
    res.reactivated += d.reactivated ?? 0
    res.suppressedLifecycle += d.suppressed_lifecycle ?? 0
    res.suppressedObsolete += d.suppressed_obsolete ?? 0
  }
}

/** Step 1: candidates -> registry / preference filter -> enqueue per channel. */
async function enqueueStep(sb: AdminClient, today: string, chunk: number, res: PromiseSweepResult): Promise<void> {
  // Every overdue promise x every supervisor account, sent or not: well past the 1,000-row API cap (h18), so page on the function's
  // own unique order (promise, kind, recipient) - a single read would starve the same tail on every run.
  let candidates: Candidate[]
  try {
    candidates = await fetchAllRows<Candidate>(
      () => sb.rpc('doc201_promise_notice_candidates', { p_today: today }),
      1000, { tiebreak: ['promise_id', 'kind', 'recipient_user_id'] },
    )
  } catch {
    throw new Error('doc201_promise_notice_candidates failed')
  }
  res.candidates = candidates.length

  const policies = new Map<string, KindPolicy>()
  const optedOut = new Map<string, Set<string>>()
  const sourceOf = (c: Candidate) => promiseNoticeSource(c.recipient_role)
  for (const c of candidates) {
    const k = `${sourceOf(c)}:${c.kind}`
    if (!policies.has(k)) policies.set(k, await kindPolicy(sourceOf(c), promiseNoticeKey(c.kind)))
  }
  for (const kind of new Set(candidates.map((c) => c.kind))) {
    optedOut.set(kind, await optedOutSet(sb, candidates.filter((c) => c.kind === kind).map((c) => c.recipient_user_id), promiseNoticeKey(kind)))
  }

  const allowed = candidates.filter((c) => {
    const p = policies.get(`${sourceOf(c)}:${c.kind}`)
    return p && !p.off && !optedOut.get(c.kind)?.has(c.recipient_user_id)
  })
  const emails = allowed.some((c) => policies.get(`${sourceOf(c)}:${c.kind}`)?.email)
    ? await emailsFor(sb, allowed.map((c) => c.recipient_user_id))
    : new Map<string, string>()

  const rows: { promise_id: string; kind: string; recipient_user_id: string; channel: string }[] = []
  for (const c of allowed) {
    const p = policies.get(`${sourceOf(c)}:${c.kind}`)!
    const base = { promise_id: c.promise_id, kind: c.kind, recipient_user_id: c.recipient_user_id }
    if (p.inApp) rows.push({ ...base, channel: 'in_app' })
    if (p.email && emails.has(c.recipient_user_id)) rows.push({ ...base, channel: 'email' })
  }
  res.enqueueRows = rows.length
  await enqueue(sb, today, rows, chunk, res)
}

type RowOutcome = 'inAppSent' | 'emailSent' | 'emailRetry' | 'optOut' | 'registryOff' | 'emailSuppressed' | 'rpcSuppressed' | 'stale' | 'error'

async function suppress(sb: AdminClient, row: ClaimRow, reason: 'opt_out' | 'registry_off' | 'email_suppressed'): Promise<boolean> {
  const { data, error } = await sb.rpc('doc201_promise_notice_suppress', { p_id: row.id, p_token: row.claim_token, p_reason: reason })
  if (error) throw new Error('doc201_promise_notice_suppress failed')
  return data === true
}

async function deliverOne(
  sb: AdminClient, row: ClaimRow, facts: ContextRow | undefined, today: string,
  policy: KindPolicy, optedOut: boolean, send: NonNullable<PromiseSweepOptions['send']>, appUrl: string | null,
): Promise<RowOutcome> {
  // R8-5: repeat the registry / kill switch / preference checks AT DELIVERY. The SQL half re-judges eligibility, routing and timing.
  const channelAllowed = row.channel === 'in_app' ? policy.inApp : policy.email
  if (policy.off || !channelAllowed) return (await suppress(sb, row, 'registry_off')) ? 'registryOff' : 'stale'
  if (optedOut) return (await suppress(sb, row, 'opt_out')) ? 'optOut' : 'stale'

  const content = buildPromiseNoticeContent(facts ?? {
    kind: row.kind, recipient_role: row.recipient_role, recipient_name: null, employee_id: row.employee_id, guard_name: null, doc_label: null,
    promise_kind: null, promised_by: null, overdue_days: null, promiser_role: null, promiser_name: null,
  })

  if (row.channel === 'in_app') {
    const { data, error } = await sb.rpc('doc201_promise_notice_deliver_in_app', {
      p_id: row.id, p_token: row.claim_token, p_title: content.title, p_body: content.body, p_href: content.href, p_today: today,
    })
    if (error) throw new Error('doc201_promise_notice_deliver_in_app failed')
    const status = (data as { status?: string } | null)?.status
    if (status === 'sent' || status === 'already_sent') return 'inAppSent'
    if (status === 'suppressed') return 'rpcSuppressed'
    if (status === 'stale_claim') return 'stale'
    throw new Error('doc201_promise_notice_deliver_in_app refused')
  }

  const to = facts?.recipient_email
  if (!to) return (await suppress(sb, row, 'email_suppressed')) ? 'emailSuppressed' : 'stale'   // no address: nothing to retry
  // R9-6: the fence is re-verified IMMEDIATELY before the send (it also renews the lease and re-judges eligibility).
  const { data: ok, error: vErr } = await sb.rpc('doc201_promise_notice_verify_claim', { p_id: row.id, p_token: row.claim_token })
  if (vErr) throw new Error('doc201_promise_notice_verify_claim failed')
  if (ok !== true) return 'stale'

  const source = promiseNoticeSource(row.recipient_role)
  let result: SendEmailResult
  try {
    result = await send({
      to, subject: content.emailSubject, html: content.emailHtml(appUrl),
      log: { source, kind: promiseNoticeKey(row.kind), resourceType: 'employees', resourceId: row.employee_id },
      throttle: { source, kind: promiseNoticeKey(row.kind) },
    })
  } catch {
    result = { ok: false, error: 'send threw' }
  }
  const outcome = outboxOutcome(result)
  if (outcome.bucket === 'skipped') return (await suppress(sb, row, 'email_suppressed')) ? 'emailSuppressed' : 'stale'

  const report = async (o: 'sent' | 'retry') => sb.rpc('doc201_promise_notice_email_result', {
    p_id: row.id, p_token: row.claim_token, p_outcome: o, p_error_code: o === 'retry' ? 'send_failed' : null,
  })
  let r = await report(outcome.bucket === 'sent' ? 'sent' : 'retry')
  // The mail is out but the stamp failed: one more try before the lease expiry re-sends it (at-least-once, documented).
  if (r.error && outcome.bucket === 'sent') r = await report('sent')
  if (r.error) throw new Error('doc201_promise_notice_email_result failed')
  const status = (r.data as { status?: string } | null)?.status
  if (status === 'stale_claim') return 'stale'
  return outcome.bucket === 'sent' ? 'emailSent' : 'emailRetry'
}

/** Step 2: claim in batches until the outbox is drained, the batch cap or the time budget. */
async function deliverStep(sb: AdminClient, today: string, o: Required<Pick<PromiseSweepOptions, 'claimBatch' | 'maxBatches'>> & {
  deadlineMs: number; send: NonNullable<PromiseSweepOptions['send']>; appUrl: string | null
}, res: PromiseSweepResult): Promise<void> {
  for (let batch = 0; batch < o.maxBatches; batch++) {
    if (Date.now() >= o.deadlineMs) { res.timeBudgetHit = true; return }
    const { data, error } = await sb.rpc('doc201_promise_notice_claim', { p_limit: o.claimBatch })
    if (error) throw new Error('doc201_promise_notice_claim failed')
    const rows = (Array.isArray(data) ? data : []) as ClaimRow[]
    if (rows.length === 0) return
    res.claimed += rows.length

    const ctx = new Map<number, ContextRow>()
    const { data: cd, error: cErr } = await sb.rpc('doc201_promise_notice_context', { p_ids: rows.map((r) => r.id), p_today: today })
    if (cErr) {
      // Without the facts nothing can be worded: leave the claims to expire (reclaimed within the attempt limit) and report degraded.
      console.error('[doc201-promise-sweep] context read failed', { code: 'context_read', count: rows.length })
      res.errors += rows.length
      continue
    }
    for (const c of (Array.isArray(cd) ? cd : []) as ContextRow[]) ctx.set(c.id, c)

    const policies = new Map<string, KindPolicy>()
    const optedOut = new Map<string, Set<string>>()
    for (const kind of new Set(rows.map((r) => r.kind))) {
      optedOut.set(kind, await optedOutSet(sb, rows.filter((r) => r.kind === kind).map((r) => r.recipient_user_id), promiseNoticeKey(kind)))
    }
    for (const r of rows) {
      const src = promiseNoticeSource(r.recipient_role)
      const k = `${src}:${r.kind}`
      if (!policies.has(k)) policies.set(k, await kindPolicy(src, promiseNoticeKey(r.kind)))
    }

    for (const row of rows) {
      try {
        const out = await deliverOne(
          sb, row, ctx.get(row.id), today, policies.get(`${promiseNoticeSource(row.recipient_role)}:${row.kind}`)!,
          optedOut.get(row.kind)?.has(row.recipient_user_id) === true, o.send, o.appUrl,
        )
        if (out === 'inAppSent') res.inAppSent++
        else if (out === 'emailSent') res.emailSent++
        else if (out === 'emailRetry') res.emailRetry++
        else if (out === 'optOut') res.suppressedOptOut++
        else if (out === 'registryOff') res.suppressedRegistryOff++
        else if (out === 'emailSuppressed') res.suppressedEmail++
        else if (out === 'rpcSuppressed') res.suppressedByRpc++
        else if (out === 'stale') res.staleClaims++
      } catch (e) {
        // Leave the row 'sending': the lease expires and it is reclaimed (the third expired attempt fails it with lease_expired).
        res.errors++
        console.error('[doc201-promise-sweep] notice delivery failed', { noticeId: row.id, kind: row.kind, error: e })
      }
    }
    if (rows.length < o.claimBatch) return
  }
}

export async function runDoc201PromiseSweep(sb: AdminClient, opts: PromiseSweepOptions = {}): Promise<PromiseSweepResult> {
  const today = opts.today ?? todayPHT()
  const res = emptyPromiseSweepResult()
  await enqueueStep(sb, today, opts.enqueueChunk ?? 500, res)
  await deliverStep(sb, today, {
    claimBatch: opts.claimBatch ?? 100,
    maxBatches: opts.maxBatches ?? 30,
    deadlineMs: opts.deadlineMs ?? Date.now() + DEFAULT_BUDGET_MS,
    send: opts.send ?? sendEmail,
    appUrl: opts.appUrl !== undefined ? opts.appUrl : (process.env.NEXT_PUBLIC_APP_URL ?? null),
  }, res)
  return res
}
