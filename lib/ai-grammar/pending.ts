// lib/ai-grammar/pending.ts
//
// Classifies many reports' narrative fields against their stored AI facts and returns the PENDING ones.
// `ai_grammar_field_state` returns a TABLE, so PostgREST truncates it at max_rows = 1000 (supabase/config.toml):
// one call with more than that many field requests would silently read the overflow rows as unchecked. Every
// caller therefore goes through here, which chunks by ROWS and never hands fetchFieldFacts an unbounded list.
import 'server-only'
import { narrativeFieldsFor, type NarrativeField, type NarrativeValues, type ReportKind } from '@/lib/reports/narrative-fields'
import { classifyForReport, factRequests } from '@/lib/ai-grammar/review'
import { fetchFieldFacts } from '@/lib/ai-grammar/store'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { requireSaOrAdmin, assertSaUirAccess } from '@/lib/auth'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { isDenial } from '@/lib/ai-grammar/rates-scope'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { UUID_RE } from '@/lib/uuid'

/** 50 rows x 9 CI fields = 450 field requests per ai_grammar_field_state call, well under the 1,000-row cap. */
export const CLASSIFY_ROW_CHUNK = 50

/** Per report: how many fields await a decision, and which. Reports with nothing pending are absent from both maps.
 *  A chunk that fails REJECTS the whole call — never a partial result. */
export async function classifyPendingRows(
  kind: ReportKind,
  rows: Record<string, string | null>[],
): Promise<{ counts: Record<string, number>; fields: Record<string, NarrativeField[]> }> {
  const currentOf = (r: Record<string, string | null>) =>
    Object.fromEntries(narrativeFieldsFor(kind).map((f) => [f, r[f] ?? null])) as NarrativeValues
  const counts: Record<string, number> = {}
  const fields: Record<string, NarrativeField[]> = {}
  for (let i = 0; i < rows.length; i += CLASSIFY_ROW_CHUNK) {
    const chunk = rows.slice(i, i + CLASSIFY_ROW_CHUNK)
    const facts = await fetchFieldFacts(kind, chunk.flatMap((r) => factRequests(kind, r.id as string, currentOf(r))))
    for (const r of chunk) {
      const id = r.id as string
      const pending = classifyForReport(kind, currentOf(r), facts.get(id) ?? {})
        .filter((s) => s.state === 'pending')
        .map((s) => s.field)
      if (pending.length > 0) {
        counts[id] = pending.length
        fields[id] = pending
      }
    }
  }
  return { counts, fields }
}

/** At most this many candidate-narrative chunk requests are in flight at once (matches the classifier's pace). */
export const AI_PENDING_READ_CONCURRENCY = 4

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. The FIRST failure rejects the whole
 *  call and stops new work from starting (requests already in flight finish and are discarded) — never a partial list. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed) {
      const i = next++
      if (i >= items.length) return
      try {
        out[i] = await fn(items[i])
      } catch (e) {
        failed = true
        throw e
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/**
 * Ids of the PENDING UIRs in `scope` that still hold at least one undecided AI suggestion — the whole-section set behind
 * the queue's `ai=1` filter (not just the visible page). SELF-GATED: `reviewHint('uir_review')` (switch + EDIT axis) must
 * admit the viewer, else `{ ok:false }`; callers also check it, this never relies on them.
 *
 * Scope contract with ai_grammar_uir_pending_candidates (service role, bypasses RLS): EVERY caller sends `p_all: false` plus
 * the concrete arrays of the ONE section it is classifying — admins included, so an admin on a client section classifies
 * that client's pending UIRs, not the whole company's (issue #1643). The arrays are exactly the ones uir_queue_section ANDs
 * with, for the catch-all section too (its client exclusion is already folded into them), so nothing is lost. A null/null
 * scope can never be built here. The result is only ever passed on as `p_only_ids` to uir_queue_section, which ANDs it with
 * the real scope — it can narrow, never widen.
 *
 * FAILS CLOSED, never partial: any thrown error, RPC error, failed chunk or classifier error returns `{ ok:false }` so the
 * caller shows the unfiltered list + a notice (and 'select all' returns an error and NO ids).
 */
export async function listUirAiPendingIds(
  scope: { storeIds: string[]; detachmentIds: string[]; coveredDetachmentIds?: string[] },
): Promise<{ ok: true; ids: string[] } | { ok: false }> {
  try {
    if (!(await reviewHint('uir_review'))) return { ok: false }
    let access: Awaited<ReturnType<typeof requireSaOrAdmin>>
    try {
      access = await requireSaOrAdmin()
    } catch (e) {
      if (isNextControlFlowError(e)) throw e
      if (isDenial(e)) return { ok: true, ids: [] }   // requireSaOrAdmin throws Forbidden: nothing to list
      throw e
    }

    // 1. Candidates: one jsonb value (no 1,000-row cap) — UIRs with ANY bound changed check, review OR filing stage.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cand, error: candErr } = await (createAdminClient() as any).rpc('ai_grammar_uir_pending_candidates', {
      p_all: false,
      p_store_ids: scope.storeIds,
      p_detachment_ids: scope.detachmentIds,
    })
    if (candErr) throw new Error('ai_grammar_uir_pending_candidates failed', { cause: candErr })
    if (!Array.isArray(cand) || !cand.every((x) => typeof x === 'string' && UUID_RE.test(x))) {
      throw new Error('ai_grammar_uir_pending_candidates returned an unexpected shape')
    }
    const candidateIds = Array.from(new Set(cand as string[]))
    if (candidateIds.length === 0) return { ok: true, ids: [] }

    // 2. Current narrative text, USER client (RLS applies), 50 ids per request, at most 4 requests at a time.
    //    fetchAllRows throws on any page error: a failed chunk rejects the whole read (selectInChunks would drop it).
    const supabase = await createClient()
    const cols = ['id', 'store_id', 'detachment_id', ...narrativeFieldsFor('uir')].join(', ')
    type Row = Record<string, string | null>
    const batches = await mapPool(chunkIds(candidateIds, PENDING_COUNT_MAX_IDS), AI_PENDING_READ_CONCURRENCY, (chunk) =>
      fetchAllRows<Row>(() =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('guard_uirs').select(cols)
          .in('id', chunk).is('deleted_at', null).eq('review_status', 'pending')))

    // 3. RLS alone is broader than the SA scope for an sa+supervisor account: apply the same check the counts use. A covering viewer
    //    ALSO reads covered-site UIRs (view-only in the queue): `coveredDetachmentIds` admits those detachments, and the user-client
    //    read above is already bounded by RLS to the dates each window covers. Ids only ever narrow uir_queue_section's own scope.
    const covered = new Set(scope.coveredDetachmentIds ?? [])
    const rows = batches.flat().filter((r) =>
      assertSaUirAccess(access, r.store_id, r.detachment_id) || (!!r.detachment_id && covered.has(r.detachment_id)))

    // 4. Classify (chunks by rows internally; a failed chunk rejects) and keep ids with an undecided suggestion.
    const { counts } = await classifyPendingRows('uir', rows)
    return { ok: true, ids: rows.map((r) => r.id as string).filter((id) => (counts[id] ?? 0) > 0) }
  } catch (error) {
    if (isNextControlFlowError(error)) throw error
    console.error('[ai-grammar] pending id set failed', { error })
    return { ok: false }
  }
}
