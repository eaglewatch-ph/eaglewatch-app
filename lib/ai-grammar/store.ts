// lib/ai-grammar/store.ts
// Service-role reads/writes of the AI grammar tables (spec §7.2–7.3,
// §17.4.5). Callers MUST have passed the report's edit gate (or view gate
// for history) and, for anything that spends budget, gone through
// budget.ts's reserveRuns FIRST — this module never reserves (it only
// imports budget.ts's evaluateBudgetAlerts, a one-directional dependency —
// budget.ts never imports store.ts, so this cannot cycle).
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { estimateCostUsd, isPricedModel, type GrammarUsage } from './config'
import { evaluateBudgetAlerts } from './budget'
import type { GrammarKind } from './kinds'
import type { Category } from './categories'
import type { FieldFacts } from './select-fields'
import type { NarrativeField, ReportKind } from '@/lib/reports/narrative-fields'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => createAdminClient() as any

export type FieldFactRequest = { report_id: string; field: NarrativeField; hash: string }
export type ReportFacts = Partial<Record<NarrativeField, FieldFacts>>

/** The check for each current hash (with its `categories`) + the latest
 *  history row per field, plus `writerKept` (the writer's "Keep mine" filing
 *  decision, from ai_grammar_field_state's join — real since 2c).
 *  One round trip. Both `categories` and `writerKept` are mapped through
 *  end to end (contract-v2 #3) — Task B14's toItems() and the eventual
 *  SuggestionItem depend on both being present. */
export async function fetchFieldFacts(kind: ReportKind, requests: FieldFactRequest[]): Promise<Map<string, ReportFacts>> {
  const out = new Map<string, ReportFacts>()
  if (requests.length === 0) return out
  const { data, error } = await db().rpc('ai_grammar_field_state', { p_kind: kind, p_items: requests })
  if (error) throw new Error(`ai_grammar_field_state failed: ${error.message}`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of (data ?? []) as any[]) {
    const facts = out.get(r.report_id) ?? {}
    facts[r.field as NarrativeField] = {
      check: r.check_id
        ? { id: r.check_id, field: r.field, source_hash: r.source_hash, original_text: r.original_text,
            suggested_text: r.suggested_text, drift_flags: r.drift_flags ?? [],
            // contract-v2 #3: categories flows through — CheckRow.categories
            // is required (Task B8), and Task B14's toItems() reads it.
            categories: (r.categories ?? []) as Category[], rejected: !!r.rejected }
        : null,
      latest: r.latest_source ? { new_hash: r.latest_hash, source: r.latest_source } : null,
      // contract-v2 #3: 2b's SQL hardcodes writer_kept=false; 2c's
      // `create or replace` of ai_grammar_field_state computes the real
      // value from its filing-decisions join. Mapped through regardless, so
      // 2c needs no TS change here.
      writerKept: !!r.writer_kept,
    }
    out.set(r.report_id, facts)
  }
  return out
}

/** Turns a run reserved with an ESTIMATE into its actual outcome (spec
 *  §17.4.2). `costUncertain` LEAVES the reserved estimate in place — a
 *  timed-out or connection-dropped live call may still have been billed.
 *  Everything else replaces the estimate with the real measured cost (or 0
 *  for a confirmed pre-generation failure with no usage at all). `batch`
 *  halves the priced cost (Message Batches are 50% of standard price). Only
 *  ever touches a row still `outcome = 'pending'` — a re-run of the batch
 *  collector must change nothing on an already-finalised run.
 *
 *  Codex recheck finding 2: THROWS on a `.error` write result rather than
 *  logging and returning normally. supabase-js returns errors, it does not
 *  throw (CLAUDE.md) — a caller that only `await`s this and moves on would
 *  treat a failed write exactly like a successful one. Every caller (Task
 *  B14's `attempt()`, Task B15's batch collector) now relies on this
 *  throwing: the collector's existing per-item try/catch already leaves a
 *  batch in `'collecting'` (retryable) rather than marking it `'ended'`
 *  whenever anything inside the loop throws — changing this contract to
 *  throw wires finalizeRun failures into that SAME safety net instead of
 *  silently vanishing into a console.error nobody reads. */
export async function finalizeRun(runId: string, model: string, r: {
  outcome: 'ok' | 'error' | 'refused' | 'truncated'
  errorCode: string | null
  usage: GrammarUsage | null
  latencyMs: number
  costUncertain?: boolean
  batch?: boolean
  /** Which Anthropic key made the call (ai_grammar_runs.api_key). Omit when unknown: the row stays NULL and the metrics RPC attributes it by its fallback rule. */
  apiKey?: 'main' | 'uir'
}, opts: { skipAlerts?: boolean } = {}): Promise<void> {
  // A model missing from the price table would price real usage at $0 and
  // silently undercount spend — keep the reserved estimate instead.
  const unpriced = !!r.usage && !isPricedModel(model)
  if (unpriced) console.error('[ai-grammar] no price entry for model — keeping the reserved estimate', { model, runId })
  const patch: Record<string, unknown> = {
    outcome: r.outcome,
    error_code: r.errorCode,
    latency_ms: r.latencyMs,
    cost_uncertain: !!r.costUncertain || unpriced,
  }
  if (r.apiKey) patch.api_key = r.apiKey
  if (r.usage) {
    patch.input_tokens = r.usage.input
    patch.output_tokens = r.usage.output
    patch.cache_write_tokens = r.usage.cacheWrite
    patch.cache_read_tokens = r.usage.cacheRead
  }
  if (!r.costUncertain && !unpriced) {
    patch.cost_usd = r.usage ? estimateCostUsd(model, r.usage) * (r.batch ? 0.5 : 1) : 0
  }
  const { error } = await db().from('ai_grammar_runs').update(patch).eq('id', runId).eq('outcome', 'pending')
  if (error) throw new Error(`finalizeRun failed for run ${runId}: ${error.message}`)
  // P2-14: finalisation is one of the three required evaluation hooks (spec
  // §17.4.2) — replacing an estimate with the real measured cost can push
  // spend past a threshold it was not at when the run was reserved.
  // `skipAlerts`: the batch collector finalises hundreds of runs in one pass
  // and evaluates ONCE afterwards — a per-run evaluation would put ~500
  // evaluations inside its 300s budget. Every other caller keeps the default.
  if (!opts.skipAlerts) await evaluateBudgetAlerts()
}

