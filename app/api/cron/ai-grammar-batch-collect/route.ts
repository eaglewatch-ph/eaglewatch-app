// app/api/cron/ai-grammar-batch-collect/route.ts
//
// Overnight pre-generation, collection + reconciliation (spec §17.4.3), every
// 30 minutes. Claims a batch before touching it (so two overlapping
// invocations never both finalise the same run); retrieves; ended -> streams
// results, inserts checks, finalises each still-pending run at 50% cost; not
// ended -> back to 'submitted'. Separately reconciles stale 'preparing' rows
// (release only if create was never attempted) and 'unknown' rows (adopt via
// a batches.list lookup matched on request_count; never auto-release money
// for one that DID attempt create — that needs the audited super-admin
// action, Task B17).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { aiGrammarBatchCollect } from '@/lib/cron-health/registry'
import { detectFactDrift } from '@/lib/ai-grammar/fact-drift'
import { textHash } from '@/lib/ai-grammar/hash'
import { validateModelOutput } from '@/lib/ai-grammar/prompt'
import { classifyStopReason, classifyBatchError } from '@/lib/ai-grammar/claude'
import { allClients, apiKeyIdFor, apiKeyIdForSlot, clientFor, clientForSlot, otherApiKeyIdFor, otherClientFor, poolEnabled, type ApiKeyId } from '@/lib/ai-grammar/keys'
import { isGrammarKind, type GrammarKind } from '@/lib/ai-grammar/kinds'
import { finalizeRun, insertChecks } from '@/lib/ai-grammar/store'
import { evaluateBudgetAlerts } from '@/lib/ai-grammar/budget'
import { grammarConfigured } from '@/lib/ai-grammar/settings'
import type { NarrativeField, ReportKind } from '@/lib/reports/narrative-fields'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const LEASE_JOB = 'batch_collect'
const LEASE_MINUTES = 10
const CLAIM_STALE_MS = 15 * 60_000
const PREPARING_STALE_MS = 10 * 60_000
const LOOKUP_FAILURE_RELEASE_DAYS = 7
const UNKNOWN_SURFACE_HOURS = 48
/** P1-6: the window (relative to OUR batch row's created_at) an Anthropic
 *  batch must have been created in to be considered a reconciliation
 *  candidate — narrow enough that two same-sized batches from unrelated
 *  submit runs (hours apart) are never confused, wide enough to cover
 *  clock skew plus the time between "insert the batches row" and "call
 *  create" in the submit route. */
const RECONCILE_WINDOW_BEFORE_MS = 5 * 60_000
const RECONCILE_WINDOW_AFTER_MS = 30 * 60_000
/** ~500 runs are finalised per pass: evaluate budget alerts ONCE after the
 *  pass (below), never inside every finalizeRun. */
const FINALIZE_OPTS = { skipAlerts: true } as const

type AnthropicLike = ReturnType<typeof clientFor>

/** The batch's kind, from any one of its runs (every batch is single-kind).
 *  Falls back to 'ci' (the main key) when the lookup fails or finds nothing;
 *  retrieveBatch's 404/403 retry then still finds a batch in the other account. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function batchKindOf(sb: any, batchId: string): Promise<GrammarKind> {
  const { data, error } = await sb.from('ai_grammar_runs').select('kind').eq('batch_id', batchId).limit(1).maybeSingle()
  if (error) console.error('[ai-grammar-batch-collect] batch kind lookup failed', { batchId, error })
  return isGrammarKind(data?.kind) ? data.kind : 'ci'
}

/** Retrieve with the batch kind's client. TRANSITION SAFETY: a batch created
 *  before a key change lives in the OTHER account (Anthropic answers 404, or
 *  403 permission_error, for another account's batch id), so on either retry once with
 *  the other client (when a distinct one is configured) and hand back whichever
 *  client found it — `.results` must use the same one. Anything else (or a
 *  second failure) throws, into the existing lookup-failure path. */
