// lib/ai-grammar/review.ts
// Builds the reviewer's view of one report (spec §4, §17.4.2). Callers pass
// an ALREADY-GATED context; this module never authorises. Reserves budget
// BEFORE calling the model — a paused reservation returns the normal view
// with cached suggestions intact and `paused: true`, sending nothing.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { GRAMMAR_FALLBACK_MODEL, GRAMMAR_MODELS, estimateRequestCostUsd } from './config'
import { reserveRuns, reserveReviewRun } from './budget'
import { callGrammarModel, callModelRaw, type CallDeps } from './claude'
import { apiKeyIdFor, type ApiKeyId } from './keys'
import { apiKeyIdOfSlot, callWithSlotFailover, type KeySlotId } from './key-pool'
import { detectFactDrift, type DriftFlag } from './fact-drift'
import { textHash } from './hash'
import { budgetResumeDate } from './budget-resume'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { classifyFields, isCheckable, type FieldState } from './select-fields'
import { fetchFieldFacts, finalizeRun, insertChecks, type FieldFactRequest, type ReportFacts } from './store'
import type { Category } from './categories'
import type { ReviewKind } from './kinds'
import {
  NARRATIVE_FIELD_LABELS, narrativeFieldsFor,
  type NarrativeField, type NarrativeValues,
} from '@/lib/reports/narrative-fields'

export type SuggestionItem = {
  checkId: string
  field: NarrativeField
  label: string
  original: string
  suggested: string
  categories: Category[]
  // contract-v2 #3: true when the writer chose "Keep mine" at filing — read from
  // ai_grammar_field_state's filing-decisions join (real since 2c).
  writerKept: boolean
  driftFlags: DriftFlag[]
  missingNumbers: string[]
  missingNames: string[]
}

export type GrammarReviewView =
  | { status: 'hidden' }
  | { status: 'not_configured' }
  | { status: 'ineligible' }
  | {
      status: 'error'; message: string
      /** The session ended (not a denial): the panel shows it, with Try again, only to a reviewer who already had access. */
      signedOut?: true
    }
  | {
      status: 'ready'; rev: number; current: NarrativeValues; items: SuggestionItem[]; checkedFields: number
      /** Checkable fields whose CURRENT text has no check yet (needs_check). Never
       *  "clean": a mutation response (allowModelCall:false), a paused budget, a
       *  missing key or a check still in flight all leave them unchecked. */
      uncheckedFields: number
      paused: boolean
      /** Only with `paused`: the PHT day (YYYY-MM-DD) the monthly budget resumes (1st of the next PHT month), computed
       *  here so the panel never reads a clock. Absent from an older reply: the panel then names no date. */
      pausedUntil?: string
      notConfigured?: boolean
      /** Another live review of this report + these texts is in flight; nothing
       *  was reserved. The panel polls (3a, Codex #2). */
      checking?: true
    }

export type ReviewContext = { kind: ReviewKind; id: string; userId: string; eligible: boolean }

export async function readCurrentNarrative(kind: ReviewKind, id: string): Promise<{ rev: number; current: NarrativeValues } | null> {
  return readCurrentNarrativeAs(await createClient(), kind, id)
}

/** The same read through an injected client (the McDo pre-send passes the service-role client; it has no user session). */
export async function readCurrentNarrativeAs(
  supabase: unknown, kind: ReviewKind, id: string,
): Promise<{ rev: number; current: NarrativeValues } | null> {
  const table = kind === 'ci' ? 'sa_critical_incidents' : 'guard_uirs'
  const cols = ['narrative_rev', ...narrativeFieldsFor(kind)].join(', ')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any).from(table).select(cols).eq('id', id).is('deleted_at', null).maybeSingle()
  if (!data) return null
  const current: NarrativeValues = {}
  for (const f of narrativeFieldsFor(kind)) current[f] = (data[f] as string | null) ?? null
  return { rev: Number(data.narrative_rev ?? 0), current }
}

export function factRequests(kind: ReviewKind, reportId: string, current: NarrativeValues): FieldFactRequest[] {
  const out: FieldFactRequest[] = []
  for (const f of narrativeFieldsFor(kind)) {
    const t = current[f]
    if (isCheckable(t)) out.push({ report_id: reportId, field: f, hash: textHash(t) })
  }
  return out
}

export async function loadFacts(kind: ReviewKind, id: string, current: NarrativeValues): Promise<ReportFacts> {
  return (await fetchFieldFacts(kind, factRequests(kind, id, current))).get(id) ?? {}
}

export function classifyForReport(kind: ReviewKind, current: NarrativeValues, facts: ReportFacts): FieldState[] {
  return classifyFields({ fields: narrativeFieldsFor(kind), current, facts, hash: textHash })
}

