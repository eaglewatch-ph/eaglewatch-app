'use server'

// No revalidatePath in commitIdofImport / revertIdofImport: IdofImportClient and RunsPanel
// router.refresh() on success, on a returned failure that may have written, and on a
// rejection (one render per click).
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { parseHistoryCsv } from '@/lib/idof-import/parse'
import { buildPlanFromRows, normalizeSite } from '@/lib/idof-import/plan-server'
import { commitPlan } from '@/lib/idof-import/commit'
import { revertRun } from '@/lib/idof-import/revert'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { TERMINATION_COPY, validateTerminationDate, mapTerminationDbError } from '@/lib/detachments/termination'
import type { IdofImportPlan, ParseWarning, SheetRow } from '@/lib/idof-import/types'

// Same gate pair as matchIdofHours (idofs/actions.ts): role gate + clients edit gate.
async function gate(): Promise<{ userId: string } | { error: string }> {
  await requireAdmin()
  const edit = await requireSectionEdit('clients')
  if (!edit.ok) return { error: edit.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not signed in' }
  return { userId: user.id }
}

export type ParseOut =
  | { ok: true; runId: string; plan: IdofImportPlan; warnings: ParseWarning[] }
  | { error: string }

export async function parseIdofImport(fd: FormData): Promise<ParseOut> {
  const g = await gate()
  if ('error' in g) return { error: g.error }
  try {
    const file = fd.get('file')
    if (!(file instanceof File) || file.size === 0) return { error: 'Choose the exported History CSV first.' }
    if (file.size > 5 * 1024 * 1024) return { error: 'File too large — expected the ~1MB History CSV export.' }

    const { rows, warnings } = parseHistoryCsv(await file.text())
    if (rows.length === 0) return { error: 'No data rows found — is this the History tab export?' }

    const plan = await buildPlanFromRows(rows)
    const admin = createAdminClient()
    const { data: run, error } = await (admin as any)
      .from('idof_import_runs')
      .insert({ created_by: g.userId, file_name: file.name, status: 'previewed', parsed_payload: rows })
      .select('id')
      .single()
    if (error) return { error: `Could not record the run: ${error.message}` }

    await logAuditEvent({
      action: AUDIT_ACTIONS.idof.import_preview,
      resourceType: 'idof_import_run',
      resourceId: run.id,
      metadata: { file: file.name, rows: rows.length, lineItems: plan.totals.lineItems },
    })
    return { ok: true, runId: run.id, plan, warnings }
  } catch (e) {
    console.error('[idof-import] parse failed', e)
    return { error: 'Could not parse that file. Make sure it is the CSV export of the IDOF History tab.' }
  }
}

async function replan(runId: string): Promise<{ plan: IdofImportPlan } | { error: string }> {
  const admin = createAdminClient()
  const { data: run } = await (admin as any)
    .from('idof_import_runs')
    .select('id, status, parsed_payload')
    .eq('id', runId)
    .maybeSingle()
  if (!run) return { error: 'Import run not found' }
  if (run.status !== 'previewed') return { error: `Run already ${run.status}` }
  return { plan: await buildPlanFromRows(run.parsed_payload as SheetRow[]) }
}

export type ReplanOut = { ok: true; plan: IdofImportPlan } | { error: string }

// Bucket 5: persist a site -> detachment alias, then re-plan.
export async function resolveIdofSite(input: {
  runId: string
  site: string
  detachmentId: string
}): Promise<ReplanOut> {
  const g = await gate()
  if ('error' in g) return { error: g.error }
  const admin = createAdminClient()
  const { error } = await (admin as any)
    .from('idof_import_aliases')
    .upsert(
      { site_name_norm: normalizeSite(input.site), detachment_id: input.detachmentId, created_by: g.userId },
      { onConflict: 'site_name_norm' },
    )
  if (error) return { error: error.message }
  const r = await replan(input.runId)
  return 'error' in r ? r : { ok: true, plan: r.plan }
}

// Bucket 5: one-click stub for long-gone sites, then alias + re-plan.
export async function createTerminatedSiteStub(input: {
  runId: string
  site: string
  area: string
  city: string
  endDate: string // the store's last day served — required (the DB trigger refuses a terminated row without one)
}): Promise<ReplanOut> {
  const g = await gate()
  if ('error' in g) return { error: g.error }
  const bad = validateTerminationDate(input.endDate, { today: getRequestTodayPHT() })
  if (bad) return { error: bad }
  const area = ['NCR', 'Luzon', 'Visayas', 'Mindanao'].includes(input.area) ? input.area : 'NCR'
  const city = input.city.trim() || 'Unknown'
  const admin = createAdminClient()
  const { data: det, error } = await (admin as any)
    .from('detachments')
    .insert({
      name: input.site.trim(),
      status: 'terminated',
      end_date: input.endDate,
      area,
      city,
      geocode_stale: true, // no address; the geocoding tool can fix later if ever needed
      remarks: 'Created by IDOF sheet import as a historical (terminated) site stub.',
    })
    .select('id')
    .single()
  if (error) {
    // Friendly copy for the termination trigger's messages; the raw text for everything unrelated (as the detachment form does).
    const mapped = mapTerminationDbError(error)
    return { error: `Could not create the site: ${mapped === TERMINATION_COPY.generic ? error.message : mapped}` }
  }
  return resolveIdofSite({ runId: input.runId, site: input.site, detachmentId: det.id })
}

export type CommitOut =
  | { ok: true; created: number; enriched: number }
  | { error: string; planChanged?: boolean; plan?: IdofImportPlan }

export async function commitIdofImport(input: {
  runId: string
  // What the user saw at confirm time; commit re-plans and refuses on drift.
  expected: { creates: number; enrichments: number }
}): Promise<CommitOut> {
  const g = await gate()
  if ('error' in g) return { error: g.error }
  const r = await replan(input.runId)
  if ('error' in r) return { error: r.error }
  const plan = r.plan

  const creates = plan.backfill.length + plan.incomplete.length
  const enrichments = plan.enrich.filter((e) => e.fields.length > 0).length
  if (creates !== input.expected.creates || enrichments !== input.expected.enrichments) {
    return {
      error: `The plan changed since preview (now ${creates} creates / ${enrichments} enrichments) — review the refreshed buckets and confirm again.`,
      planChanged: true,
      plan,
    }
  }

  const admin = createAdminClient()
  const outcome = await commitPlan(admin, input.runId, plan, g.userId)
  await logAuditEvent({
    action: AUDIT_ACTIONS.idof.import_commit,
    resourceType: 'idof_import_run',
    resourceId: input.runId,
    metadata: {
      created: outcome.created, enriched: outcome.enriched,
      failed: 'error' in outcome ? outcome.error : null,
    },
  })
  if ('error' in outcome) return { error: outcome.error }
  return { ok: true, created: outcome.created, enriched: outcome.enriched }
}

// statusUpdateFailed: rows were changed but the revert could not finish, or could not mark the run reverted; the panel hides
// Undo for it so the message's "do not revert again" cannot be undone by one more click.
export type RevertOut =
  | { ok: true; deleted: number; cleared: number }
  | { error: string; statusUpdateFailed?: true }

export async function revertIdofImport(runId: string): Promise<RevertOut> {
  const g = await gate()
  if ('error' in g) return { error: g.error }
  const admin = createAdminClient()
  const outcome = await revertRun(admin, runId, g.userId)
  if ('error' in outcome) {
    // The cleanup did not finish, or only the run could not be marked reverted: the data change still
    // needs its audit trail, so log it (flagged for which) before returning the error to the client.
    if (outcome.partial) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.import_revert,
        resourceType: 'idof_import_run',
        resourceId: runId,
        metadata: {
          deleted: outcome.partial.deleted,
          cleared: outcome.partial.cleared,
          ...(outcome.partial.unfinished ? { cleanup_unfinished: true } : { status_update_failed: true }),
        },
      })
      return { error: outcome.error, statusUpdateFailed: true }
    }
    return { error: outcome.error }
  }
  await logAuditEvent({
    action: AUDIT_ACTIONS.idof.import_revert,
    resourceType: 'idof_import_run',
    resourceId: runId,
    metadata: { deleted: outcome.deleted, cleared: outcome.cleared },
  })
  return outcome
}