async function retrieveBatch(kind: GrammarKind, batchId: string, keySlot: 1 | 2 | null = null) {
  // Key pool (plan Task 17): a batch is collected with the key that created it (its slot is on the batch row). The other
  // account is still tried on 404/403, as below.
  if (keySlot !== null && poolEnabled()) {
    const own = clientForSlot(keySlot)
    const otherSlot = keySlot === 1 ? 2 : 1
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { retrieved: await (own as any).messages.batches.retrieve(batchId), client: own, apiKey: apiKeyIdForSlot(keySlot) }
    } catch (e) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const status = (e as any)?.status
      if (status !== 404 && status !== 403) throw e
      const other = clientForSlot(otherSlot)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { retrieved: await (other as any).messages.batches.retrieve(batchId), client: other, apiKey: apiKeyIdForSlot(otherSlot) }
    }
  }
  const primary = clientFor(kind)
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { retrieved: await (primary as any).messages.batches.retrieve(batchId), client: primary, apiKey: apiKeyIdFor(kind) }
  } catch (e) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const status = (e as any)?.status
    if (status !== 404 && status !== 403) throw e
    const other = otherClientFor(kind)
    if (!other) throw e
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { retrieved: await (other as any).messages.batches.retrieve(batchId), client: other, apiKey: otherApiKeyIdFor(kind) }
  }
}

