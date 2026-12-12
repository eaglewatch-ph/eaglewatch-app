import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildEnrichUpdate, buildInsertPayload } from './payload'
import type { IdofImportPlan } from './types'

export type CommitOutcome =
  | { ok: true; created: number; enriched: number }
  | { error: string; created: number; enriched: number }

// Error-gated batched writes. Progress (created ids, enriched map) is recorded
// on the run row after every batch, so a failed run is inspectable and fully
// revertible. Never half-hides: any error stops further writes, marks the run
// 'failed', and reports what landed. Retry is safe — a re-upload re-plans and
// bucket 6 (import_row_ref) skips everything that landed.
export async function commitPlan(
  admin: SupabaseClient,
  runId: string,
  plan: IdofImportPlan,
  actorId: string | null,
): Promise<CommitOutcome> {
  const creates = [...plan.backfill, ...plan.incomplete]
  const enrichable = plan.enrich.filter((e) => e.fields.length > 0)
  const createdIds: string[] = []
  const enriched: Record<string, string[]> = {}
  const errors: string[] = []

  for (let i = 0; i < creates.length && errors.length === 0; i += 100) {
    const chunk = creates.slice(i, i + 100).map((b) => buildInsertPayload(b, runId, actorId))
    const { data, error } = await (admin as any).from('idof_entries').insert(chunk).select('id')
    if (error) {
      errors.push(`insert batch at ${i}: ${error.message}`)
      break
    }
    createdIds.push(...((data ?? []) as { id: string }[]).map((r) => r.id))
    await (admin as any).from('idof_import_runs').update({ created_entry_ids: createdIds }).eq('id', runId)
  }

  for (let i = 0; i < enrichable.length && errors.length === 0; i += 25) {
    const chunk = enrichable.slice(i, i + 25)
    const results = await Promise.all(
      chunk.map(async (e) => {
        const { error } = await (admin as any)
          .from('idof_entries')
          .update(buildEnrichUpdate(e, runId))
          .eq('id', e.entryId)
        if (error) return `enrich ${e.entryId}: ${error.message}`
        enriched[e.entryId] = e.fields
        return null
      }),
    )
    for (const r of results) if (r) errors.push(r)
    await (admin as any).from('idof_import_runs').update({ enriched }).eq('id', runId)
  }

  const bucketCounts = {
    backfill: plan.backfill.length,
    incomplete: plan.incomplete.length,
    enrich: enrichable.length,
    disagree: plan.disagree.length,
    unmatched: plan.unmatched.length,
    skipped: plan.skipped.length,
    created: createdIds.length,
    enrichedApplied: Object.keys(enriched).length,
  }

  if (errors.length > 0) {
    await (admin as any)
      .from('idof_import_runs')
      .update({ status: 'failed', error_text: errors.slice(0, 5).join('\n'), bucket_counts: bucketCounts })
      .eq('id', runId)
    return {
      error: `Commit stopped after ${createdIds.length} creates / ${Object.keys(enriched).length} enrichments: ${errors[0]}. The run is marked failed and can be reverted.`,
      created: createdIds.length,
      enriched: Object.keys(enriched).length,
    }
  }

  await (admin as any)
    .from('idof_import_runs')
    .update({ status: 'committed', committed_at: new Date().toISOString(), bucket_counts: bucketCounts })
    .eq('id', runId)
  return { ok: true, created: createdIds.length, enriched: Object.keys(enriched).length }
}
