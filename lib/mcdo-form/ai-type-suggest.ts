// AI suggestion for a McDo incident TYPE (plan Task 8). When our (colour, type) has no clear McDo match the row is held
// `held_type`; this asks the model to pick the best of all live TYPE choices of the four colours from the what / why / how
// text, and stores the pick as `ai_suggested_type` for the SA / admin to confirm. It sends nothing, so a paused budget or a
// failed call just means "no suggestion" (never the D15 pause). Logs: constant messages + ids only (h14).
import 'server-only'

import { GRAMMAR_MODELS, estimateRequestCostUsd } from '@/lib/ai-grammar/config'
import { aiSlotAvailable } from '@/lib/ai-grammar/key-pool'
import { runStructuredModelAs, type StructuredRunResult } from '@/lib/ai-grammar/review'
import { getBudgetState } from '@/lib/ai-grammar/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveQuestions, typeQuestion } from './definition'
import { createLoader } from './load'
import { MCDO_COLOURS, type McdoColour, type SendState } from './types'

export type TypeChoices = Record<McdoColour, string[]>

export type SuggestRow = { uirId: string; state: SendState; inputRev: number; overrideMcdoType: string | null; aiSuggestedType: string | null }
export type SuggestFacts = {
  what: string | null
  why: string | null
  how: string | null
  ourColour: string | null
  ourType: string | null
}

/** Everything that touches the database; the default is service-role Supabase. Tests pass a fake. */
export interface TypeSuggestStore {
  sendRow(uirId: string): Promise<SuggestRow | null>
  facts(uirId: string): Promise<SuggestFacts | null>
  /** The live TYPE choices of the four colours; null when no usable definition is stored. */
  choices(): Promise<TypeChoices | null>
  /** Same-state `mcdo_transition` writing `ai_suggested_type`; false when the row moved on. */
  save(row: SuggestRow, type: string): Promise<boolean>
}

export type TypeSuggestDeps = {
  store?: TypeSuggestStore
  run?: typeof runStructuredModelAs
  /** Per-call overrides (a sender run bounds the call by its deadline). */
  timeoutMs?: number
  maxRetries?: number
}

/** States that never take a suggestion (locked, or not a row the classifier is working on). */
const NO_SUGGESTION_STATES: readonly SendState[] = ['sent', 'skipped_duplicate', 'uncertain', 'not_eligible', 'sending']

const CALL_TIMEOUT_MS = 30_000
const CALL_RETRIES = 1

const SYSTEM_PROMPT = [
  'You classify a security incident report from a McDonald\'s store into the incident type list of McDonald\'s own report form.',
  'You get the report\'s what / why / how text, the colour and type our system recorded, and the form\'s choices grouped by colour.',
  'Pick the ONE choice that best describes what happened. Judge the facts in the text; our recorded colour and type are only a hint.',
  'Answer with JSON {"type": "<choice>"} where <choice> is copied exactly from the list. Never invent a type.',
].join(' ')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createTypeSuggestStore(db: any = createAdminClient()): TypeSuggestStore {
  return {
    async sendRow(uirId) {
      const { data, error } = await db
        .from('uir_mcdo_sends')
        .select('uir_id, state, input_rev, override_mcdo_type, ai_suggested_type')
        .eq('uir_id', uirId)
        .maybeSingle()
      if (error) throw Object.assign(new Error('mcdo-form type suggestion read failed: send row'), { code: error.code })
      if (!data) return null
      return {
        uirId: data.uir_id,
        state: data.state,
        inputRev: Number(data.input_rev),
        overrideMcdoType: data.override_mcdo_type ?? null,
        aiSuggestedType: data.ai_suggested_type ?? null,
      }
    },

    async facts(uirId) {
      const { data, error } = await db
        .from('guard_uirs')
        .select('what_text, why_text, how_text, risk_category, incident_type')
        .eq('id', uirId)
        .is('deleted_at', null)
        .maybeSingle()
      if (error) throw Object.assign(new Error('mcdo-form type suggestion read failed: uir'), { code: error.code })
      if (!data) return null
      return {
        what: data.what_text ?? null,
        why: data.why_text ?? null,
        how: data.how_text ?? null,
        ourColour: data.risk_category ?? null,
        ourType: data.incident_type ?? null,
      }
    },

    async choices() {
      const def = await createLoader(db).definition()
      if (!def) return null
      const resolved = resolveQuestions(def.definition)
      if (!resolved.ok) return null
      const out = {} as TypeChoices
      for (const colour of MCDO_COLOURS) out[colour] = typeQuestion(resolved.q, colour).choices
      return out
    },

    async save(row, type) {
      const { data, error } = await db.rpc('mcdo_transition', {
        p_uir: row.uirId,
        p_expected_state: [row.state],
        p_expected_input_rev: row.inputRev,
        p_to: row.state,
        p_patch: { ai_suggested_type: type },
        p_actor: null,
        p_source: 'ai',
        p_reason: 'ai_type_suggested',
      })
      if (error) {
        console.error('[mcdo-form] type suggestion save failed', { uirId: row.uirId, code: (error as { code?: string }).code })
        return false
      }
      return data === true
    },
  }
}

