'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSectionEdit, requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS, auditActorRole } from '@/lib/audit-log'
import { locationFieldsChanged } from '@/lib/detachments/geocode-report'
import { validatePatch, invalidEmails, type RemediationPatch } from '@/lib/detachments/remediation'
import { diffFields } from '@/lib/detachments/diff-fields'
import { selectInChunks, selectAllInChunks } from '@/lib/supabase/chunked-in'
import {
  TERMINATION_COPY, lifecyclePatchProblems, summarizeProblems, mapTerminationDbError, type LifecycleRow,
} from '@/lib/detachments/termination'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { sendIncidentEmail } from '@/lib/email'
import { buildTestIncidentPayload } from '@/lib/detachments/test-incident-email'
import { todayPHT } from '@/lib/datetime/pht'
import { parseDetachmentImport, type ParsedImport } from '@/lib/detachments/import'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { COVERAGE_PATH } from '@/app/dashboard/admin/reports/ci-email-coverage/load'

// ─── Private shared helpers ───────────────────────────────────────────────────

const LIFECYCLE_READ_FAILED = "Couldn't check the stores' dates — try again."

const hasLifecycleDate = (update: Record<string, unknown>) => 'end_date' in update || 'start_date' in update

async function readLifecycleRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  ids: string[],
): Promise<LifecycleRow[]> {
  return selectAllInChunks<LifecycleRow>(
    ids,
    (chunk) => supabase.from('detachments').select('id, name, status, start_date, end_date').in('id', chunk),
    { tiebreak: 'id' },
  )
}

/** The stores' termination-date rules (the DB trigger stays the final word) over already-read rows. null = no problems. */
function lifecycleMessage(rows: LifecycleRow[], update: Record<string, unknown>): string | null {
  // Only the keys actually being changed go in — a present key means "set it".
  const patch: { start_date?: string | null; end_date?: string | null } = {}
  if ('start_date' in update) patch.start_date = update.start_date as string | null
  if ('end_date' in update) patch.end_date = update.end_date as string | null
  const problems = lifecyclePatchProblems(rows, patch, todayPHT())
  return problems.length ? summarizeProblems(problems) : null
}

/**
 * Early, friendly answer for a start/end date patch. null = no problems (or no date in the patch).
 * Fails CLOSED: if the stores can't be read, say so and let the caller write nothing.
 */
async function lifecycleProblems(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  ids: string[],
  update: Record<string, unknown>,
): Promise<string | null> {
  if (!hasLifecycleDate(update)) return null
  let rows: LifecycleRow[]
  try {
    rows = await readLifecycleRows(supabase, ids)
  } catch (e) {
    console.error('[data-completeness] lifecycle read failed:', e)
    return LIFECYCLE_READ_FAILED
  }
  return lifecycleMessage(rows, update)
}

/** Our trigger text becomes user copy; raw Postgres text for a rule we own does not leak. Unrelated failures keep their message. */
function dbErrorText(error: { code?: string | null; message?: string | null }): string {
  const mapped = mapTerminationDbError(error)
  if (mapped === TERMINATION_COPY.generic && !['23514', '42501'].includes(error.code ?? '')) return error.message ?? mapped
  return mapped
}

/**
 * Pre-read current detachment values, conditionally set geocode_stale, then
 * apply the (possibly mutated) update to the DB.
 *
 * - diffKeys   captured BEFORE geocode_stale is injected so audit diffs cover
 *              only the caller's intended fields.
 * - update     may be mutated in-place (geocode_stale: true added when needed).
 * - before     is null when the pre-read returned no row — callers treat this
 *              as "no diff available" and emit an empty changes array.
 *
 * Returns { ok, before, diffKeys } on success or { error } on DB failure.
 */
