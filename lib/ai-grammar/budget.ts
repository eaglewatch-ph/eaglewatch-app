// lib/ai-grammar/budget.ts
// Budget reservation + threshold-alert evaluation/delivery (spec §17.4.2).
// Server-only, service-role only.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail, emailDeliveryAvailable } from '@/lib/notifications/email'
// Codex recheck 2 finding 5: registry-driven audience resolution for the
// budget alert, instead of a hardcoded super-admin query.
import { planAudience } from '@/lib/notifications/audience'
import { resolveAudienceStrict } from '@/lib/notifications/resolve-audience'
import type { AudienceTarget } from '@/lib/notifications/registry-types'
import type { GrammarKind } from './kinds'
import { apiKeyIdForSlot, type ApiKeyId } from './keys'
import { slotCandidates, isKeySlotId, type KeySlotId } from './key-pool'
import { REVIEW_INFLIGHT_SECONDS } from './config'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => createAdminClient() as any

export type ReserveItem = {
  kind: GrammarKind
  reportId: string | null
  filingToken: string | null
  model: string
  fieldCount: number
  estimatedCostUsd: number
  sentTexts: Record<string, string>
  batchId?: string | null
  /** The Anthropic key this run will be billed to (ai_grammar_runs.api_key). Written right after the
   *  reservation (never sent to the reserve RPCs) so a pending run is attributed to the right account
   *  while it is in flight; callers pass apiKeyIdFor(kind). Omit only when unknown (the row stays NULL). */
  apiKey?: ApiKeyId
}

/** Writes the key onto freshly reserved runs: live items by run id, batch items by batch id (their
 *  pending rows share one key — up to 500 ids never go through `.in()`). The runs are already
 *  committed, so a failure here NEVER throws (the caller would lose its run ids and they would sit
 *  pending against the cap): it is logged, the row keeps NULL, and the metrics RPC falls back to its
 *  date/kind rule for it until finalizeRun / the batch collector writes the key. */
async function recordRunKeys(items: ReserveItem[], runIdAt: (i: number) => string | undefined): Promise<void> {
  const byKey = new Map<ApiKeyId, string[]>()
  const batches = new Map<string, ApiKeyId>()
  items.forEach((it, i) => {
    if (!it.apiKey) return
    if (it.batchId) { batches.set(it.batchId, it.apiKey); return }
    const id = runIdAt(i)
    if (id) byKey.set(it.apiKey, [...(byKey.get(it.apiKey) ?? []), id])
  })
  try {
    for (const [apiKey, ids] of byKey) {
      for (let at = 0; at < ids.length; at += 50) {
        const { error } = await db().from('ai_grammar_runs').update({ api_key: apiKey }).in('id', ids.slice(at, at + 50))
        if (error) console.error('[ai-grammar] could not record the API key on reserved runs', { error })
      }
    }
    for (const [batchId, apiKey] of batches) {
      const { error } = await db().from('ai_grammar_runs').update({ api_key: apiKey }).eq('batch_id', batchId).eq('outcome', 'pending')
      if (error) console.error('[ai-grammar] could not record the API key on a reserved batch', { batchId, error })
    }
  } catch (e) {
    console.error('[ai-grammar] recording the API key on reserved runs threw', e)
  }
}

/** The ONLY way a run row is created (spec §17.4.2). `stage` picks the
 *  threshold (filing pauses at 70% of the cap, review continues to 100%); a
 *  refused item raises that threshold's alert (see the floorPct call below).
 *  `opts.partial` = the overnight batch's admit-oldest-first mode; omitted
 *  (or false) = a live call's all-or-nothing admission. */
