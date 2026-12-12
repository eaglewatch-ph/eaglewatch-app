// app/api/cron/ai-grammar-batch-submit/route.ts
//
// Overnight pre-generation, intent-first (spec §17.4.3). For each REVIEW kind
// whose switch is 'on' (Everyone — never 'pilot'): candidates -> group by
// report -> insert a batches row (status 'preparing') -> reserve through
// ai_grammar_reserve (partial admission, oldest-first) -> ONE
// messages.batches.create call for every ADMITTED run -> store the
// Anthropic batch id or release/mark-unknown on failure.
//
// Bearer auth, admin-client guard, heartbeat and run-outcome recording live
// in withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { aiGrammarBatchSubmit } from '@/lib/cron-health/registry'
import { GRAMMAR_EFFORT, GRAMMAR_MAX_TOKENS, GRAMMAR_MODELS, estimateRequestCostUsd } from '@/lib/ai-grammar/config'
import { REVIEW_KINDS } from '@/lib/ai-grammar/kinds'
import { SYSTEM_PROMPT, buildUserContent, outputSchema } from '@/lib/ai-grammar/prompt'
import { apiKeyIdFor, clientFor, clientForSlot } from '@/lib/ai-grammar/keys'
import { markSlotExhausted, slotFatalReasonOfError } from '@/lib/ai-grammar/key-pool'
import { reserveRuns } from '@/lib/ai-grammar/budget'
import { getGrammarModes, grammarConfigured } from '@/lib/ai-grammar/settings'
import type { NarrativeField } from '@/lib/reports/narrative-fields'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const LEASE_JOB = 'batch_submit'
const LEASE_MINUTES = 10
const MAX_CANDIDATES = 500
/** HTTP statuses that prove the provider did NOT accept the batch (the request
 *  was refused before any work was queued). Everything else — 408 timeout,
 *  409 conflict, other 4xx, every 5xx, no status at all — is AMBIGUOUS: the
 *  provider may have accepted it, so the reservation is kept (unknown). */
const CONFIRMED_REJECTION_STATUSES = new Set([400, 401, 403, 404, 413, 422, 429])