async function applyDetachmentPatch(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  id: string,
  update: Record<string, unknown>,
): Promise<{ ok: true; before: Record<string, unknown> | null; diffKeys: string[] } | { error: string }> {
  // Capture the keys being patched before geocode_stale is possibly added.
  const diffKeys = Object.keys(update)

  // Always fetch current values for diff + geocode check in a single round-trip.
  // geoExtraCols are needed for locationFieldsChanged even when not being patched.
  const geoExtraCols = ['name', 'address_2', 'city', 'area', 'geocode_source']
  const selectCols = [...new Set([...diffKeys, ...geoExtraCols])].join(', ')
  // The patched fields can be contact fields, which the server reads: every caller has passed the Clients edit gate.
  const { data: cur, error: curError } = await (createAdminClient() as any)
    .from('detachments')
    .select(selectCols)
    .eq('id', id)
    .single()

  if (curError) return { error: dbErrorText(curError) }

  // If the street address changed and the row isn't manually pinned, mark it stale
  // so the batch geocoder re-resolves it (mirrors updateDetachment's behaviour).
  if (cur && 'address_1' in update && cur.geocode_source !== 'manual'
      && locationFieldsChanged(cur as never, { ...cur, address_1: update.address_1 } as never)) {
    update.geocode_stale = true
  }

  const { error } = await (supabase as any).from('detachments').update(update).eq('id', id)
  if (error) return { error: dbErrorText(error) }

  return { ok: true, before: (cur as Record<string, unknown> | null) ?? null, diffKeys }
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export async function patchDetachmentFields(
  id: string,
  patch: RemediationPatch,
  // CoverageEditors router.refresh()es on success, so it passes revalidate:false
  // (one render per click). The remediation table updates optimistically and has
  // no refresh, so the default keeps revalidating for it.
  opts: { revalidate?: boolean } = {},
): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'edit detachment master data')
  if (!gate.ok) return { error: gate.error }
  if (!id) return { error: 'Missing detachment id' }

  const v = validatePatch(patch)
  if ('error' in v) return { error: v.error }
  const update = v.update

  const supabase = await createClient()

  const problem = await lifecycleProblems(supabase, [id], update)
  if (problem) return { error: problem }

  const result = await applyDetachmentPatch(supabase, id, update)
  if ('error' in result) return { error: result.error }
  const { before, diffKeys } = result

  // Build before/after diff — only include fields whose value actually changed.
  const changes = before ? diffFields(before, update, diffKeys) : []

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.data_remediation,
    resourceType: 'detachment',
    resourceId: id,
    metadata: { fields: changes.map((c) => c.field), changes },
  })

  if (opts.revalidate !== false) {
    revalidatePath(DATA_COMPLETENESS_HREF)
    // The CI Email Coverage report renders the same fields — keep it fresh.
    revalidatePath(COVERAGE_PATH)
  }
  return { ok: true }
}

export async function importDetachmentFields(
  rows: { id: string; patch: RemediationPatch }[],
): Promise<{ ok: true; applied: number; failed: { id: string; error: string }[] } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'bulk-import detachment field edits')
  if (!gate.ok) return { error: gate.error }

  if (rows.length > 1000) return { error: 'Too many rows (max 1000).' }

  const supabase = await createClient()
  let applied = 0
  const failed: { id: string; error: string }[] = []

  // Validate + normalise every row up front, then read ALL date-bearing stores in one chunked
  // pre-read (no per-row reads). If that read fails, date-bearing rows fail closed (nothing
  // written for them) while the other rows still apply and the report/audit still run.
  const validated = rows.map((row) => ({ id: row.id, v: validatePatch(row.patch) }))
  const dateIds = [...new Set(validated.filter((r) => 'update' in r.v && hasLifecycleDate(r.v.update)).map((r) => r.id))]
  let lifecycleById: Map<string, LifecycleRow> | null = new Map()
  if (dateIds.length > 0) {
    try {
      lifecycleById = new Map((await readLifecycleRows(supabase, dateIds)).map((r) => [r.id, r]))
    } catch (e) {
      console.error('[data-completeness] import lifecycle pre-read failed:', e)
      lifecycleById = null
    }
  }

  for (const { id, v } of validated) {
    // On a validation failure record the error and skip this row.
    if ('error' in v) {
      failed.push({ id, error: v.error })
      continue
    }

    if (hasLifecycleDate(v.update)) {
      const current = lifecycleById?.get(id)
      const problem = lifecycleById === null
        ? LIFECYCLE_READ_FAILED
        : current ? lifecycleMessage([current], v.update) : null // unknown id: the update below matches nothing, as before
      if (problem) {
        failed.push({ id, error: problem })
        continue
      }
    }

    // Pre-read → geocode_stale → DB update (uses the normalised v.update).
    const result = await applyDetachmentPatch(supabase, id, v.update)
    if ('error' in result) {
      failed.push({ id, error: result.error })
      continue
    }

    const { before, diffKeys } = result
    const changes = before ? diffFields(before, v.update, diffKeys) : []

    // Per-row audit — same canonical shape as patchDetachmentFields.
    // Wrapped in try/catch: an audit failure must not mark a committed row as
    // failed (the data write already succeeded).
    try {
      await logAuditEvent({
        action: AUDIT_ACTIONS.detachment.data_remediation,
        resourceType: 'detachment',
        resourceId: id,
        metadata: { fields: changes.map((c) => c.field), changes },
      })
    } catch (e) {
      console.error('[audit] importDetachmentFields per-row audit failed:', e)
    }

    applied++
  }

  // One summary audit row covering the entire import run (no resourceId).
  if (applied > 0) {
    try {
      await logAuditEvent({
        action: AUDIT_ACTIONS.detachment.data_remediation,
        metadata: { import: true, count: applied },
      })
    } catch (e) {
      console.error('[audit] importDetachmentFields summary audit failed:', e)
    }
  }

  // No revalidatePath here: ImportDialog router.refresh()es on success and on a rejected call.
  return { ok: true, applied, failed }
}