export async function reserveRuns(
  stage: 'review' | 'filing',
  actor: string | null,
  items: ReserveItem[],
  opts: { partial?: boolean; preferSlot?: KeySlotId | null } = {},
): Promise<{ status: 'reserved'; runIds: string[]; keySlot?: KeySlotId } | { status: 'paused' }> {
  if (items.length === 0) return { status: 'reserved', runIds: [] }
  const payload = items.map((it) => ({
    kind: it.kind, report_id: it.reportId, filing_token: it.filingToken, model: it.model,
    field_count: it.fieldCount, estimated_cost_usd: it.estimatedCostUsd, sent_texts: it.sentTexts,
    batch_id: it.batchId ?? null,
  }))
  // Key pool (plan Task 17): with a second key set, the slot is chosen INSIDE the budget lock by the slotted RPC and every
  // admitted run carries it. With one key the original RPC runs, byte for byte as before.
  const slots = await slotCandidates(opts.preferSlot)
  const { data, error } = slots.length > 0
    ? await db().rpc('ai_grammar_reserve_slotted', { p_stage: stage, p_actor: actor, p_items: payload, p_slots: slots, p_partial: !!opts.partial })
    : await db().rpc('ai_grammar_reserve', { p_stage: stage, p_actor: actor, p_items: payload, p_partial: !!opts.partial })
  if (error) throw new Error(`${slots.length > 0 ? 'ai_grammar_reserve_slotted' : 'ai_grammar_reserve'} failed: ${error.message}`)
  const rows = (data ?? []) as { idx: number; run_id: string; key_slot?: number | null }[]
  const runIdByIdx = new Map(rows.map((r) => [r.idx, r.run_id]))
  const slotOfRows = slots.length > 0 && isKeySlotId(Number(rows[0]?.key_slot)) ? (Number(rows[0].key_slot) as KeySlotId) : undefined
  // In pool mode the key a run bills is the one its slot maps to, whatever the caller guessed from the kind.
  const keyedItems = slotOfRows ? items.map((it) => ({ ...it, apiKey: apiKeyIdForSlot(slotOfRows) })) : items
  if (rows.length > 0) await recordRunKeys(keyedItems, (i) => runIdByIdx.get(i))
  // P2-14: reservation is one of the three required evaluation hooks (spec
  // §17.4.2 — "evaluated after every reservation, every finalisation and
  // every cap change"). Previously only the batch-collect cron called
  // evaluateBudgetAlerts(), so a live reviewer's reservations could cross a
  // threshold with no alert ever firing until the next 30-minute collect run.
  // The runs are already committed at this point: an alert failure must never
  // throw past here, or the caller loses the run ids and they sit pending
  // against the cap with nobody to finalise them.
  // A refusal (paused, or a partial batch that skipped items) stops spend just
  // SHORT of the threshold, so spend alone never reaches it: floor the pct at
  // the refusing threshold (70 filing / 100 review) so its alert still fires.
  const refused = rows.length < items.length
  await evaluateAlertsAfterReservation(refused ? { floorPct: stage === 'filing' ? 70 : 100 } : {})
  if (rows.length === 0) return { status: 'paused' }
  const runIds = items.map((_, i) => runIdByIdx.get(i)).filter((x): x is string => !!x)
  return { status: 'reserved', runIds, ...(slotOfRows ? { keySlot: slotOfRows } : {}) }
}

/** The budget-alert hook every reservation path runs once its run rows are
 *  committed (reserveRuns and reserveReviewRun share it). It NEVER throws: the
 *  runs already exist, so an alert failure must not cost the caller its run ids
 *  (they would sit pending against the cap with nobody to finalise them). */
async function evaluateAlertsAfterReservation(opts: { floorPct?: number }): Promise<void> {
  try {
    await evaluateBudgetAlerts(opts)
  } catch (e) {
    console.error('[ai-grammar] budget alert evaluation failed after a reservation', e)
  }
}

/** A LIVE reviewer's primary reservation for ONE report (3a, Codex #2): refuses
 *  to reserve while another live review run for the same report and the same
 *  texts is still in flight — ai_grammar_reserve_review takes the budget row
 *  lock first, so two concurrent callers cannot both see "nothing in flight" —
 *  and answers 'already_checked' when a sent field already has a published
 *  check (the caller classified stale facts: re-read, send only the rest).
 *  The fallback-model reservation still goes through reserveRuns; at that
 *  point the primary's run is still PENDING (the review claim lifecycle in
 *  review.ts finalizes nothing until the request's checks are published), so
 *  the fallback is admitted only if spend + the primary's estimate + its own
 *  estimate fit under the cap. */