export const GET = withCronHealth(aiGrammarBatchCollect, async (sb) => {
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
    const readErrors: string[] = []
    let ended = 0, stillRunning = 0, lookupFailures = 0, reconciledPreparing = 0, reconciledUnknown = 0, processingFailures = 0, failBatchErrors = 0

    const nowIso = new Date().toISOString()
    const staleClaimIso = new Date(Date.now() - CLAIM_STALE_MS).toISOString()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: toProcess, error: toProcessErr } = await (sb as any).from('ai_grammar_batches')
      // key_slot only exists once the key-slot migration is applied; it is read only with a second key set.
      .select(poolEnabled() ? 'id, anthropic_batch_id, status, claimed_at, lookup_failures, created_at, key_slot' : 'id, anthropic_batch_id, status, claimed_at, lookup_failures, created_at')
      .in('status', ['submitted', 'collecting'])
    // A failed read is NOT "nothing to do" — report it (degraded) and still run
    // the reconciliation passes + the alert evaluation below.
    if (toProcessErr) { console.error('[ai-grammar-batch-collect] submitted/collecting read failed', { error: toProcessErr }); readErrors.push(`submitted/collecting read failed: ${toProcessErr.message}`) }

    for (const b of (toProcess ?? []) as { id: string; anthropic_batch_id: string | null; status: string; claimed_at: string | null; lookup_failures: number; created_at: string; key_slot?: number | null }[]) {
      if (b.status === 'collecting' && b.claimed_at && b.claimed_at >= staleClaimIso) continue // another claimer holds it fresh

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: claimed } = await (sb as any).from('ai_grammar_batches')
        .update({ status: 'collecting', claimed_at: nowIso })
        .eq('id', b.id)
        .or(`status.eq.submitted,claimed_at.lt.${staleClaimIso}`)
        .select('id').maybeSingle()
      if (!claimed) continue

      if (!b.anthropic_batch_id) { await (sb as any).from('ai_grammar_batches').update({ status: 'submitted' }).eq('id', b.id); continue }

      // ai_grammar_batches has no kind column: a batch is single-kind, so any
      // one of its runs says which account's key created it. A failed or empty
      // lookup falls back to the main key (the 404/403 retry below covers the rest).
      const batchKind = await batchKindOf(sb, b.id)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let retrieved: any
      let client: AnthropicLike
      // The key whose account holds this batch (the one that found it): recorded on every run finalised below.
      let apiKey: ApiKeyId
      try {
        ;({ retrieved, client, apiKey } = await retrieveBatch(batchKind, b.anthropic_batch_id, b.key_slot === 1 || b.key_slot === 2 ? b.key_slot : null))
      } catch {
        // A retrieve failure is a LOOKUP FAILURE, not proof of non-billing —
        // the reservation stays; only 7 days of failures escalates to
        // 'unknown' for reconciliation + an ops alert (never a release here).
        lookupFailures++
        const failures = (b.lookup_failures ?? 0) + 1
        const sevenDaysOld = new Date(b.created_at).getTime() < Date.now() - LOOKUP_FAILURE_RELEASE_DAYS * 24 * 60 * 60_000
        await (sb as any).from('ai_grammar_batches').update({ lookup_failures: failures, status: sevenDaysOld ? 'unknown' : 'submitted' }).eq('id', b.id)
        continue
      }
      if (retrieved.processing_status !== 'ended') {
        await (sb as any).from('ai_grammar_batches').update({ status: 'submitted' }).eq('id', b.id)
        stillRunning++
        continue
      }

      // P1-5: finalization failures must NOT let the batch be marked 'ended'
      // — 'ended' is excluded from the `toProcess` query above, so marking it
      // anyway would permanently strand any result this run failed to
      // process. Track failures (including the results stream itself
      // throwing mid-iteration) and only mark 'ended' when every item that
      // was seen was fully processed; otherwise leave it 'collecting' so the
      // CLAIM_STALE_MS window lets a later run retry it (finalizeRun only
      // touches outcome='pending' rows and insertChecks is dedup-on-conflict,
      // so reprocessing is safe).
      let resultProcessingFailed = false
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const results = await (client as any).messages.batches.results(b.anthropic_batch_id)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for await (const item of results as AsyncIterable<any>) {
          try {
            const runId = item.custom_id as string
            // Recheck finding 2: a lookup ERROR is not the same thing as "no
            // row found" — `{ data: null, error: null }` is a genuinely
            // foreign custom_id (silently ignored below, never trusted), but
            // `{ data: null, error: {...} }` is a resolved Supabase failure
            // (supabase-js returns errors, it does not throw — CLAUDE.md)
            // that must be treated as a processing failure, not confused
            // with "not ours".
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { data: run, error: runLookupErr } = await (sb as any).from('ai_grammar_runs').select('id, report_id, kind, model, sent_texts').eq('id', runId).eq('batch_id', b.id).maybeSingle()
            if (runLookupErr) throw new Error(`run lookup failed for ${runId}: ${runLookupErr.message}`)
            if (!run) continue // a foreign custom_id (should never happen — every id we submitted is ours) is silently ignored, not trusted

            const result = item.result
            if (result.type === 'succeeded') {
              const msg = result.message
              const usage = {
                input: msg.usage?.input_tokens ?? 0, output: msg.usage?.output_tokens ?? 0,
                cacheWrite: msg.usage?.cache_creation_input_tokens ?? 0, cacheRead: msg.usage?.cache_read_input_tokens ?? 0,
              }
              // P2-16: a `succeeded` envelope wraps a real `message`, whose OWN
              // `stop_reason` can be `refusal` or `max_tokens` — reuse the
              // SAME classifier the live transport uses (lib/ai-grammar/claude.ts)
              // before ever attempting to parse/validate JSON, so a batch
              // refusal is never miscategorised as generic invalid output and
              // a truncated response is never accepted as complete. Usage is
              // still recorded either way — it WAS billed.
              const abnormal = classifyStopReason(msg.stop_reason ?? null, msg.stop_details?.category ?? null)
              if (abnormal) {
                await finalizeRun(run.id, run.model, { outcome: abnormal.outcome, errorCode: abnormal.errorCode, usage, latencyMs: 0, batch: true, apiKey }, FINALIZE_OPTS)
              } else {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const text = ((msg.content ?? []) as any[]).filter((c) => c.type === 'text').map((c) => c.text).join('')
                let parsed: unknown = null
                try { parsed = JSON.parse(text) } catch { /* validateModelOutput below rejects a null parse the same as a shape mismatch */ }
                const v = validateModelOutput(run.kind as ReportKind, run.sent_texts as Partial<Record<NarrativeField, string>>, parsed)
                if (v.ok) {
                  await insertChecks(Object.entries(v.fields).map(([field, val]) => {
                    const original = (run.sent_texts as Record<string, string>)[field]
                    return {
                      kind: run.kind, stage: 'review' as const, report_id: run.report_id, report_ref: null, filing_token: null, row_key: null,
                      field, source_hash: textHash(original), original_text: original, suggested_text: val!.text,
                      drift_flags: detectFactDrift(original, val!.text).flags, categories: val!.categories, run_id: run.id,
                    }
                  }))
                  await finalizeRun(run.id, run.model, { outcome: 'ok', errorCode: null, usage, latencyMs: 0, batch: true, apiKey }, FINALIZE_OPTS)
                } else {
                  await finalizeRun(run.id, run.model, { outcome: 'error', errorCode: `invalid_output:${v.reason}`, usage, latencyMs: 0, batch: true, apiKey }, FINALIZE_OPTS)
                }
              }
            } else if (result.type === 'errored') {
              // Recheck finding 3: an `errored` batch result carries its OWN
              // error envelope, exactly like a live call's thrown error — it
              // is NOT automatically "confirmed non-billed" just because it
              // has no usage. classifyBatchError applies the SAME
              // billing-certainty contract callModelRaw uses (contract-v2
              // #1): 'none' only for the documented pre-generation error
              // types, 'uncertain' (estimate kept) for everything else,
              // including an unrecognised or internal provider error.
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const errType = (result.error as { error?: { type?: string } } | undefined)?.error?.type ?? null
              const billing = classifyBatchError(errType)
              await finalizeRun(run.id, run.model, {
                outcome: 'error', errorCode: `batch_errored:${errType ?? 'unknown'}`, usage: null, latencyMs: 0, batch: true, apiKey,
                costUncertain: billing === 'uncertain',
              }, FINALIZE_OPTS)
            } else if (result.type === 'expired' || result.type === 'canceled') {
              // Not billed — zero cost, not "uncertain". Recheck finding 2:
              // this direct update's error MUST be checked — a resolved
              // `{ error }` here is silent data loss (the run stays
              // 'pending' forever, looking un-collected) if ignored.
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const { error: expiredErr } = await (sb as any).from('ai_grammar_runs').update({ outcome: 'error', error_code: result.type, cost_usd: 0, api_key: apiKey }).eq('id', run.id).eq('outcome', 'pending')
              if (expiredErr) throw new Error(`failed to record ${result.type} for run ${run.id}: ${expiredErr.message}`)
            } else {
              // The SDK's MessageBatchResult union is exactly succeeded |
              // errored | canceled | expired (all handled above; a model
              // refusal arrives as a `succeeded` message with
              // stop_reason 'refusal'). Anything else is a provider contract
              // change — a processing failure, never a silent drop that would
              // leave the run pending behind an 'ended' batch.
              throw new Error(`unrecognised batch result type ${String(result?.type)} for run ${run.id}`)
            }
          } catch (e) {
            console.error('[ai-grammar-batch-collect] failed to process one result', { batchId: b.id, customId: item?.custom_id, error: e })
            resultProcessingFailed = true
          }
        }
      } catch (e) {
        console.error('[ai-grammar-batch-collect] results stream failed partway through', { batchId: b.id, error: e })
        resultProcessingFailed = true
      }
      // Adoption note: an adopted batch that is still processing simply waits
      // here — batches.results() throws until the batch has ended, which is a
      // results-stream failure above (left 'collecting', retried after the
      // claim goes stale). Acceptable: adoption only re-attaches the id;
      // collection happens once the provider is done.
      if (resultProcessingFailed) {
        // Leave 'collecting' — do NOT mark 'ended'. `claimed_at` is already
        // fresh (set when this invocation claimed it), so it will not be
        // re-claimed until CLAIM_STALE_MS passes. Recheck finding 2: every
        // failure that reaches here (a lookup `.error`, a canceled/expired
        // update `.error`, or finalizeRun now throwing on `.error`) must
        // ALSO be visible to the cron-health wrapper's degraded reporting —
        // a silently-retrying batch is not the same as an "ok" run.
        processingFailures++
        continue
      }
      // A batch must NEVER become 'ended' with runs still 'pending': a
      // custom_id the provider never returned would keep its reservation (and
      // block its field) forever, since 'ended' batches are never revisited.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { count: pendingLeft, error: pendingErr } = await (sb as any).from('ai_grammar_runs')
        .select('id', { count: 'exact', head: true }).eq('batch_id', b.id).eq('outcome', 'pending')
      if (pendingErr) {
        console.error('[ai-grammar-batch-collect] pending head-count failed — leaving the batch collecting', { batchId: b.id, error: pendingErr })
        processingFailures++
        continue
      }
      if ((pendingLeft ?? 0) > 0) {
        // Record the key that found this batch on the still-pending rows FIRST: ai_grammar_end_batch
        // finalises them without a key, and they would otherwise be attributed by the legacy date/kind
        // guess forever. A failed write leaves the batch collecting (retried next pass), like endErr below.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error: keyErr } = await (sb as any).from('ai_grammar_runs').update({ api_key: apiKey }).eq('batch_id', b.id).eq('outcome', 'pending')
        if (keyErr) {
          console.error('[ai-grammar-batch-collect] could not record the API key on the leftover runs — leaving the batch collecting', { batchId: b.id, error: keyErr })
          processingFailures++
          continue
        }
        // Finalise the leftovers as failures and end the batch in ONE atomic RPC
        // (only a 'collecting' batch qualifies). They keep their reserved estimate
        // as cost (released_usd is 0); the field is re-requested by a later batch.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error: endErr } = await (sb as any).rpc('ai_grammar_end_batch', { p_batch_id: b.id, p_error_code: 'batch_result_missing' })
        if (endErr) {
          console.error('[ai-grammar-batch-collect] ai_grammar_end_batch failed — leaving the batch collecting', { batchId: b.id, error: endErr })
          processingFailures++
          continue
        }
        ended++
        continue
      }
      await (sb as any).from('ai_grammar_batches').update({ status: 'ended', ended_at: nowIso }).eq('id', b.id)
      ended++
    }

    // Reconcile stale 'preparing' — release ONLY if create was never
    // attempted; a stale ATTEMPTED row moves to 'unknown' for reconciliation
    // (Codex recheck finding 1), never a silent skip.
    const staleCreateIso = new Date(Date.now() - PREPARING_STALE_MS).toISOString()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: stalePreparing, error: stalePreparingErr } = await (sb as any).from('ai_grammar_batches')
      .select('id, create_attempted_at').eq('status', 'preparing').lt('created_at', staleCreateIso)
    if (stalePreparingErr) { console.error('[ai-grammar-batch-collect] stale-preparing read failed', { error: stalePreparingErr }); readErrors.push(`stale-preparing read failed: ${stalePreparingErr.message}`) }
    for (const b of (stalePreparing ?? []) as { id: string; create_attempted_at: string | null }[]) {
      if (!b.create_attempted_at) {
        // A genuine "never reached the create call" — safe to release
        // outright. Codex recheck 2 finding 1: this used to be a plain
        // array read followed by a per-run release loop, each individually
        // console.error'd, and only then a separate batch-status UPDATE —
        // three independently-failable steps with no way to retry a
        // partial failure, since a batch left 'failed' is never revisited.
        // `ai_grammar_fail_batch` does the run-release and the status flip
        // in one all-or-nothing RPC call instead.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error: failErr } = await (sb as any).rpc('ai_grammar_fail_batch', {
          p_batch_id: b.id, p_error: 'never reached the create call', p_error_code: 'batch_never_created',
        })
        if (failErr) {
          // Leave it 'preparing' (unchanged) — still past the stale window,
          // so the NEXT collect invocation (≤30 min later) retries the same
          // cleanup; report it via `degraded` rather than a silent drop.
          console.error('[ai-grammar-batch-collect] ai_grammar_fail_batch failed for a never-attempted preparing batch — left for a later pass', { batchId: b.id, error: failErr })
          failBatchErrors++
        } else {
          reconciledPreparing++
        }
        continue
      }
      // Recheck finding 1: an attempt WAS made (create_attempted_at set) but
      // the row is still stuck 'preparing' past PREPARING_STALE_MS with no
      // anthropic_batch_id — the submit route crashed, or lost the lease,
      // between recording that attempt and either calling `create` or
      // recording its result. request_count/first_custom_id are ALREADY
      // durable (the submit route's pre-create write, Task B15 Step 3), so
      // this row is now a genuine reconciliation candidate — move it to
      // 'unknown' so the SAME batches.list matching below (never a silent
      // release) can adopt it if the provider actually accepted it, exactly
      // like any other 'unknown' row. Money is never released here.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: toUnknownErr } = await (sb as any).from('ai_grammar_batches')
        .update({ status: 'unknown', error: 'stuck in preparing past the stale window after an attempted create' })
        .eq('id', b.id).eq('status', 'preparing')
      if (toUnknownErr) console.error('[ai-grammar-batch-collect] failed to move a stale attempted-preparing batch to unknown', { batchId: b.id, error: toUnknownErr })
      else reconciledPreparing++
    }

    // Reconcile 'unknown' (Codex P1-6): adopt only when a candidate matches
    // on ALL THREE of — a created_at TIME WINDOW relative to our own row
    // (never request_count alone: two unrelated batches CAN be the same
    // size), request_count, AND our first_custom_id actually appearing in
    // the candidate's OWN results. A count-only match (the original shape)
    // could confuse two same-sized batches or, worse, mark one 'ended' from
    // a lookup that never actually verified it was ours. NEVER release money
    // here even past UNKNOWN_SURFACE_HOURS — Settings (Task B17) surfaces the
    // count + $ with an audited super-admin release action
    // (`ai_grammar_release_unknown_batch`, this task's new migration).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: unknownBatchRows, error: unknownReadErr } = await (sb as any).from('ai_grammar_batches')
      .select('id, request_count, first_custom_id, created_at').eq('status', 'unknown')
    if (unknownReadErr) { console.error('[ai-grammar-batch-collect] unknown-batch read failed', { error: unknownReadErr }); readErrors.push(`unknown-batch read failed: ${unknownReadErr.message}`) }
    const unknownList = (unknownBatchRows ?? []) as { id: string; request_count: number; first_custom_id: string | null; created_at: string }[]
    let unresolvedUnknownOver48h = 0

    if (unknownList.length > 0) {
      // Fetch every page ONCE per invocation and reuse it for every unknown
      // row. Verify against node_modules/@anthropic-ai/sdk's installed
      // types before shipping: the SDK's list() page commonly supports
      // `for await` auto-pagination (shown below); if the installed version
      // instead exposes `.hasNextPage()` / `.getNextPage()`, follow that
      // shape — either way, EVERY page must be consumed, not just the first.
      // The row has no recorded kind, so list EVERY configured account (the
      // main key and, when distinct, the UIR key) and verify identity below
      // through the candidate's own client — a first_custom_id (a run uuid)
      // can only appear in the account that really received our batch.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allListed: { batch: any; client: AnthropicLike }[] = []
      for (const listClient of allClients()) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for await (const batch of (listClient as any).messages.batches.list({ limit: 100 })) {
            allListed.push({ batch, client: listClient })
          }
        } catch (e) {
          console.error('[ai-grammar-batch-collect] batches.list failed during unknown-batch reconciliation', e)
        }
      }

      for (const b of unknownList) {
        const rowCreatedMs = new Date(b.created_at).getTime()
        const candidates = allListed.filter(({ batch: x }) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const createdMs = new Date((x as any).created_at).getTime()
          if (!(createdMs >= rowCreatedMs - RECONCILE_WINDOW_BEFORE_MS && createdMs <= rowCreatedMs + RECONCILE_WINDOW_AFTER_MS)) return false
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const counts = (x as any).request_counts ?? {}
          const total = (counts.processing ?? 0) + (counts.succeeded ?? 0) + (counts.errored ?? 0) + (counts.canceled ?? 0) + (counts.expired ?? 0)
          return total === b.request_count
        })

        let adopted = false
        for (const candidate of candidates) {
          if (!b.first_custom_id) break // nothing to verify identity against — never adopt on count alone
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const results = await (candidate.client as any).messages.batches.results(candidate.batch.id)
            let found = false
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            for await (const item of results as AsyncIterable<any>) {
              if (item.custom_id === b.first_custom_id) { found = true; break }
            }
            if (!found) continue
          } catch (e) {
            console.error('[ai-grammar-batch-collect] could not verify a reconciliation candidate', { batchId: b.id, candidateId: candidate.batch.id, error: e })
            continue
          }

          // Adopt → the NORMAL collection path (status 'submitted'), never
          // straight to 'ended' even if Anthropic already reports it ended:
          // this loop has already passed its 'submitted'/'collecting' pass
          // above, so the NEXT collect run (≤30 min later) processes its
          // results through the ordinary claim → retrieve → results path.
          // P1-7: `.eq('status', 'unknown')` is the SAME eligibility guard
          // `ai_grammar_release_unknown_batch` locks its UPDATE on — a single
          // atomic UPDATE's WHERE clause IS the row lock (Postgres serializes
          // any concurrent writer against the same row and re-evaluates the
          // WHERE against the committed result), so whichever of {this
          // adoption, a super-admin's release} commits first wins and the
          // other's WHERE then matches 0 rows. No explicit multi-statement
          // transaction is needed on either side for that guarantee to hold.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { data: adoptedRow, error: adoptErr } = await (sb as any).from('ai_grammar_batches')
            .update({ anthropic_batch_id: candidate.batch.id, status: 'submitted' })
            .eq('id', b.id).eq('status', 'unknown')
            .select('id').maybeSingle()
          if (adoptErr) console.error('[ai-grammar-batch-collect] adoption write failed', { batchId: b.id, error: adoptErr })
          if (adoptedRow) { reconciledUnknown++; adopted = true }
          break
        }

        if (!adopted && Date.now() - rowCreatedMs >= UNKNOWN_SURFACE_HOURS * 60 * 60_000) unresolvedUnknownOver48h++
      }
    }

    await evaluateBudgetAlerts()
    // Surface via the cron-health wrapper's `degraded` convention (never a
    // silent "ok") whenever real money is stuck unresolved past the
    // surface threshold, OR (Codex recheck finding 2) whenever this run
    // itself hit a required read/write failure while processing a batch's
    // results — both are cases where the batch stayed retryable rather than
    // silently vanishing, and both deserve to be visible, not just logged.
    const degradedReasons = [
      ...readErrors,
      processingFailures > 0 ? `${processingFailures} batch(es) hit a read/write failure while collecting results and were left 'collecting' for retry` : null,
      // Codex recheck 2 finding 1: an `ai_grammar_fail_batch` RPC failure
      // leaves a stale never-attempted 'preparing' batch's reservation
      // stranded for at least one more pass — visible, never a silent log.
      failBatchErrors > 0 ? `${failBatchErrors} stale batch(es) failed to release via ai_grammar_fail_batch and were left for a later pass` : null,
      unresolvedUnknownOver48h > 0 ? `${unresolvedUnknownOver48h} unknown batch(es) unresolved past ${UNKNOWN_SURFACE_HOURS}h — release from Settings after checking the Claude Console` : null,
    ].filter((x): x is string => !!x)
    return {
      ended, stillRunning, lookupFailures, reconciledPreparing, reconciledUnknown,
      ...(degradedReasons.length > 0 ? { degraded: true, degraded_detail: degradedReasons.join('; ') } : {}),
    }
  } finally {
    // Owner-scoped release: never clears a lease a later invocation now holds.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: releaseErr } = await (sb as any).from('ai_grammar_job_leases').update({ owner: null }).eq('job', LEASE_JOB).eq('owner', owner)
    if (releaseErr) console.error('[ai-grammar-batch-collect] lease release failed', { error: releaseErr })
  }
})