export async function bulkPatchDetachmentFields(
  ids: string[],
  patch: RemediationPatch,
): Promise<{ ok: true; count: number } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'bulk-edit detachment fields')
  if (!gate.ok) return { error: gate.error }

  if (!ids?.length) return { error: 'No sites selected' }
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length > 500) return { error: 'Too many sites selected (max 500)' }

  // Street address is per-site unique — reject bulk edits of this field.
  if (patch.address_1 !== undefined) return { error: 'Street address must be edited per-site, not in bulk' }

  const v = validatePatch(patch)
  if ('error' in v) return { error: v.error }
  const update = v.update

  const supabase = await createClient()

  // Validation problems refuse the whole batch (no partial apply); only genuine write errors report partial progress.
  const problem = await lifecycleProblems(supabase, uniqueIds, update)
  if (problem) return { error: problem }

  // Capture diff keys before any mutation.
  const diffKeys = Object.keys(update)

  // Pre-fetch current values for every target ID so we can build per-row diffs
  // after the update. Chunked ≤50 to avoid URL-length limits.
  const beforeRows = await selectInChunks(
    uniqueIds,
    (chunk) => (createAdminClient() as any)
      .from('detachments')
      .select(['id', ...diffKeys].join(', '))
      .in('id', chunk),
  )
  const beforeMap = new Map<string, Record<string, unknown>>(
    (beforeRows as any[]).map((r) => [r.id as string, r as Record<string, unknown>]),
  )

  // Chunk into groups of ≤50 to avoid URL-length limits on .in() filters.
  const chunks: string[][] = []
  for (let i = 0; i < uniqueIds.length; i += 50) chunks.push(uniqueIds.slice(i, i + 50))

  // Serial loop with early-exit: deterministic commit order, partial-failure reporting.
  // Track the IDs that were actually written (not just a count) for per-row audit rows.
  const appliedIds: string[] = []
  let failMsg: string | null = null
  for (const c of chunks) {
    const { error } = await (supabase as any).from('detachments').update(update).in('id', c)
    if (error) { failMsg = dbErrorText(error); break }
    appliedIds.push(...c)
  }

  // Emit per-detachment audit rows for every ID that was actually committed.
  // One batch INSERT via the admin client to avoid 500 round-trips.
  if (appliedIds.length > 0) {
    revalidatePath(DATA_COMPLETENESS_HREF)
    revalidatePath(COVERAGE_PATH)

    try {
      if (hasAdminClient()) {
        // Resolve actor once for all rows.
        const { data: { user } } = await supabase.auth.getUser()
        const actorId    = user?.id   ?? null
        const actorEmail = user?.email?.toLowerCase() ?? null
        const actorRole  = auditActorRole(gate.access.roles)

        const auditRows = appliedIds.map((rowId) => {
          const before  = beforeMap.get(rowId) ?? {}
          const changes = diffFields(before, update, diffKeys)
          return {
            actor_id:      actorId,
            actor_email:   actorEmail,
            actor_role:    actorRole,
            action:        AUDIT_ACTIONS.detachment.data_remediation,
            resource_type: 'detachment',
            resource_id:   rowId,
            ip:            null,
            user_agent:    null,
            metadata:      { fields: changes.map((c) => c.field), changes },
          }
        })

        const { error: auditErr } = await createAdminClient().from('audit_log').insert(auditRows)
        if (auditErr) console.error('[audit] bulk per-row insert failed', { error: auditErr })
      }
    } catch (e) {
      console.error('[audit] bulk per-row insert unexpected error:', e)
    }
  }

  if (failMsg) {
    return {
      error: appliedIds.length > 0
        ? `Applied to ${appliedIds.length} of ${uniqueIds.length} sites, then stopped: ${failMsg}. Refresh and re-run to finish the rest.`
        : failMsg,
    }
  }
  return { ok: true, count: appliedIds.length }
}

export async function parseDetachmentImportAction(
  csv: string,
): Promise<{ ok: true; result: ParsedImport } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'preview a detachment import')
  if (!gate.ok) return { error: gate.error }

  const supabase = await createClient()
  const { data: list, error } = await (supabase as any)
    .from('detachments')
    .select('id, name, client_id')
    .in('status', ['operational', 'single_post'])
  if (error) return { error: error.message }

  const result = parseDetachmentImport(csv, list ?? [])
  return { ok: true, result }
}