export async function reserveReviewRun(
  actor: string,
  item: ReserveItem,
): Promise<{ status: 'reserved'; runId: string; keySlot?: KeySlotId } | { status: 'paused' } | { status: 'in_flight' } | { status: 'already_checked' }> {
  const payload = {
    kind: item.kind, report_id: item.reportId, filing_token: null, model: item.model,
    field_count: item.fieldCount, estimated_cost_usd: item.estimatedCostUsd, sent_texts: item.sentTexts,
    batch_id: null,
  }
  // Key pool (plan Task 17): see reserveRuns. Same answers, plus the slot the run was reserved on.
  const slots = await slotCandidates()
  const { data, error } = slots.length > 0
    ? await db().rpc('ai_grammar_reserve_review_slotted', { p_actor: actor, p_item: payload, p_slots: slots, p_inflight_seconds: REVIEW_INFLIGHT_SECONDS })
    : await db().rpc('ai_grammar_reserve_review', { p_actor: actor, p_item: payload, p_inflight_seconds: REVIEW_INFLIGHT_SECONDS })
  if (error) throw new Error(`${slots.length > 0 ? 'ai_grammar_reserve_review_slotted' : 'ai_grammar_reserve_review'} failed: ${error.message}`)
  const row = ((data ?? []) as { status: string; run_id: string | null; key_slot?: number | null }[])[0]
  const keySlot = slots.length > 0 && isKeySlotId(Number(row?.key_slot)) ? (Number(row?.key_slot) as KeySlotId) : undefined
  // Nothing was reserved: no alert hook is due (spec §17.4.2 hooks are per reservation).
  if (row?.status === 'in_flight') return { status: 'in_flight' }
  if (row?.status === 'already_checked') return { status: 'already_checked' }
  const reserved = row?.status === 'reserved' && !!row.run_id
  if (reserved) await recordRunKeys([keySlot ? { ...item, apiKey: apiKeyIdForSlot(keySlot) } : item], () => row.run_id as string)
  if (!reserved && row?.status !== 'paused') {
    throw new Error(`ai_grammar_reserve_review: unexpected result ${JSON.stringify(row ?? null)}`)
  }
  // Same hook + same never-throw rule as reserveRuns: the run is committed. A
  // pause floors the pct at 100 so the pause alert fires, as reserveRuns does.
  await evaluateAlertsAfterReservation(reserved ? {} : { floorPct: 100 })
  return reserved ? { status: 'reserved', runId: row.run_id as string, ...(keySlot ? { keySlot } : {}) } : { status: 'paused' }
}

const THRESHOLDS = [70, 80, 100] as const

/** Idempotent: safe to call after every reservation, every finalisation and
 *  every cap change (spec §17.4.2 — called directly from reserveRuns above,
 *  from store.ts's finalizeRun, and from settings.ts's setBudgetCap; the
 *  batch-collect cron also calls it once per run as a catch-all).
 *
 *  Two passes, deliberately separate (Codex recheck finding 5 + recheck 2
 *  finding 2): RECOVERY first — every existing `recipients_status='pending'`
 *  row, from ANY month, is retried unconditionally, because a crash or a
 *  race between "insert the parent" and "resolve + publish recipients"
 *  leaves a parent whose recipients query legitimately returns zero rows in
 *  either of two INDISTINGUISHABLE states — "genuinely resolved to an empty
 *  audience" (done, safe to deliver as zero-recipient) vs. "never resolved
 *  at all" (must retry, NOT deliver) — and that ambiguity does not go away
 *  just because the calendar month rolled over, spend dropped back below the
 *  row's own threshold, or the cap was raised. Then DISCOVERY — insert a
 *  fresh alert row for any threshold the CURRENT month's spend has newly
 *  crossed, and publish it immediately (a fresh insert's DB default is
 *  always 'pending', so there is nothing to re-read; a 23505 duplicate means
 *  the recovery pass above already handled it if it was still pending).
 *
 *  `opts.floorPct` raises the effective percentage (never lowers it): a
 *  refused reservation passes its refusing threshold so the pause alert fires
 *  even though admission keeps spend just under it. */
