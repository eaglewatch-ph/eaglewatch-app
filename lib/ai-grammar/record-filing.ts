// lib/ai-grammar/record-filing.ts
//
// The atomic recorder's TS side (spec §17.5.3). Called by each save action
// AFTER its own write succeeded and BEFORE its success redirect()/return.
// recordFilingBestEffort / recordFilingFromForm never throw and never change
// what the save action returns or redirects to — a recording failure is
// logged (ids + error code only, never report text or the RPC's message) and
// costs one extra review-time check (≈1 cent), never the filing.
import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { assertActiveAccount } from './active'
import { MAX_FILING_SEGMENTS } from './config'
import { isGrammarKind, type GrammarKind } from './kinds'
import { UUID_RE } from '@/lib/uuid'

export type RecordFilingTarget =
  | { reportId: string; narrativeRev: number }
  | { reportRef: string }

// finalText travels through to the RPC (this TS layer only validates its
// type) but is NOT inert: `ai_grammar_record_filing` compares it against
// `saved` to derive `use` and `edit` (a mismatch falls through to
// `superseded`). The RECORDED final text always comes from `saved` — the
// save action's OWN write — never from what the client claims it saved.
export type RecordFilingDecision = { checkId: string; finalText: string | null }

export type RecordFilingInput = {
  kind: GrammarKind
  surface: string
  actor: string
  token: string
  target: RecordFilingTarget
  /** Keyed by `field` or `field:rowKey` (the same keys filing.ts uses) — the
   *  text the save action's own write actually persisted for each segment. */
  saved: Record<string, string | null>
  decisions: RecordFilingDecision[]
}

/** The RPC's receipt (jsonb): `decisions[].choice` is use|edit|keep|superseded. */
export type RecordFilingReceipt = {
  token: string
  replay: boolean
  decisions: Array<{ checkId: string; choice: string; historyWritten: boolean }>
  dropped: Array<{ checkId: string; reason: string }>
}

class RecordFilingError extends Error {
  constructor(message: string, readonly code: string) { super(message) }
}

function validDecisions(d: unknown): d is RecordFilingDecision[] {
  return Array.isArray(d) && d.length <= MAX_FILING_SEGMENTS && d.every((x) =>
    typeof x === 'object' && x !== null
    && typeof (x as RecordFilingDecision).checkId === 'string' && UUID_RE.test((x as RecordFilingDecision).checkId)
    && ((x as RecordFilingDecision).finalText === null || typeof (x as RecordFilingDecision).finalText === 'string'))
}

function validateInput(input: RecordFilingInput): boolean {
  return isGrammarKind(input.kind)
    && typeof input.token === 'string' && UUID_RE.test(input.token)
    && typeof input.actor === 'string' && UUID_RE.test(input.actor)
    && typeof input.surface === 'string' && input.surface.length > 0
    && typeof input.target === 'object' && input.target !== null
    && typeof input.saved === 'object' && input.saved !== null
    && validDecisions(input.decisions)
}

export async function recordFiling(input: RecordFilingInput): Promise<RecordFilingReceipt> {
  // Shape first: a malformed request never costs an account check or an RPC.
  if (!validateInput(input)) {
    throw new RecordFilingError('ai_grammar_record_filing: invalid input', 'invalid_input')
  }
  // Fresh active-account check BEFORE the only service-role access (spec
  // §17.4.6, P1-3): an inactive user who retains roles must not be able to
  // record provenance. Denial throws; the best-effort wrappers swallow it.
  const active = await assertActiveAccount()
  if (!active.ok || active.userId !== input.actor) {
    throw new RecordFilingError(`ai_grammar_record_filing: actor is not an active account (${input.actor})`, 'inactive_actor')
  }
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generated Database type is stale (repo convention)
  const { data, error } = await (admin as any).rpc('ai_grammar_record_filing', {
    p_kind: input.kind,
    p_surface: input.surface,
    p_actor: input.actor,
    p_token: input.token,
    p_target: input.target,
    p_saved: input.saved,
    p_decisions: input.decisions,
  })
  if (error) {
    // Code only: the RPC's message can echo a token / constraint detail.
    const code = String(error.code ?? (error.status === 0 ? 'network' : 'unknown'))
    throw new RecordFilingError(`ai_grammar_record_filing failed (${code})`, code)
  }
  return data as RecordFilingReceipt
}