export async function sendTestIncidentEmail(
  id: string,
  recipients: string[],
): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'send a test incident email')
  if (!gate.ok) return { error: gate.error }
  if (!id) return { error: 'Missing detachment id' }

  const list = [...new Set(recipients.map((e) => e.trim()).filter(Boolean))]
  if (list.length === 0) return { error: 'Add at least one recipient first.' }
  const bad = invalidEmails(list)
  if (bad.length) return { error: `Not a valid email: ${bad.join(', ')}` }

  // Gate the flag + key ourselves for a friendlier message — sendIncidentEmail also refuses, with a terser one.
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true')
    return { error: 'Email notifications are disabled (EMAIL_NOTIFICATIONS_ENABLED is off).' }
  if (!process.env.RESEND_API_KEY)
    return { error: 'Email provider not configured (RESEND_API_KEY missing).' }

  const supabase = await createClient()
  const { data: det } = await (supabase as any)
    .from('detachments').select('name').eq('id', id).maybeSingle()

  const reportUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  const res = await sendIncidentEmail({
    ...buildTestIncidentPayload({
      detachmentName: det?.name ?? null, recipients: list, reportUrl, dateISO: todayPHT(),
    }),
    ignorePause: true, // diagnostic — must work even while emails are paused
    kind: 'incident.test_copy',
  })
  if (!res.ok) return { error: res.error ?? 'Email failed to send.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.data_remediation,
    resourceType: 'detachment', resourceId: id,
    metadata: { test_email: true, recipients: list.length },
  })
  return { ok: true }
}

/**
 * Accept the auto-proposed attendance-filing-start dates for the given sites.
 *
 * Every site that has ever filed attendance was seeded with a proposal (the
 * earliest DTR row, `source='inferred'`) by migration 20260818140000. Reviewing
 * ~200 of those one date-picker at a time would be busywork, so this flips the
 * ones a human agrees with to 'confirmed' in a batch, leaving each site's own
 * date untouched.
 *
 * Sites with no proposed date are skipped rather than rejected — "confirmed"
 * must never mean "confirmed nothing". They need a real date typed in, which is
 * what the inline editor is for.
 */
export async function confirmDtrFilingStart(
  ids: string[],
): Promise<{ ok: true; count: number; skipped: number } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  if (!ids?.length) return { error: 'No sites selected' }
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length > 500) return { error: 'Too many sites selected (max 500)' }

  const supabase = await createClient()

  // Only rows that actually carry a date are eligible. Chunked ≤50 to stay
  // under the PostgREST URL-length limit.
  const candidates = await selectInChunks<{ id: string; dtr_filing_start_date: string | null }>(
    uniqueIds,
    (chunk) => (supabase as any)
      .from('detachments')
      .select('id, dtr_filing_start_date')
      .in('id', chunk),
  )
  const eligible = candidates.filter((r) => r.dtr_filing_start_date != null).map((r) => r.id)
  const skipped = uniqueIds.length - eligible.length
  if (eligible.length === 0) {
    return { error: 'None of the selected sites have a proposed date to confirm.' }
  }

  const chunks: string[][] = []
  for (let i = 0; i < eligible.length; i += 50) chunks.push(eligible.slice(i, i + 50))

  const appliedIds: string[] = []
  let failMsg: string | null = null
  for (const c of chunks) {
    const { error } = await (supabase as any)
      .from('detachments')
      .update({ dtr_filing_start_source: 'confirmed' })
      .in('id', c)
    if (error) { failMsg = error.message; break }
    appliedIds.push(...c)
  }

  if (appliedIds.length > 0) {
    revalidatePath(DATA_COMPLETENESS_HREF)
    try {
      if (hasAdminClient()) {
        const { data: { user } } = await supabase.auth.getUser()
        const auditRows = appliedIds.map((rowId) => ({
          actor_id:      user?.id ?? null,
          actor_email:   user?.email?.toLowerCase() ?? null,
          actor_role:    auditActorRole(gate.access.roles),
          action:        AUDIT_ACTIONS.detachment.data_remediation,
          resource_type: 'detachment',
          resource_id:   rowId,
          ip:            null,
          user_agent:    null,
          metadata:      {
            fields: ['dtr_filing_start_source'],
            changes: [{ field: 'dtr_filing_start_source', before: 'inferred', after: 'confirmed' }],
          },
        }))
        const { error: auditErr } = await createAdminClient().from('audit_log').insert(auditRows)
        if (auditErr) console.error('[audit] confirm filing-start insert failed', { error: auditErr })
      }
    } catch (e) {
      console.error('[audit] confirm filing-start unexpected error:', e)
    }
  }

  if (failMsg) {
    return { error: `Confirmed ${appliedIds.length} of ${eligible.length} — then failed: ${failMsg}` }
  }
  return { ok: true, count: appliedIds.length, skipped }
}
