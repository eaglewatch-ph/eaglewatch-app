// The Claude transport for the grammar check (spec §6). Server-only.
// Split per the 2b/2c interface contract: callModelRaw is the shared
// transport (usage, stop reasons, typed errors, timeout, no retries) that
// 2c's filing call reuses directly with ITS OWN system prompt and schema;
// callGrammarModel is the review-specific wrapper (this file's only other
// export) that builds the review prompt/schema and validates the
// {text, categories} shape.
import 'server-only'
import Anthropic from '@anthropic-ai/sdk'
import { GRAMMAR_EFFORT, GRAMMAR_MAX_TOKENS, GRAMMAR_TIMEOUT_MS, type GrammarUsage } from './config'
import type { GrammarKind, ReviewKind } from './kinds'
import { clientFor, clientForSlot } from './keys'
import { SYSTEM_PROMPT, buildUserContent, outputSchema, validateModelOutput, type ValidatedField } from './prompt'
import type { NarrativeField } from '@/lib/reports/narrative-fields'


/** The SDK client for a key-pool slot (plan Task 17). Pass it as `deps.client` to callModelRaw / callGrammarModel. */
export function claudeClientFor(slot: 1 | 2): Anthropic {
  return clientForSlot(slot)
}

function toUsage(u: Record<string, number | null | undefined> | undefined): GrammarUsage {
  return {
    input: u?.input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    cacheWrite: u?.cache_creation_input_tokens ?? 0,
    cacheRead: u?.cache_read_input_tokens ?? 0,
  }
}

/** Per-call overrides. Both default to the review panel's behaviour (25 s, no retries). `timeoutMs` is the WHOLE wall budget of the
 *  call including any retries (the McDo pre-send passes its remaining run time); `maxRetries` is the SDK's bounded retry count. */
export type CallDeps = { client?: Anthropic; timeoutMs?: number; maxRetries?: number }

function callOptions(deps: CallDeps): { timeout: number; maxRetries: number; signal?: AbortSignal } {
  if (deps.timeoutMs === undefined) return { timeout: GRAMMAR_TIMEOUT_MS, maxRetries: deps.maxRetries ?? 0 }
  return { timeout: deps.timeoutMs, maxRetries: deps.maxRetries ?? 0, signal: AbortSignal.timeout(deps.timeoutMs) }
}

export type RawCallResult =
  | { ok: true; stopReason: string; usage: GrammarUsage; latencyMs: number; text: string }
  | { ok: false; outcome: 'error' | 'refused' | 'truncated'; errorCode: string; billing: 'none' | 'uncertain'; usage: GrammarUsage | null; latencyMs: number }

/** Normalizes an Anthropic `stop_reason` into a grammar outcome — the ONE
 *  place both the live transport (below) and the batch collector (Task B15)
 *  classify a completed message (Codex P2-16). Without this, batch collection
 *  parsed every `succeeded` envelope straight into JSON validation and only
 *  checked for a refusal at the top level — but a `succeeded` batch result
 *  wraps a real `message` object whose OWN `stop_reason` can be `refusal` or
 *  `max_tokens`, exactly like a live call; skipping this check turned a
 *  refusal into a generic "invalid output" and could accept truncated,
 *  unparseable-as-complete JSON as if it were a finished suggestion. Returns
 *  `null` for a normal, complete response that should proceed to parsing. */
export function classifyStopReason(
  stopReason: string | null | undefined, refusalCategory: string | null | undefined,
): { outcome: 'refused' | 'truncated'; errorCode: string } | null {
  if (stopReason === 'refusal') return { outcome: 'refused', errorCode: `refusal:${refusalCategory ?? 'unknown'}` }
  if (stopReason === 'max_tokens') return { outcome: 'truncated', errorCode: 'max_tokens' }
  return null
}