export async function evaluateBudgetAlerts(opts: { floorPct?: number } = {}): Promise<void> {
  // Codex recheck 2 finding 2: RECOVERY first, separate from DISCOVERY below.
  // The original shape only ever visited the CURRENT month's thresholds that
  // are STILL <= the current pct — so a parent stuck at
  // `recipients_status='pending'` (a crash between "insert the parent" and
  // "resolve + publish recipients") stopped being retried the moment any of
  // three things happened: the calendar rolled into a new month (the row's
  // `month` no longer matches `data.month`), spend dropped back below the
  // threshold (a void/refund/correction), or the cap was raised (same
  // effect on `pct`). None of those undo the fact that nobody was ever
  // notified — the row just silently stopped being looked at. Retrying
  // EVERY pending row, unconditionally, on every evaluation closes that gap
  // regardless of which of the three caused it.
  const { data: pendingRows, error: pendingErr } = await db().from('ai_grammar_budget_alerts')
    .select('month, threshold').eq('recipients_status', 'pending')
  if (pendingErr) {
    console.error('[ai-grammar] could not list pending budget alerts for retry', { error: pendingErr })
  } else {
    for (const p of (pendingRows ?? []) as { month: string; threshold: number }[]) {
      await resolveAndPublishRecipients(p.month, p.threshold)
    }
  }

  // Discovery: insert a new alert row for any threshold the CURRENT month's
  // spend has newly crossed, and publish it immediately (it cannot already
  // be one of the pending rows retried above — it did not exist until this
  // insert).
  const { data, error } = await db().rpc('ai_grammar_budget_state').maybeSingle()
  if (error || !data) { await deliverPendingAlerts(); return }
  const cap = Number(data.cap_usd)
  const spend = Number(data.spend_usd)
  const month = data.month as string
  const pct = Math.max(cap > 0 ? (spend / cap) * 100 : spend > 0 ? 100 : 0, opts.floorPct ?? 0)

  for (const threshold of THRESHOLDS) {
    if (pct < threshold) continue
    const { error: insErr } = await db().from('ai_grammar_budget_alerts').insert({ month, threshold })
    if (insErr && insErr.code === '23505') continue // already exists — the recovery pass above already retried it if it was still pending
    if (insErr) { console.error('[ai-grammar] budget alert insert failed', { error: insErr }); continue }
    await resolveAndPublishRecipients(month, threshold) // freshly inserted this call — DB default recipients_status is 'pending'
  }
  await deliverPendingAlerts()
}

/** Resolves this alert's audience via the notification registry (Codex
 *  recheck 2 finding 5 — source='admin', key='ai_grammar_budget', seeded by
 *  Task B3's migration with `audience = [{"t":"owner"}]`, i.e. super
 *  admins) and publishes it ATOMICALLY via `ai_grammar_alert_publish_recipients`
 *  (Task B3, Codex recheck findings 5 + recheck 2 finding 3): one SQL
 *  statement inserts every recipient row AND flips `recipients_status` to
 *  'ready', single-publisher-safe, so there is no window where one half of
 *  that pair is visible without the other, and no second publisher can ever
 *  install a different snapshot later.
 *
 *  Using the registry (rather than a hardcoded super-admin query, the
 *  original shape here) means a super admin can widen or change who gets
 *  notified from the existing notification Settings UI
 *  (`lib/notifications/registry-validate.ts`'s `RegistryPatch.audience`)
 *  without a code change — the SAME mechanism every other admin
 *  notification already uses.
 *
 *  Reads the registry row DIRECTLY and error-checked here, rather than
 *  through the shared, memoized `getNotificationMeta()`
 *  (lib/notifications/registry.ts) — that helper's own underlying query
 *  does `const { data } = await ...` with NO `.error` check, so a registry
 *  read failure there is indistinguishable from "this key was never seeded"
 *  and silently falls back to a default row. Reusing it here would
 *  reintroduce exactly the ambiguity this rewrite exists to remove, one
 *  layer up.
 *
 *  Resolves the registry's audience via `resolveAudienceStrict`
 *  (lib/notifications/resolve-audience.ts, Codex recheck 2 finding 5) rather
 *  than the shared `resolveAudience` — that helper fails OPEN to an empty
 *  array on ANY read error (the right default for its other, routinely
 *  re-evaluated callers), which is indistinguishable here from "nobody
 *  matched" and would publish (and then close as delivered) an alert that
 *  was never actually resolved. The strict variant instead returns
 *  `{ error }` on any read failure — this function leaves
 *  `recipients_status` at 'pending' and returns, so the NEXT evaluation
 *  retries (Codex recheck 2 finding 2's recovery pass, above) — and returns
 *  `{ emails }` — possibly empty — only once every read involved has
 *  genuinely succeeded; a genuinely empty result still publishes (ready,
 *  zero recipients) so `deliverPendingAlerts` can close it as delivered. */