export type CheckInsertRow = {
  kind: GrammarKind
  /** Informational — the RPC infers review vs. filing from filing_token's
   *  presence; kept here for parity with the interface contract's shape. */
  stage: 'review' | 'filing'
  report_id: string | null
  report_ref: string | null
  filing_token: string | null
  field: string
  row_key: string | null
  source_hash: string
  original_text: string
  suggested_text: string
  drift_flags: string[]
  categories: Category[]
  run_id: string
}

/** ai_grammar_insert_checks (Task B2) — PostgREST's onConflict cannot target
 *  a partial index's predicate, so this is the ONLY way to insert a check. */
export async function insertChecks(rows: CheckInsertRow[]): Promise<void> {
  if (rows.length === 0) return
  const { error } = await db().rpc('ai_grammar_insert_checks', { p_rows: rows })
  if (error) throw new Error(`ai_grammar_insert_checks failed: ${error.message}`)
}

export type RejectOutcome = 'ok' | 'conflict' | 'ineligible'
/** Row-locked reject (2d, Codex #1). Throws on transport/RPC error. */
export async function callReject(args: {
  kind: ReportKind; reportId: string; checkId: string; actor: string; expectedRev: number
}): Promise<RejectOutcome> {
  const { data, error } = await db().rpc('ai_grammar_reject', {
    p_kind: args.kind, p_report_id: args.reportId, p_check_id: args.checkId,
    p_actor: args.actor, p_expected_rev: args.expectedRev,
  })
  if (error) throw new Error(`ai_grammar_reject failed: ${error.message}`)
  if (data === 'ok' || data === 'conflict' || data === 'ineligible') return data
  throw new Error(`ai_grammar_reject: unexpected result ${String(data)}`)
}

export type ApplyOp = { op_id: string; kind: ReportKind; report_id: string; actor: string; fingerprint: string; new_rev: number; created_at: string }
export async function findApplyOp(opId: string): Promise<ApplyOp | null> {
  const { data, error } = await db().from('ai_grammar_apply_ops').select('*').eq('op_id', opId).maybeSingle()
  if (error) throw new Error(`ai_grammar_apply_ops read failed: ${error.message}`)
  return (data as ApplyOp | null) ?? null
}

/** Throws on transport/RPC error (the caller treats that as AMBIGUOUS); null = conflict. */
export async function callApply(args: {
  kind: ReportKind; reportId: string; opId: string; actor: string; expectedRev: number
  items: { check_id: string; final_text: string }[]; fingerprint: string
}): Promise<{ newRev: number; appliedAt: string } | null> {
  const { data, error } = await db().rpc('ai_grammar_apply', {
    p_kind: args.kind, p_report_id: args.reportId, p_op_id: args.opId, p_actor: args.actor,
    p_expected_rev: args.expectedRev, p_items: args.items, p_fingerprint: args.fingerprint,
  })
  if (error) throw new Error(`ai_grammar_apply failed: ${error.message}`)
  const row = ((data ?? []) as { new_rev: number; applied_at: string }[])[0]
  return row ? { newRev: Number(row.new_rev), appliedAt: row.applied_at } : null
}

export type HistoryEntry = { source: 'manual' | 'ai_approved' | 'ai_edited'; aiStage: 'review' | 'filing' | null; actorName: string | null; at: string; newText: string | null }
export type HistoryField = { field: NarrativeField; originalText: string | null; entries: HistoryEntry[] }

/** Per field: the original text + the latest 20 changes (bounded in SQL). */
export async function readHistory(kind: ReportKind, reportId: string): Promise<HistoryField[]> {
  const { data, error } = await db().rpc('ai_grammar_history', { p_kind: kind, p_report_id: reportId })
  if (error) throw new Error(`ai_grammar_history failed: ${error.message}`)
  const rows = (data ?? []) as {
    field: NarrativeField; original_text: string | null
    entries: { source: HistoryEntry['source']; actor: string | null; created_at: string; new_text: string | null; ai_stage: 'review' | 'filing' | null }[]
  }[]
  const actorIds = [...new Set(rows.flatMap((r) => r.entries.map((e) => e.actor)).filter(Boolean))] as string[]
  const names = new Map<string, string>()
  if (actorIds.length) {
    const { data: profs } = await db().from('profiles').select('id, full_name').in('id', actorIds.slice(0, 90))
    for (const p of (profs ?? []) as { id: string; full_name: string | null }[]) names.set(p.id, p.full_name ?? '')
  }
  return rows.map((r) => ({
    field: r.field,
    originalText: r.original_text,
    entries: r.entries.map((e) => ({
      source: e.source, aiStage: e.ai_stage, actorName: e.actor ? names.get(e.actor) ?? null : null, at: e.created_at, newText: e.new_text,
    })),
  }))
}