function toItems(states: FieldState[]): SuggestionItem[] {
  const items: SuggestionItem[] = []
  for (const s of states) {
    if (s.state !== 'pending') continue
    const d = detectFactDrift(s.check.original_text, s.check.suggested_text)
    items.push({
      checkId: s.check.id, field: s.field, label: NARRATIVE_FIELD_LABELS[s.field],
      original: s.check.original_text, suggested: s.check.suggested_text, categories: s.check.categories,
      writerKept: s.writerKept,
      driftFlags: d.flags, missingNumbers: d.missingNumbers, missingNames: d.missingNames,
    })
  }
  return items
}

type ModelResult = Awaited<ReturnType<typeof callGrammarModel>>
type RunFinal = Parameters<typeof finalizeRun>[2]
/** `failure` (the last model result's outcome + error code) is for non-panel callers; the panel only reads `message`. */
export type RunFailure = { outcome: 'error' | 'refused' | 'truncated'; errorCode: string }
export type RunOutcome = { ok: true } | { ok: false; message: string; failure?: RunFailure } | { paused: true } | { inFlight: true } | { alreadyChecked: true }

/** How a model call is recorded on its run — the mapping 2b's attempt() used. */
function finalOf(r: ModelResult, apiKey: ApiKeyId): RunFinal {
  return r.ok
    ? { outcome: 'ok', errorCode: null, usage: r.usage, latencyMs: r.latencyMs, apiKey }
    : {
        outcome: r.outcome, errorCode: r.errorCode, usage: r.usage, latencyMs: r.latencyMs, apiKey,
        // contract-v2 #1: NOT "only timeout/network preserve the estimate" —
        // that missed every unclassified live failure (api_500, unknown),
        // which then priced at $0 with no proof it was never billed. The
        // estimate is preserved whenever the failure is NOT proven non-billed
        // AND no usage came back to price it from instead. A refusal that
        // carried usage is priced from it by finalizeRun.
        costUncertain: r.billing === 'uncertain' && r.usage === null,
      }
}

/** The review CLAIM LIFECYCLE (3a, Codex recheck P1). A reserved live review run
 *  is this report's in-flight claim while its outcome is 'pending' —
 *  ai_grammar_reserve_review answers 'in_flight' to every other request
 *  meanwhile, and 'already_checked' once the checks exist. So NO run of this
 *  request is finalized until its checks are published (or it failed):
 *    reserve primary → call → [refused ⇒ reserve the fallback while the
 *    primary is STILL pending → call] → insertChecks → finalize every run.
 *  The finalize step is in `finally`: a throw anywhere still releases the
 *  claim (and prices what was spent).
 *
 *  Codex recheck finding 2 (2b): finalizeRun THROWS on a failed write instead of
 *  swallowing it. The loop below attempts every run, then rethrows the first
 *  failure; getGrammarReview's top-level try/catch turns it into the graceful
 *  `{ status: 'error', message: "Couldn't check grammar right now." }`. */
async function runModel(ctx: ReviewContext, input: Partial<Record<NarrativeField, string>>): Promise<RunOutcome> {
  return runModelCore(ctx, input, {})
}

/** Per-call limits for a non-panel caller (the McDo pre-send): the whole wall budget of one model call and the SDK retries. */
export type ModelRunOptions = Pick<CallDeps, 'timeoutMs' | 'maxRetries'>

/** The review lifecycle above for a caller with no user session: `ctx.userId` is the explicit actor (budget attribution) and
 *  Reservation, finalisation and check storage go through the service-role store modules, which take no injected client, so
 *  none is passed here (unlike readCurrentNarrativeAs). Key-slot failover, the refusal fallback and the
 *  finalise-in-finally behaviour are exactly the panel's. */
export async function runModelAs(
  ctx: ReviewContext, input: Partial<Record<NarrativeField, string>>, opts: ModelRunOptions = {},
): Promise<RunOutcome> {
  return runModelCore(ctx, input, opts)
}