function logFailure(e: unknown, ctx: { kind?: unknown; surface?: unknown; actor?: unknown; token?: unknown }): void {
  const code = e instanceof RecordFilingError ? e.code : 'exception'
  try {
    console.error('[ai-grammar] record filing failed', { kind: ctx.kind, surface: ctx.surface, actor: ctx.actor, token: ctx.token, code })
    // A fresh Error with ids + code: never forward the caught error, whose
    // message could carry report text.
    Sentry.captureException(new Error(`ai_grammar_record_filing failed (${code})`), {
      tags: { area: 'ai_grammar_record_filing', kind: String(ctx.kind), surface: String(ctx.surface), code },
    })
  } catch { /* logging must never throw into a save action */ }
}

export async function recordFilingBestEffort(input: RecordFilingInput): Promise<void> {
  try {
    await recordFiling(input)
  } catch (e) {
    logFailure(e, input ?? {})
  }
}

type ParsedFields =
  | { state: 'absent' }
  | { state: 'malformed' }
  | { state: 'ok'; token: string; decisions: RecordFilingDecision[] }

function parseFields(formData: FormData): ParsedFields {
  try {
    const token = formData.get('__grammar_token')
    if (token === null || token === '') return { state: 'absent' }
    if (typeof token !== 'string' || !UUID_RE.test(token)) return { state: 'malformed' }
    const raw = formData.get('__grammar_decisions')
    if (typeof raw !== 'string' || raw === '') return { state: 'malformed' }
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return { state: 'malformed' }
    const decisions = parsed.map((d) =>
      (typeof d === 'object' && d !== null
        ? { checkId: (d as Record<string, unknown>).checkId, finalText: (d as Record<string, unknown>).finalText ?? null }
        : d))
    if (!validDecisions(decisions)) return { state: 'malformed' }
    return { state: 'ok', token, decisions }
  } catch {
    return { state: 'malformed' }
  }
}

/** Parses the two hidden/optional fields a FormData surface may carry. Returns
 *  null when absent (true for every request until PR 3 ships) AND when
 *  malformed — never throws. */
export function parseGrammarFormFields(
  formData: FormData,
): { token: string; decisions: RecordFilingDecision[] } | null {
  const p = parseFields(formData)
  return p.state === 'ok' ? { token: p.token, decisions: p.decisions } : null
}

/** The one call a FormData save action makes after its write. Absent grammar
 *  fields ⇒ a complete no-op (no account check, no DB call, `build` not run) —
 *  this is what keeps the wiring zero-behaviour-change while every switch is
 *  Off. Malformed fields ⇒ no-op + a log. Never throws. `build` is lazy so a
 *  target/saved builder fault is contained too. */
export async function recordFilingFromForm(
  formData: FormData,
  opts: {
    kind: GrammarKind
    surface: string
    actor: string
    build: () => { target: RecordFilingTarget; saved: Record<string, string | null> }
  },
): Promise<void> {
  const parsed = parseFields(formData)
  if (parsed.state === 'absent') return
  if (parsed.state === 'malformed') {
    try { console.error('[ai-grammar] record filing skipped: malformed grammar fields', { kind: opts.kind, surface: opts.surface, actor: opts.actor }) } catch { /* noop */ }
    return
  }
  try {
    const { target, saved } = opts.build()
    await recordFilingBestEffort({
      kind: opts.kind, surface: opts.surface, actor: opts.actor,
      token: parsed.token, target, saved, decisions: parsed.decisions,
    })
  } catch (e) {
    logFailure(e, { kind: opts.kind, surface: opts.surface, actor: opts.actor, token: parsed.token })
  }
}

export function iasRef(id: string): string {
  return `ias_records:${id}`
}
export function inspectionRef(
  table: 'sa_inspections_sp' | 'sa_inspections_planet_sports_sp',
  id: string,
): string {
  return `${table}:${id}`
}
export function darRef(detachmentId: string, workDate: string): string {
  return `dar:${detachmentId}:${workDate}`
}
