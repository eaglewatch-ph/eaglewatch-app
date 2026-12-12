import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createDetachmentDdo } from '@/app/dashboard/admin/clients/detachments/[id]/ddo/actions'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { DdoGenerationError } from '@/lib/ddo/generation-error'
import { summarizeDdoBulk, type DdoBulkItemResult, type DdoBulkSummary } from '@/lib/ddo/bulk'

export type RunDdoBulkOpts = {
  targetIds: string[]
  nameById: Map<string, string>
  actorId: string | null
  runType: string
  scopeLabel: string
  issuedDate: string
  periodMonth: string
}

/** Loop createDetachmentDdo over targetIds, flag empty-roster shells, and record
 *  one ddo_bulk_runs row. Shared by the materials server action and the cron route.
 *  No RBAC / no revalidate — callers own those. */
export async function runDdoBulkGeneration(
  supabase: SupabaseClient,
  opts: RunDdoBulkOpts,
): Promise<{ summary: DdoBulkSummary; runId: string }> {
  const results: DdoBulkItemResult[] = []
  for (const detachmentId of opts.targetIds) {
    try {
      const id = await createDetachmentDdo(supabase, {
        detachmentId,
        issuedDate: opts.issuedDate,
        periodMonth: opts.periodMonth,
        actorId: opts.actorId,
      })
      results.push({ ok: true, id, detachmentId, empty: false })
    } catch (e) {
      // The summary reaches the materials page and the cron digest; the raw text stays in the server log.
      console.error('[ddo-bulk] generation failed', { detachmentId, error: e })
      results.push({
        ok: false,
        detachmentId,
        name: opts.nameById.get(detachmentId) ?? detachmentId,
        // raw-db-error-ok: DdoGenerationError messages are fixed user-facing copy (see lib/ddo/generation-error.ts); anything else is replaced
        error: e instanceof DdoGenerationError ? e.message : 'Failed to generate.',
      })
    }
  }

  const genIds = results
    .filter((r): r is Extract<DdoBulkItemResult, { ok: true }> => r.ok)
    .map((r) => r.id)
  if (genIds.length > 0) {
    const counts = await selectInChunks<{ id: string; guard_count: number | null }>(
      genIds,
      (chunk) => (supabase as any).from('detachment_ddos').select('id, guard_count').in('id', chunk),
    )
    const emptyIds = new Set(counts.filter((c) => (c.guard_count ?? 0) === 0).map((c) => c.id))
    for (const r of results) if (r.ok) r.empty = emptyIds.has(r.id)
  }

  const summary = summarizeDdoBulk(results)

  const { data: run } = await (supabase as any)
    .from('ddo_bulk_runs')
    .insert({
      actor_id: opts.actorId,
      run_type: opts.runType,
      scope_label: opts.scopeLabel,
      generated_count: summary.generated,
      skipped_count: summary.skippedEmpty,
      failed_count: summary.failed.length,
      detachment_ids: opts.targetIds,
      ddo_ids: summary.ids,
    })
    .select('id')
    .single()

  return { summary, runId: (run?.id as string) ?? '' }
}