/** Codex recheck finding 3: normalizes a Message Batches `errored` result's
 *  error envelope into the SAME billing-certainty contract `callModelRaw`
 *  applies to a live call's thrown error (contract-v2 #1), so a batch
 *  envelope is never priced at zero without the same proof a live call
 *  would need. The documented shape (as of 2026-09-28) is
 *  `{ type: 'errored', error: { type: 'error', error: { type, message } } }`
 *  — verify against `node_modules/@anthropic-ai/sdk`'s installed
 *  `MessageBatchErroredResult` type before shipping this file; if the
 *  nesting or the field name differs, follow the installed type, not this
 *  comment. `errorType` is the INNER `error.type` (e.g.
 *  `'invalid_request_error'`), matching the same family of names Anthropic
 *  uses for a live 4xx body. Only that short, documented list of
 *  pre-generation error types is confirmed non-billed; everything else
 *  (an unrecognised type, `null`, or a genuine internal/overloaded error)
 *  keeps the reservation (`'uncertain'`). */
export function classifyBatchError(errorType: string | null | undefined): 'none' | 'uncertain' {
  const CONFIRMED_NON_BILLED = new Set([
    'invalid_request_error', 'authentication_error', 'permission_error',
    'not_found_error', 'rate_limit_error', 'overloaded_error',
  ])
  return errorType && CONFIRMED_NON_BILLED.has(errorType) ? 'none' : 'uncertain'
}

/** One Messages API call with structured JSON-schema output, fixed low
 *  effort, 16k max_tokens, a 25s timeout and NO SDK retries (the caller —
 *  the review panel's "Try again", or 2c's filing "Skip" — owns retry UX).
 *  Verify field names (`output_config`, `stop_details.category`,
 *  `Anthropic.TextBlock`, the error class hierarchy) against
 *  node_modules/@anthropic-ai/sdk's installed types before shipping this
 *  file — Task B0 installs the SDK; if any name here does not match, follow
 *  the installed types, not this comment. */
export async function callModelRaw(
  params: { kind: GrammarKind; model: string; system: string; userContent: string; schema: object },
  deps: CallDeps = {},
): Promise<RawCallResult> {
  const client = deps.client ?? clientFor(params.kind)
  const started = Date.now()
  try {
    const response = await client.messages.create(
      {
        model: params.model,
        max_tokens: GRAMMAR_MAX_TOKENS,
        system: [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: params.userContent }],
        output_config: { effort: GRAMMAR_EFFORT, format: { type: 'json_schema', schema: params.schema } },
      } as unknown as Anthropic.MessageCreateParamsNonStreaming,
      callOptions(deps),
    )
    const usage = toUsage(response.usage as unknown as Record<string, number>)
    const latencyMs = Date.now() - started
    const stop = response.stop_reason as string | null
    const category = (response as unknown as { stop_details?: { category?: string | null } }).stop_details?.category ?? null

    const abnormal = classifyStopReason(stop, category)
    if (abnormal) {
      // usage is present (a response was generated) ⇒ billing is moot here:
      // finalizeRun prices from usage whenever usage is non-null regardless
      // of `billing` (contract-v2 #1). 'uncertain' is still the correct
      // label — the call WAS billed, it is simply not the "confirmed
      // non-billed" case `billing: 'none'` is reserved for.
      return { ok: false, outcome: abnormal.outcome, errorCode: abnormal.errorCode, billing: 'uncertain', usage, latencyMs }
    }

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
    return { ok: true, stopReason: stop ?? 'end_turn', usage, latencyMs, text }
  } catch (e) {
    const latencyMs = Date.now() - started
    let code = 'unknown'
    // contract-v2 #1: `billing: 'none'` is reserved for a CONFIRMED
    // pre-generation 4xx/529 response — BadRequestError (400),
    // AuthenticationError (401), PermissionDeniedError (403), NotFoundError
    // (404), RateLimitError (429), and a 529 overloaded response (Anthropic
    // has no dedicated `OverloadedError` class in the SDK as of the versions
    // checked — it surfaces as `APIError` with `status === 529`; verify
    // against node_modules/@anthropic-ai/sdk's installed types and adjust
    // the `status === 529` check if a dedicated class exists). EVERY other
    // failure — timeouts, connection errors, 5xx (`InternalServerError`),
    // an unrecognised exception, or any other/unlisted status code — is
    // `'uncertain'`: Anthropic may still have billed it, so finalizeRun
    // (Task B12) must NOT zero the reservation for those.
    let billing: 'none' | 'uncertain' = 'uncertain'
    if (e instanceof Anthropic.APIConnectionTimeoutError) { code = 'timeout'; billing = 'uncertain' }
    else if (e instanceof Anthropic.APIConnectionError) { code = 'network'; billing = 'uncertain' }
    // Plan Task 17: three refusals mean THIS key's account cannot pay (credit balance too low, invalid key, billing 403); the
    // key pool switches to the other account on exactly these codes (key-pool.ts slotFatalReasonOfCode). The provider's message
    // is only pattern-matched here, never stored or logged.
    else if (e instanceof Anthropic.BadRequestError) { code = /credit balance/i.test(String(e.message)) ? 'credit_exhausted' : 'bad_request'; billing = 'none' }
    else if (e instanceof Anthropic.AuthenticationError) { code = 'auth'; billing = 'none' }
    else if (e instanceof Anthropic.PermissionDeniedError) { code = /billing|credit/i.test(String(e.message)) ? 'billing_denied' : 'permission_denied'; billing = 'none' }
    else if (e instanceof Anthropic.NotFoundError) { code = 'not_found'; billing = 'none' }
    else if (e instanceof Anthropic.RateLimitError) { code = 'rate_limited'; billing = 'none' }
    // The overall budget (deps.timeoutMs) ran out: the abort signal ends the call, and the SDK does not retry an abort.
    else if (e instanceof Anthropic.APIUserAbortError) { code = 'timeout'; billing = 'uncertain' }
    else if (e instanceof Anthropic.APIError && e.status === 529) { code = 'overloaded'; billing = 'none' }
    else if (e instanceof Anthropic.APIError) { code = `api_${e.status ?? 'unknown'}`; billing = 'uncertain' }
    return { ok: false, outcome: 'error', errorCode: code, billing, usage: null, latencyMs }
  }
}