async function runModelCore(ctx: ReviewContext, input: Partial<Record<NarrativeField, string>>, opts: ModelRunOptions): Promise<RunOutcome> {
  // Extra call limits only when the caller set them: the panel's call arguments stay exactly as they were.
  const extra: Pick<CallDeps, 'timeoutMs' | 'maxRetries'> = {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
  }
  const hasExtra = Object.keys(extra).length > 0
  const primary = GRAMMAR_MODELS[ctx.kind]
  const sentChars = Object.values(input).reduce((n, t) => n + (t?.length ?? 0), 0)
  const estimatedCostUsd = estimateRequestCostUsd(primary, sentChars)

  const reserved = await reserveReviewRun(ctx.userId, {
    kind: ctx.kind, reportId: ctx.id, filingToken: null, model: primary,
    fieldCount: Object.keys(input).length, estimatedCostUsd, sentTexts: input,
    // Recorded on the run right after it is reserved (budget.ts), so it is attributed while pending too.
    apiKey: apiKeyIdFor(ctx.kind),
  })
  if (reserved.status === 'paused') return { paused: true }
  if (reserved.status === 'in_flight') return { inFlight: true }
  if (reserved.status === 'already_checked') return { alreadyChecked: true }

  // Key pool (plan Task 17): the slot the run was reserved on; null with one key (then nothing below changes).
  let keySlot: KeySlotId | null = reserved.keySlot ?? null
  const toFinalize: { runId: string; model: string; final: RunFinal }[] = []
  const call = async (model: string, runId: string): Promise<ModelResult> => {
    // The key this call is made with (callGrammarModel picks the same one via clientFor, or the pool slot's client), recorded on the run.
    let apiKey = apiKeyIdOfSlot(keySlot) ?? apiKeyIdFor(ctx.kind)
    try {
      // A credit / billing / auth failure moves the run to the other slot and retries once there (key-pool.ts).
      const out = await callWithSlotFailover({
        runId, slot: keySlot,
        call: (client) => (
          client
            ? callGrammarModel(ctx.kind, model, input, { client, ...extra })
            : hasExtra ? callGrammarModel(ctx.kind, model, input, extra) : callGrammarModel(ctx.kind, model, input)
        ),
      })
      keySlot = out.slot
      apiKey = apiKeyIdOfSlot(keySlot) ?? apiKey
      const r = out.result
      toFinalize.push({ runId, model, final: finalOf(r, apiKey) })
      return r
    } catch (e) {
      // callGrammarModel returns its failures; an unexpected throw must still
      // release the claim — estimate kept, it may have been billed.
      toFinalize.push({ runId, model, final: { outcome: 'error', errorCode: 'unknown', usage: null, latencyMs: 0, costUncertain: true, apiKey } })
      throw e
    }
  }

  try {
    let r = await call(primary, reserved.runId)
    // P2-15: track the run id that actually PRODUCED `r` — a successful
    // fallback must never be attributed to the refused primary run, or
    // provenance is wrong (the check would appear to come from a model that
    // refused it).
    let producingRunId = reserved.runId
    if (!r.ok && r.outcome === 'refused' && primary !== GRAMMAR_FALLBACK_MODEL) {
      // The fallback is a SECOND model call with its OWN estimate (models are
      // priced differently, so reusing the primary's would under- or over-state
      // it). The primary is still 'pending' here, so the claim holds while the
      // fallback is reserved and called. A paused fallback means the primary's
      // refusal stands.
      const fallbackEstimatedCostUsd = estimateRequestCostUsd(GRAMMAR_FALLBACK_MODEL, sentChars)
      const fallbackItems = [{
        kind: ctx.kind, reportId: ctx.id, filingToken: null, model: GRAMMAR_FALLBACK_MODEL,
        fieldCount: Object.keys(input).length, estimatedCostUsd: fallbackEstimatedCostUsd, sentTexts: input,
        apiKey: apiKeyIdFor(ctx.kind),
      }]
      const fb = keySlot
        ? await reserveRuns('review', ctx.userId, fallbackItems, { preferSlot: keySlot })
        : await reserveRuns('review', ctx.userId, fallbackItems)
      if (fb.status === 'reserved') {
        if (fb.keySlot) keySlot = fb.keySlot
        r = await call(GRAMMAR_FALLBACK_MODEL, fb.runIds[0])
        producingRunId = fb.runIds[0]
      }
    }
    if (!r.ok) return { ok: false, message: "Couldn't check grammar right now.", failure: { outcome: r.outcome, errorCode: r.errorCode } }

    // Publish BEFORE any run of this claim stops being 'pending'.
    await insertChecks(Object.entries(r.fields).map(([field, v]) => {
      const original = input[field as NarrativeField]!
      return {
        kind: ctx.kind, stage: 'review' as const, report_id: ctx.id, report_ref: null, filing_token: null, row_key: null,
        field, source_hash: textHash(original), original_text: original, suggested_text: v!.text,
        drift_flags: detectFactDrift(original, v!.text).flags, categories: v!.categories,
        run_id: producingRunId,
      }
    }))
    return { ok: true }
  } finally {
    // Release the claim: finalize every reserved run (prices it; finalizeRun
    // evaluates budget alerts). Each is attempted even if another write fails;
    // the first failure is rethrown.
    let firstError: unknown = null
    for (const f of toFinalize) {
      try { await finalizeRun(f.runId, f.model, f.final) } catch (e) { if (firstError === null) firstError = e }
    }
    if (firstError !== null) throw firstError
  }
}