const DEFAULT_BUDGET_ALERT_AUDIENCE: AudienceTarget[] = [{ t: 'owner' }]

async function resolveAndPublishRecipients(month: string, threshold: number): Promise<void> {
  const { data: registryRow, error: registryErr } = await db().from('notification_registry')
    .select('audience').eq('source', 'admin').eq('key', 'ai_grammar_budget').maybeSingle()
  if (registryErr) {
    console.error('[ai-grammar] could not read the budget-alert notification registry entry — leaving pending for retry', { error: registryErr })
    return
  }
  const audience = (registryRow?.audience as AudienceTarget[] | undefined) ?? DEFAULT_BUDGET_ALERT_AUDIENCE
  const plan = planAudience(audience)

  const resolved = await resolveAudienceStrict(plan)
  if ('error' in resolved) {
    console.error('[ai-grammar] could not resolve budget alert recipients — leaving pending for retry', resolved.error)
    return
  }
  const { error: pubErr } = await db().rpc('ai_grammar_alert_publish_recipients', { p_month: month, p_threshold: threshold, p_emails: resolved.emails })
  if (pubErr) { console.error('[ai-grammar] budget alert recipient publish failed — leaving pending for retry', { error: pubErr }); return }
  if (resolved.emails.length === 0) console.log(`[ai-grammar] budget alert ${month}/${threshold}% resolved to zero recipients — closing as delivered`)
}

const RECLAIM_AFTER_MS = 10 * 60 * 1000

/** Claim-then-deliver, called by every evaluator AND the 30-minute
 *  batch-collect cron (Task B15). Per-recipient retry: a failed send leaves
 *  ONLY that recipient undelivered; the parent gets delivered_at only once
 *  every recipient is delivered or exhausted (5 attempts). A crash between a
 *  successful send and marking that recipient delivered can repeat one email
 *  on the next attempt — accepted (it is a budget notice), noted in the
 *  rollout runbook (Task B19). */