export const GET = withCronHealth(aiGrammarBatchSubmit, async (sb) => {
  // Not-configured gate (review requirement): BEFORE the lease, any budget
  // reservation, and — critically — before any Anthropic client is built
  // (`clientFor(kind)` below), which would otherwise get a possibly-undefined key.
  if (!grammarConfigured()) return { skipped: true, reason: 'not configured' }

  const owner = crypto.randomUUID()
  // LEASE ACQUIRE — a single UPDATE … RETURNING whose WHERE is exactly
  // `(owner is null or expires_at < now)`. That predicate is the one
  // scripts/test_ai_grammar_races.sh races 5 and 5b prove against real
  // concurrent sessions (5: a held lease blocks a second acquirer; 5b: an
  // expired lease is reacquired). Do NOT reshape it (e.g. read-then-write, or
  // drop the expiry arm) without re-proving those races.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: lease, error: leaseErr } = await (sb as any).from('ai_grammar_job_leases')
    .update({ owner, expires_at: new Date(Date.now() + LEASE_MINUTES * 60_000).toISOString() })
    .eq('job', LEASE_JOB)
    .or(`owner.is.null,expires_at.lt.${new Date().toISOString()}`)
    .select('job').maybeSingle()
  // supabase-js returns errors, it does not throw: a failed acquire is NOT
  // "lease held" — throw so the cron-health wrapper records a failed run.
  if (leaseErr) throw new Error(`lease acquire failed: ${leaseErr.message}`)
  if (!lease) return { skipped: true, reason: 'lease held by another invocation' }

  try {
    const modes = await getGrammarModes()
    let submitted = 0, failedBatches = 0, unknownBatches = 0, budgetExhausted = 0

    // Key pool (plan Task 17): a kind whose batch create was refused for credit / billing / auth is queued once more; the
    // refusal took its slot out of rotation, so the second pass reserves and creates on the other account.
    const queue: (typeof REVIEW_KINDS)[number][] = [...REVIEW_KINDS]
    const retriedOnOtherSlot = new Set<string>()
    while (queue.length > 0) {
      const kind = queue.shift()!
      if (modes[`${kind}_review`] !== 'on') continue // Everyone only — pilot never batches
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: rows, error } = await (sb as any).rpc('ai_grammar_batch_candidates', { p_kind: kind, p_limit: MAX_CANDIDATES })
      if (error) { console.error('[ai-grammar-batch-submit] candidates failed', { kind, error }); continue }

      // P2-11: one row per REPORT (fields already bundled as jsonb by the
      // RPC) — never one row per field, which could exceed PostgREST's
      // 1,000-row cap and silently split a report's fields across the cut.
      const byReport = new Map<string, Partial<Record<NarrativeField, string>>>()
      for (const r of (rows ?? []) as { report_id: string; fields: Partial<Record<NarrativeField, string>> }[]) {
        byReport.set(r.report_id, r.fields)
      }
      if (byReport.size === 0) continue

      const model = GRAMMAR_MODELS[kind]
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: batchRow, error: batchErr } = await (sb as any).from('ai_grammar_batches')
        .insert({ status: 'preparing', request_count: byReport.size }).select('id').single()
      if (batchErr || !batchRow) { console.error('[ai-grammar-batch-submit] batch insert failed', { error: batchErr }); continue }
      const batchId = batchRow.id as string

      const items = [...byReport.entries()].map(([reportId, fields]) => {
        const sentChars = Object.values(fields).reduce((n, t) => n + (t?.length ?? 0), 0)
        return {
          kind, reportId, filingToken: null, model,
          fieldCount: Object.keys(fields).length,
          estimatedCostUsd: estimateRequestCostUsd(model, sentChars, { batch: true }),
          sentTexts: fields, batchId,
          // The key this batch is created with below (clientFor(kind) applies the same fallback); budget.ts
          // writes it onto the batch's run rows right after reserving, before the provider is called.
          apiKey: apiKeyIdFor(kind),
        }
      })
      const reserved = await reserveRuns('review', null, items, { partial: true })
      if (reserved.status === 'paused' || reserved.runIds.length === 0) {
        await (sb as any).from('ai_grammar_batches').update({ status: 'failed', error: 'budget exhausted before submission' }).eq('id', batchId)
        budgetExhausted++
        continue
      }

      // The slot the batch was reserved on (key pool on); null with one key. One batch = one key.
      const batchSlot = reserved.keySlot ?? null

      // Read the created runs BACK from the DB, keyed by BATCH ID — never
      // `.in('id', reserved.runIds)` (P2-11): up to 500 UUIDs in one `.in()`
      // can exceed Vercel's URL length and silently truncate, per CLAUDE.md's
      // "no 100+ UUIDs in .in()" rule. `batch_id` is a single equality filter
      // regardless of how many runs were admitted.
      // Codex recheck 2 finding 1: this read's `.error` was previously
      // ignored — a failed read silently fell through with `runRows`
      // `undefined` (`?? []` masks it as "zero pending runs"), which would
      // have called `create` with an EMPTY `requests` array while the
      // reservation still held its admitted runs. Check it: on error, leave
      // the batch 'preparing' with `create_attempted_at` still null (never
      // call the provider) — Step 4's stale-'preparing' reconciler already
      // handles that shape correctly as a true "never attempted" case.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: runRows, error: runRowsErr } = await (sb as any).from('ai_grammar_runs').select('id, sent_texts').eq('batch_id', batchId).eq('outcome', 'pending')
      if (runRowsErr) {
        console.error('[ai-grammar-batch-submit] could not read back the reserved runs — NOT calling the provider', { batchId, error: runRowsErr })
        continue // batch stays 'preparing', create_attempted_at still null: correctly reconciled later
      }
      const requests = ((runRows ?? []) as { id: string; sent_texts: Partial<Record<NarrativeField, string>> }[]).map((row) => ({
        custom_id: row.id,
        params: {
          model, max_tokens: GRAMMAR_MAX_TOKENS,
          system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: buildUserContent(kind, row.sent_texts) }],
          output_config: { effort: GRAMMAR_EFFORT, format: { type: 'json_schema', schema: outputSchema(kind) } },
        },
      }))

      // P1-5 / recheck finding 1: intent must be DURABLE before the provider
      // is called — and durable means the FULL batch identity, not just a
      // timestamp. `request_count` was set at INSERT time from
      // `byReport.size` (the CANDIDATE count, before reservation); partial
      // admission can admit FEWER than that, so the row's count would be
      // wrong the instant a reservation trims it. `first_custom_id` is the
      // ONLY thing the collect route's unknown-batch reconciliation can
      // verify identity against (Step 4 below) — if it is written only
      // AFTER `create` succeeds, a lost response or a crash between `create`
      // and that write leaves reconciliation with NOTHING to match on, so a
      // genuinely accepted batch can never be adopted back. Persist both,
      // alongside `create_attempted_at`, in ONE write, error-checked, before
      // the provider is ever called. If this write fails, do NOT call
      // `create` — the batch stays 'preparing' with `create_attempted_at`
      // still null, which Step 4's stale-'preparing' reconciler already
      // handles correctly (a true "never attempted" case).
      const { error: attemptErr } = await (sb as any).from('ai_grammar_batches')
        .update({
          create_attempted_at: new Date().toISOString(),
          request_count: requests.length,
          first_custom_id: requests[0]?.custom_id ?? null,
          // The collector retrieves the batch with this slot's key (it lives in that account).
          ...(batchSlot ? { key_slot: batchSlot } : {}),
        }).eq('id', batchId)
      if (attemptErr) {
        console.error('[ai-grammar-batch-submit] could not record the pre-create batch identity — NOT calling the provider', { batchId, error: attemptErr })
        continue // batch stays 'preparing', create_attempted_at still null: correctly reconciled later
      }

      // Re-verify we still hold the lease right before the one irreversible
      // step — an earlier kind's provider call could have run long enough
      // for LEASE_MINUTES to lapse and a second invocation to start.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: stillOwned } = await (sb as any).from('ai_grammar_job_leases')
        .select('owner').eq('job', LEASE_JOB).eq('owner', owner).maybeSingle()
      if (!stillOwned) {
        // `create` was provably NEVER called on this path, so there is nothing
        // to reconcile: fail the batch and release its reservations NOW, in one
        // atomic RPC (same as a confirmed rejection), rather than parking real
        // money in 'unknown' until a 48h audited release.
        console.error('[ai-grammar-batch-submit] lost the lease before create — failing the batch (create never called)', { batchId })
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error: leaseFailErr } = await (sb as any).rpc('ai_grammar_fail_batch', {
          p_batch_id: batchId, p_error: 'lease lost before create call', p_error_code: 'batch_never_created',
        })
        if (leaseFailErr) {
          // Batch stays 'preparing' with create_attempted_at set: the collect
          // route's stale-preparing pass moves it to 'unknown' for
          // reconciliation — money is never silently lost.
          console.error('[ai-grammar-batch-submit] ai_grammar_fail_batch failed after a lost lease — left for the stale-preparing reconciler', { batchId, error: leaseFailErr })
        } else {
          failedBatches++
        }
        continue
      }

      try {
        // Codex recheck 2 finding 7a: `maxRetries: 0`. The Anthropic SDK
        // retries a transport-level failure (timeout, connection reset, a
        // 5xx) by default — but by the time this call is made, the batch's
        // FULL identity (request_count/first_custom_id) is already durable
        // (the write above, before this call). If the FIRST attempt's
        // response is lost after the provider already accepted the batch, an
        // SDK-level retry would submit the SAME `requests` a SECOND time as
        // a genuinely new (billable) batch, and this route would only ever
        // learn about the LAST attempt's id — silently doubling the spend
        // with no reconciliation path able to detect it (reconciliation
        // matches on `first_custom_id` appearing in a candidate's results,
        // which the duplicate would also satisfy). Disabling retries here
        // means a lost response surfaces as exactly ONE 'unknown' batch,
        // which the collect route's reconciliation (Task B15 Step 4) is
        // already built to resolve — never a silent double-submit.
        // Each kind bills ITS key's account (UIR may have a separate one).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const created = await ((batchSlot ? clientForSlot(batchSlot) : clientFor(kind)) as any).messages.batches.create({ requests }, { maxRetries: 0 })
        // request_count/first_custom_id are ALREADY durable (written above,
        // before this call) — this write only needs to record the provider's
        // own id and flip status.
        const { error: okErr } = await (sb as any).from('ai_grammar_batches').update({
          anthropic_batch_id: created.id, status: 'submitted', submitted_at: new Date().toISOString(),
        }).eq('id', batchId)
        if (okErr) {
          // The provider HAS the batch — we merely failed to record its id,
          // which is now indistinguishable from a crash right after create.
          // Mark 'unknown' (reservation kept) rather than silently losing
          // track of a real, billable batch.
          console.error('[ai-grammar-batch-submit] batch accepted but the id write failed', { batchId, error: okErr })
          await (sb as any).from('ai_grammar_batches').update({ status: 'unknown', error: `id write failed: ${okErr.message}` }).eq('id', batchId)
          unknownBatches++
        } else {
          submitted += requests.length
        }
      } catch (e) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const status = (e as any)?.status as number | undefined
        const confirmedRejection = typeof status === 'number' && CONFIRMED_REJECTION_STATUSES.has(status)
        if (confirmedRejection) {
          // Codex recheck 2 finding 1: this used to be a batch-status UPDATE
          // followed by a per-run release loop, each individually
          // console.error'd on failure — a failed release left the batch
          // 'failed' (terminal, never revisited) with its budget reservation
          // stranded forever, since nothing ever retries a 'failed' batch.
          // `ai_grammar_fail_batch` does both writes in one all-or-nothing
          // RPC call instead.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { error: failErr } = await (sb as any).rpc('ai_grammar_fail_batch', {
            p_batch_id: batchId, p_error: String((e as Error)?.message ?? e), p_error_code: `batch_create_${status}`,
          })
          if (failErr) {
            // Leave the batch in its PRIOR state (still 'preparing', as it
            // was before this call — `create` had not yet resolved) rather
            // than a partial failed/still-reserved mix. Step 4's
            // stale-'preparing' reconciliation pass will pick it up on a
            // later invocation and retry the cleanup.
            console.error('[ai-grammar-batch-submit] ai_grammar_fail_batch failed — leaving the batch for a later reconciliation pass to retry', { batchId, error: failErr })
          } else {
            failedBatches++
            // Key pool: the account behind this slot cannot pay (or its key is refused). Take it out of rotation, notify
            // admins once and try this kind again on the other account (the reservation was just released).
            const fatal = batchSlot ? slotFatalReasonOfError(e) : null
            if (batchSlot && fatal) {
              await markSlotExhausted(batchSlot, fatal)
              if (!retriedOnOtherSlot.has(kind)) { retriedOnOtherSlot.add(kind); queue.push(kind) }
            }
          }
        } else {
          // Timeout / network / 5xx / crash before the id is stored: the
          // reservation is KEPT — money is released only on proof of
          // non-submission (the collect job's reconciliation, Task B15 Step 4).
          const { error: unkErr } = await (sb as any).from('ai_grammar_batches').update({ status: 'unknown', error: String((e as Error)?.message ?? e) }).eq('id', batchId)
          if (unkErr) console.error('[ai-grammar-batch-submit] failed to record unknown status', { batchId, error: unkErr })
          unknownBatches++
        }
      }
    }
    return { submitted, failedBatches, unknownBatches, budgetExhausted }
  } finally {
    // Owner-scoped release: never clears a lease a later invocation now holds.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: releaseErr } = await (sb as any).from('ai_grammar_job_leases').update({ owner: null }).eq('job', LEASE_JOB).eq('owner', owner)
    if (releaseErr) console.error('[ai-grammar-batch-submit] lease release failed', { error: releaseErr })
  }
})