export type StructuredRunResult =
  | { status: 'ok'; text: string }
  | { status: 'paused' }
  | { status: 'failed'; outcome: 'error' | 'refused' | 'truncated'; errorCode: string }

/** ONE budgeted model call with the caller's own prompt and JSON schema (the McDo type suggestion). Same lifecycle as a review run
 *  — reserve (all-or-nothing, may answer paused), call on the reserved key slot with credit/auth failover, finalise in `finally`
 *  — but no checks are stored and there is no fallback model. The model text is returned for the caller to validate. */
export async function runStructuredModelAs(
  args: {
    actor: string | null; reportId: string; system: string; userContent: string; schema: object; sentTexts: Record<string, string>
    /** The reservation's estimate when the caller has fixed one (its own pre-check then tests the very same number); default: priced from `userContent`. */
    estimatedCostUsd?: number
  },
  opts: ModelRunOptions = {},
): Promise<StructuredRunResult> {
  const model = GRAMMAR_MODELS.uir
  const reserved = await reserveRuns('review', args.actor, [{
    kind: 'uir', reportId: args.reportId, filingToken: null, model, fieldCount: Object.keys(args.sentTexts).length,
    estimatedCostUsd: args.estimatedCostUsd ?? estimateRequestCostUsd(model, args.userContent.length), sentTexts: args.sentTexts,
    apiKey: apiKeyIdFor('uir'),
  }])
  if (reserved.status === 'paused') return { status: 'paused' }
  const runId = reserved.runIds[0]
  let keySlot: KeySlotId | null = reserved.keySlot ?? null
  let apiKey = apiKeyIdOfSlot(keySlot) ?? apiKeyIdFor('uir')
  let final: RunFinal = { outcome: 'error', errorCode: 'unknown', usage: null, latencyMs: 0, costUncertain: true, apiKey }
  try {
    const out = await callWithSlotFailover({
      runId, slot: keySlot,
      call: (client) => callModelRaw(
        { kind: 'uir', model, system: args.system, userContent: args.userContent, schema: args.schema },
        { ...(client ? { client } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}) },
      ),
    })
    keySlot = out.slot
    apiKey = apiKeyIdOfSlot(keySlot) ?? apiKey
    const r = out.result
    final = r.ok
      ? { outcome: 'ok', errorCode: null, usage: r.usage, latencyMs: r.latencyMs, apiKey }
      : { outcome: r.outcome, errorCode: r.errorCode, usage: r.usage, latencyMs: r.latencyMs, apiKey, costUncertain: r.billing === 'uncertain' && r.usage === null }
    return r.ok ? { status: 'ok', text: r.text } : { status: 'failed', outcome: r.outcome, errorCode: r.errorCode }
  } finally {
    await finalizeRun(runId, model, final)
  }
}

export async function buildGrammarReview(ctx: ReviewContext, opts: { allowModelCall: boolean }): Promise<GrammarReviewView> {
  if (!ctx.eligible) return { status: 'ineligible' }
  const now = await readCurrentNarrative(ctx.kind, ctx.id)
  if (!now) return { status: 'hidden' }

  let states = classifyForReport(ctx.kind, now.current, await loadFacts(ctx.kind, ctx.id, now.current))
  const reread = async () => classifyForReport(ctx.kind, now.current, await loadFacts(ctx.kind, ctx.id, now.current))

  let paused = false
  let checking = false
  // At most two rounds: 'already_checked' means another request PUBLISHED checks
  // after this one classified its text (Codex recheck P1) — re-read (no model
  // call) and send only what is still unchecked. A second 'already_checked'
  // with fields still unchecked means another request is publishing right now:
  // report `checking` and let the panel poll.
  for (let round = 0; round < 2 && opts.allowModelCall; round++) {
    const needs = states.filter((s): s is Extract<FieldState, { state: 'needs_check' }> => s.state === 'needs_check')
    if (needs.length === 0) break
    const r = await runModel(ctx, Object.fromEntries(needs.map((s) => [s.field, s.text])))
    if ('paused' in r) { paused = true; break }
    if ('inFlight' in r) { checking = true; break }
    if ('alreadyChecked' in r) {
      states = await reread()
      if (round === 1 && states.some((s) => s.state === 'needs_check')) checking = true
      continue
    }
    if (!r.ok) return { status: 'error', message: r.message }
    states = await reread()
    break
  }
  return {
    status: 'ready',
    rev: now.rev,
    current: now.current,
    items: toItems(states),
    checkedFields: states.filter((s) => s.state === 'clean' || s.state === 'pending').length,
    uncheckedFields: states.filter((s) => s.state === 'needs_check').length,
    paused,
    ...(paused ? { pausedUntil: budgetResumeDate(getRequestTodayPHT()) } : {}),
    ...(checking ? { checking: true as const } : {}),
  }
}