/** The JSON schema for the answer: exactly one of the live choices (byte-exact, odd whitespace included). */
export function typeSuggestionSchema(choices: TypeChoices): object {
  const all = [...new Set(MCDO_COLOURS.flatMap((c) => choices[c]))].filter((c) => c.trim() !== '')
  return {
    type: 'object',
    properties: { type: { type: 'string', enum: all } },
    required: ['type'],
    additionalProperties: false,
  }
}

/** The model's text -> a live choice, or null when it is not valid JSON or not one of the choices (never trusted blindly). */
export function parseTypeSuggestion(text: string, choices: TypeChoices): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const type = (parsed as { type?: unknown } | null)?.type
  if (typeof type !== 'string') return null
  return MCDO_COLOURS.some((c) => choices[c].includes(type)) ? type : null
}

/** The most of each of what / why / how that one suggestion sends (clipped, never refused). Bounds the call's size, and with it the
 *  worst-case estimate the check tests (see `suggestionEstimateUsd`). A report is a few lines; this is far above that. */
export const SUGGEST_FIELD_MAX_CHARS = 4000
/** Same bound for our recorded incident type (free text on the UIR). */
export const SUGGEST_TYPE_MAX_CHARS = 200
/** Same for our recorded colour (a short word in practice; clipped so no field of the request is unbounded). */
export const SUGGEST_COLOUR_MAX_CHARS = 20

/** Control characters other than newline and tab (JSON escapes each as a 6-character \u00XX, so they inflate the request). */
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/g

/** One field as sent: control characters (except \n and \t) removed, clipped to `max` UTF-16 units without splitting a surrogate pair,
 *  and made well-formed (a lone surrogate would serialize as a 6-character escape and undershoot the reservation). */
function clipField(text: string, max: number): string {
  let out = text.replace(CONTROL_CHARS, '').slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1) // the clip cut a pair in half: drop its first half
  return out.toWellFormed()
}

/** The facts as sent: the three narrative fields and our type clipped to their bounds. */
function clippedFacts(facts: SuggestFacts): SuggestFacts {
  return {
    what: facts.what === null ? null : clipField(facts.what, SUGGEST_FIELD_MAX_CHARS),
    why: facts.why === null ? null : clipField(facts.why, SUGGEST_FIELD_MAX_CHARS),
    how: facts.how === null ? null : clipField(facts.how, SUGGEST_FIELD_MAX_CHARS),
    ourColour: facts.ourColour === null ? null : clipField(facts.ourColour, SUGGEST_COLOUR_MAX_CHARS),
    ourType: facts.ourType === null ? null : clipField(facts.ourType, SUGGEST_TYPE_MAX_CHARS),
  }
}

/**
 * What the read-only check before a suggestion tests (`aiSuggestionsAvailable`): the review estimate for a request of the largest
 * plain size a call can send (every narrative field at its bound, our type at its bound, the live choices as they are). It is the
 * CEILING on what a call reserves, enforced in `suggestionReservationUsd` (the call reserves the lower of its own per-call estimate
 * and this). The ceiling has to be enforced rather than assumed: JSON escaping (quotes, newlines, backslashes, control characters)
 * makes a serialized request up to 6x longer than the text in it, so the request's own estimate can exceed this. Because no
 * reservation is ever above what the check tested, "open" cannot be followed by a refusal on the same call. It is an estimate, not
 * the bill: finalising the run replaces the reservation with the real cost (a call that fails with no usage keeps its reservation,
 * which is why an ordinary call must not reserve this worst case).
 */
export function suggestionEstimateUsd(choices: TypeChoices): number {
  const biggest: SuggestFacts = {
    what: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS),
    why: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS),
    how: 'a'.repeat(SUGGEST_FIELD_MAX_CHARS),
    ourColour: 'orange',
    ourType: 'a'.repeat(SUGGEST_TYPE_MAX_CHARS),
  }
  return estimateRequestCostUsd(GRAMMAR_MODELS.uir, userContent(biggest, choices).length)
}

/** What one call reserves: its own per-call estimate (the same `estimateRequestCostUsd` the review run prices a request with), never
 *  above the worst case the check tests (`suggestionEstimateUsd`). A short report reserves its own small estimate; an escaping-heavy
 *  one is held to the ceiling, so the reservation can never be refused for being larger than what the check found room for. */
export function suggestionReservationUsd(requestContent: string, choices: TypeChoices): number {
  return Math.min(estimateRequestCostUsd(GRAMMAR_MODELS.uir, requestContent.length), suggestionEstimateUsd(choices))
}

function userContent(facts: SuggestFacts, choices: TypeChoices): string {
  return JSON.stringify({
    report: { what: facts.what ?? '', why: facts.why ?? '', how: facts.how ?? '' },
    our_record: { colour: facts.ourColour, type: facts.ourType },
    choices_by_colour: Object.fromEntries(MCDO_COLOURS.map((c) => [c, choices[c].filter((x) => x.trim() !== '')])),
  })
}