export type GrammarCallResult =
  | { ok: true; model: string; fields: Partial<Record<NarrativeField, ValidatedField>>; usage: GrammarUsage; latencyMs: number }
  | { ok: false; model: string; outcome: 'error' | 'refused' | 'truncated'; errorCode: string; billing: 'none' | 'uncertain'; usage: GrammarUsage | null; latencyMs: number }

/** The review-specific call: SYSTEM_PROMPT, the fixed per-kind
 *  {text, categories} schema, and the validator. `billing` is forwarded from
 *  `raw` (contract-v2 #1) so Task B14's finalizeRun call can compute
 *  `costUncertain` without re-deriving the classification. */
export async function callGrammarModel(
  kind: ReviewKind,
  model: string,
  input: Partial<Record<NarrativeField, string>>,
  deps: CallDeps = {},
): Promise<GrammarCallResult> {
  const raw = await callModelRaw(
    { kind, model, system: SYSTEM_PROMPT, userContent: buildUserContent(kind, input), schema: outputSchema(kind) },
    deps,
  )
  if (!raw.ok) return { ok: false, model, outcome: raw.outcome, errorCode: raw.errorCode, billing: raw.billing, usage: raw.usage, latencyMs: raw.latencyMs }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.text)
  } catch {
    // The call succeeded (usage is non-null) — this is a validation failure,
    // not a billing question; 'uncertain' is a safe label but moot in
    // practice since finalizeRun only zeroes cost when usage is ALSO null.
    return { ok: false, model, outcome: 'error', errorCode: 'invalid_json', billing: 'uncertain', usage: raw.usage, latencyMs: raw.latencyMs }
  }
  const v = validateModelOutput(kind, input, parsed)
  if (!v.ok) return { ok: false, model, outcome: 'error', errorCode: `invalid_output:${v.reason}`, billing: 'uncertain', usage: raw.usage, latencyMs: raw.latencyMs }
  return { ok: true, model, fields: v.fields, usage: raw.usage, latencyMs: raw.latencyMs }
}