export async function deliverPendingAlerts(): Promise<void> {
  // 2d: while the whole email channel is off (flag off, no provider key, or a
  // global pause) a pass would only burn every recipient's 5 attempts and then
  // close the alert with nobody told. Wait — the alert stays open and is
  // delivered on the first pass after email comes back.
  if (!(await emailDeliveryAvailable())) return
  const cutoffIso = new Date(Date.now() - RECLAIM_AFTER_MS).toISOString()
  // Codex recheck finding 5: only a 'ready' parent is eligible. A 'pending'
  // one (recipients never published, or a failed resolution awaiting retry)
  // must never be touched here — that is exactly the interleaving where a
  // delivery pass could close an alert before anyone was ever notified.
  //
  // Codex recheck 2 finding 4: this query NO LONGER filters on the PARENT's
  // own `attempts` column. `attempts` here only ever counted delivery
  // PASSES, not recipient outcomes — and if a pass was interrupted (a crash
  // mid-loop, or the final `markAlertDelivered` write below failing) after
  // incrementing it five times without ever fully closing the alert, a
  // `.lt('attempts', 5)` filter here would exclude the row from EVERY future
  // evaluation, permanently stranding it even though its recipients still
  // had retryable attempts left. Eligibility is now based purely on
  // recipient state (computed per-alert below), never this counter — it is
  // kept only as a diagnostic count of passes.
  const { data: alerts, error } = await db().from('ai_grammar_budget_alerts')
    .select('month, threshold, attempts')
    .eq('recipients_status', 'ready')
    .is('delivered_at', null)
  if (error || !alerts) return

  for (const alert of alerts as { month: string; threshold: number; attempts: number }[]) {
    // Claim by touching ONLY claimed_at — attempts is incremented separately,
    // below, and ONLY once the recipients read has actually succeeded
    // (Codex recheck finding 5: an infra failure reading recipients must
    // never consume one of the parent's 5 attempts, or five consecutive
    // outages alone — with not one real send attempted — would exhaust the
    // budget and strand the alert permanently undelivered).
    // Codex recheck 2 finding 4: `.error` checked on every delivery-state
    // write in this function, starting here — a resolved `{ error }` is not
    // the same as "another evaluator holds a fresh claim" (`!claimed`), and
    // conflating them would silently skip a claimable alert forever.
    const { data: claimed, error: claimErr } = await db().from('ai_grammar_budget_alerts')
      .update({ claimed_at: new Date().toISOString() })
      .eq('month', alert.month).eq('threshold', alert.threshold)
      .or(`claimed_at.is.null,claimed_at.lt.${cutoffIso}`)
      .select('month, threshold')
      .maybeSingle()
    if (claimErr) { console.error('[ai-grammar] alert claim failed', { month: alert.month, threshold: alert.threshold, error: claimErr }); continue }
    if (!claimed) continue // another evaluator holds a fresh claim

    // P2-14 / recheck finding 5: a REAL read error must never be treated the
    // same as "zero recipients remaining" — the latter means done (mark
    // delivered); the former means we don't actually know, so retry on the
    // next call instead of prematurely (and permanently, since delivered_at
    // is terminal) closing an alert nobody was actually notified about. It
    // also must not count as an attempt — see the claim comment above.
    const { data: recipients, error: recErr } = await db().from('ai_grammar_budget_alert_recipients')
      .select('email, attempts')
      .eq('month', alert.month).eq('threshold', alert.threshold)
      .is('delivered_at', null).lt('attempts', 5)
    if (recErr) { console.error('[ai-grammar] recipient read failed — NOT marking delivered, NOT counted as an attempt', { error: recErr }); continue }

    const { error: attemptsErr } = await db().from('ai_grammar_budget_alerts')
      .update({ attempts: alert.attempts + 1 })
      .eq('month', alert.month).eq('threshold', alert.threshold)
    if (attemptsErr) console.error('[ai-grammar] could not record a delivery-pass attempt (diagnostic only — never blocks delivery)', { month: alert.month, threshold: alert.threshold, error: attemptsErr })

    if (!recipients || recipients.length === 0) {
      // Codex recheck 2 finding 4: this now covers BOTH "genuinely resolved
      // to zero recipients" AND "every recipient is either delivered or
      // individually exhausted (attempts>=5)" — the correct close condition
      // either way, and (per the query above) it no longer depends on how
      // many delivery PASSES the parent itself has survived.
      console.log(`[ai-grammar] budget alert ${alert.month}/${alert.threshold}% has no retryable recipients left — closing as delivered`)
      const { error: markErr } = await markAlertDelivered(alert.month, alert.threshold)
      if (markErr) console.error('[ai-grammar] could not mark alert delivered — will retry on a later pass', { month: alert.month, threshold: alert.threshold, error: markErr })
      continue
    }

    // P2-14: track whether anything is STILL retryable after this round —
    // not a plain "did everything succeed" flag. A recipient whose attempts
    // just reached 5 on THIS send is now exhausted and must no longer block
    // closing the parent, even within the same call (not just "eventually,
    // on some later call once the query stops returning it").
    let anyStillRetryable = false
    for (const r of recipients as { email: string; attempts: number }[]) {
      const attemptsAfter = r.attempts + 1
      const { error: attErr } = await db().from('ai_grammar_budget_alert_recipients')
        .update({ attempts: attemptsAfter })
        .eq('month', alert.month).eq('threshold', alert.threshold).eq('email', r.email)
      if (attErr) console.error('[ai-grammar] could not record a recipient attempt', { month: alert.month, threshold: alert.threshold, error: attErr })
      const res = await sendEmail({
        to: r.email,
        subject: `[AI grammar] budget at ${alert.threshold}% for ${alert.month}`,
        html: budgetAlertHtml(alert.month, alert.threshold),
        log: { source: 'admin', kind: 'ai_grammar_budget' },
      })
      if (!res.ok && res.suppressed === 'paused') {
        // Email was paused AFTER the channel check above (mid-pass): a deliberate
        // drop, not a failed try. Refund this recipient's attempt, release the claim
        // and stop the pass — the alert stays open and the first pass after email
        // comes back delivers it (same rule as the channel check, one send later).
        const { error: refundErr } = await db().from('ai_grammar_budget_alert_recipients')
          .update({ attempts: attemptsAfter - 1 })
          .eq('month', alert.month).eq('threshold', alert.threshold).eq('email', r.email)
        if (refundErr) console.error('[ai-grammar] could not refund a paused recipient attempt', { month: alert.month, threshold: alert.threshold, error: refundErr })
        const { error: releaseErr } = await db().from('ai_grammar_budget_alerts')
          .update({ claimed_at: null })
          .eq('month', alert.month).eq('threshold', alert.threshold)
        if (releaseErr) console.error('[ai-grammar] could not release a paused alert claim (it frees itself after the reclaim window)', { month: alert.month, threshold: alert.threshold, error: releaseErr })
        return
      }
      if (res.ok) {
        const { error: delErr } = await db().from('ai_grammar_budget_alert_recipients')
          .update({ delivered_at: new Date().toISOString() })
          .eq('month', alert.month).eq('threshold', alert.threshold).eq('email', r.email)
        if (delErr) {
          // The email WAS sent — but we failed to record it. Treat as still
          // retryable so a later pass re-checks (and, worst case, resends —
          // accepted, same rationale as the existing crash-window note
          // above) rather than silently losing the delivery record.
          console.error('[ai-grammar] sent but failed to record delivered_at for a recipient', { month: alert.month, threshold: alert.threshold, error: delErr })
          anyStillRetryable = true
        }
      } else {
        const { error: lastErrWriteErr } = await db().from('ai_grammar_budget_alert_recipients')
          .update({ last_error: ('error' in res && res.error) || 'send failed' })
          .eq('month', alert.month).eq('threshold', alert.threshold).eq('email', r.email)
        if (lastErrWriteErr) console.error('[ai-grammar] could not record a recipient send failure', { month: alert.month, threshold: alert.threshold, error: lastErrWriteErr })
        if (attemptsAfter < 5) anyStillRetryable = true // exhausted (>=5) recipients no longer hold the parent open
      }
    }
    if (!anyStillRetryable) {
      const { error: markErr } = await markAlertDelivered(alert.month, alert.threshold)
      if (markErr) console.error('[ai-grammar] could not mark alert delivered — will retry on a later pass', { month: alert.month, threshold: alert.threshold, error: markErr })
    }
  }
}

async function markAlertDelivered(month: string, threshold: number): Promise<{ error: { message: string } | null }> {
  const { error } = await db().from('ai_grammar_budget_alerts').update({ delivered_at: new Date().toISOString() }).eq('month', month).eq('threshold', threshold)
  return { error }
}

function budgetAlertHtml(month: string, threshold: number): string {
  const msg =
    threshold >= 100
      ? 'Every AI grammar check is now PAUSED until the 1st of next month (PHT). Approving, editing and rejecting already-cached suggestions still works.'
      : threshold >= 80
        ? 'The AI grammar check is close to its monthly cap.'
        : 'Filing-time AI grammar checks are now paused; review checks continue to 100%.'
  return `<p>AI grammar spend for <strong>${month}</strong> has reached <strong>${threshold}%</strong> of the monthly cap.</p><p>${msg}</p>`
}