/** What one suggestion try came to: the stored type (or null) and whether the ask was really made. */
export type SuggestionAttempt = {
  type: string | null
  /**
   * False only when NO model call could be made for a reason that is not about this row: the AI budget is paused, or the form has
   * no usable type choices. The caller may then give the ask back (clear the row's "asked" stamp) so the row is asked later.
   * A failed or timed-out call, an unusable reply and a row with nothing of its own to ask (no text, locked, missing) all count as
   * attempted, so such a row is not retried every run.
   */
  attempted: boolean
}

/**
 * One model call (the review lifecycle: reserve, call with key failover, finalise) that picks the McDo type for a UIR, then
 * stores it as `ai_suggested_type` (same state, via `mcdo_transition`). Never throws and never pauses sending.
 */
export async function attemptMcdoTypeSuggestion(uirId: string, deps: TypeSuggestDeps = {}): Promise<SuggestionAttempt> {
  try {
    const store = deps.store ?? createTypeSuggestStore()
    const run = deps.run ?? runStructuredModelAs

    const row = await store.sendRow(uirId)
    if (!row || NO_SUGGESTION_STATES.includes(row.state)) return { type: null, attempted: true }
    if (row.overrideMcdoType) return { type: null, attempted: true }
    if (row.aiSuggestedType) return { type: row.aiSuggestedType, attempted: true }

    const full = await store.facts(uirId)
    if (!full || !(full.what ?? '').trim()) return { type: null, attempted: true }
    const facts = clippedFacts(full)
    const choices = await store.choices()
    if (!choices) return { type: null, attempted: false }

    const content = userContent(facts, choices)
    const result: StructuredRunResult = await run(
      {
        actor: null,
        reportId: uirId,
        system: SYSTEM_PROMPT,
        userContent: content,
        schema: typeSuggestionSchema(choices),
        sentTexts: { what_text: facts.what ?? '', why_text: facts.why ?? '', how_text: facts.how ?? '' },
        // The per-call estimate for this very request, capped at what the check tested (never the fixed worst case: a timeout or 5xx
        // with no usage keeps the reserved estimate as its cost, so that would bill about 3x too much on an ordinary call).
        estimatedCostUsd: suggestionReservationUsd(content, choices),
      },
      { timeoutMs: deps.timeoutMs ?? CALL_TIMEOUT_MS, maxRetries: deps.maxRetries ?? CALL_RETRIES },
    )
    if (result.status === 'paused') return { type: null, attempted: false }
    if (result.status !== 'ok') return { type: null, attempted: true }

    const type = parseTypeSuggestion(result.text, choices)
    if (!type) return { type: null, attempted: true }
    return { type: (await store.save(row, type)) ? type : null, attempted: true }
  } catch (error) {
    console.error('[mcdo-form] type suggestion failed', { uirId, error })
    return { type: null, attempted: true }
  }
}

/**
 * The stored type, or null when there is no suggestion: nothing to ask, an override already decided, budget paused, a failed
 * call, or a reply that is not a live choice.
 */
export async function suggestMcdoType(uirId: string, deps: TypeSuggestDeps = {}): Promise<string | null> {
  return (await attemptMcdoTypeSuggestion(uirId, deps)).type
}

/** `ClassifyDeps.requestTypeSuggestion` shape: nothing when the ask was made, `'not_attempted'` when it could not be (see `SuggestionAttempt`). */
export async function requestMcdoTypeSuggestion(uirId: string, opts?: { timeoutMs: number; maxRetries: number }): Promise<void | 'not_attempted'> {
  const { attempted } = await attemptMcdoTypeSuggestion(uirId, opts ? { timeoutMs: opts.timeoutMs, maxRetries: opts.maxRetries } : {})
  if (!attempted) return 'not_attempted'
}

/**
 * Read-only: could a suggestion call be reserved right now? It applies the reservation's own rule with the worst-case estimate
 * (`suggestionEstimateUsd`, which no real call reserves more than: see `suggestionReservationUsd`): the month's spend plus the estimate must stay within the app-wide
 * cap (ai_grammar_reserve refuses on spend + estimate > cap, not at spend >= cap), and a key slot must have room for the same
 * estimate (single-key installs have no slot check, so the app-wide cap is their only guard). False too when the form has no usable choices (the ask would be given
 * back) and when any read fails (fail closed: the caller then asks nobody). Writes nothing and reserves nothing.
 */
export async function aiSuggestionsAvailable(deps: { store?: Pick<TypeSuggestStore, 'choices'> } = {}): Promise<boolean> {
  try {
    const store = deps.store ?? createTypeSuggestStore()
    const choices = await store.choices()
    if (!choices) return false
    const estimate = suggestionEstimateUsd(choices)
    const budget = await getBudgetState()
    if (budget.unavailable || !(budget.spendUsd + estimate <= budget.capUsd)) return false
    return await aiSlotAvailable(estimate)
  } catch (error) {
    console.error('[mcdo-form] could not read the AI budget', { error })
    return false
  }
}
