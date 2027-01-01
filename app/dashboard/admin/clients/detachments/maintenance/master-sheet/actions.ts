'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { canViewSection } from '@/lib/admin-rbac/access'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { AUDIT_ACTIONS, logAuditEventChecked } from '@/lib/audit-log'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadAllLinks } from '@/lib/master-sheet/links'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { MasterSheetAccessError, MasterSheetConfigError, MasterSheetLayoutError } from '@/lib/master-sheet/types'
import { loadLatestRun, readAndSnapshot } from '@/lib/master-sheet/snapshot'
import { runMasterSheetCheck } from '@/lib/master-sheet/run-check'
import { loadUniformCanon } from '@/lib/master-sheet/load-inputs'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { importErrorText, linkErrorText, suggestPairs, type PairDetachment } from '@/lib/master-sheet/pairing'
import { buildImportPreview, toPreviewItems, type DetachmentSpecRow, type ImportPreviewRow, type LinkRow } from '@/lib/master-sheet/import-plan'
import { IMPORT_FIELD_KEYS, type ImportField } from '@/lib/master-sheet/fields'

const LABEL = 'Master sheet check'
const PAGE = '/dashboard/admin/clients/detachments/maintenance/master-sheet'
const READ_COOLDOWN_MS = 60_000

const SPEC_COLS = 'id, name, status, client_id, batch_id, reliever_ratio, min_years_experience, height_req, lady_guard_required, lg_height_req, education_req, uniform_type, ppe_exposed, ojt_allowance, additional_req, final_interview_by, ojt_days, city, area, clients(name)'

// The edit gate AND the view gate (the page is view-gated, and an editor restricted from reading Clients must not get rows back through
// an action), then the shared per-user rate limit (every action here reads the sheet or writes through a definer RPC).
async function editGate() {
  const g = await requireAdminSectionEdit('clients', LABEL)
  if (!g.ok) return g
  if (!canViewSection(g.access, 'clients')) return { ok: false as const, error: `Only admins who can view Clients can use the ${LABEL.toLowerCase()}` }
  const rl = await rateGate('default_server_action', `user:${g.access.userId}`, { userId: g.access.userId, resourceType: 'master_sheet' })
  if (!rl.allowed) return { ok: false as const, error: rateLimitError(rl, 'default_server_action').message }
  return g
}

// Reading the sheet can fail in ways staff can act on; those messages are ours. Anything else is a fixed text.
function readFailure(e: unknown): string {
  if (e instanceof MasterSheetAccessError || e instanceof MasterSheetConfigError || e instanceof MasterSheetLayoutError) return e.message
  return 'Could not read the sheet. Try again.'
}

async function recentRun(admin: ReturnType<typeof createAdminClient>): Promise<boolean> {
  const since = new Date(Date.now() - READ_COOLDOWN_MS).toISOString()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin as any).from('master_sheet_runs').select('id').gte('started_at', since).limit(1)
  return (data?.length ?? 0) > 0
}

/**
 * "Check now": one check per minute (and never two at once): reads the sheet, compares it with the app and publishes the differences.
 * The same code as the daily cron; the read it makes is also the latest read the pairing and import use.
 */
export async function checkNow(): Promise<{ ok: true; runId: string; open: number; resolved: number } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  const admin = createAdminClient()
  if (await recentRun(admin)) {
    // Someone (or the cron) has just read the sheet: the client no longer refreshes after Check now, so this answer carries that newer read (#2916).
    revalidatePath(PAGE)
    return { error: 'The sheet was read less than a minute ago — wait a moment.' }
  }
  try {
    const res = await runMasterSheetCheck(admin, 'manual', gate.access.userId, getRequestTodayPHT())
    revalidatePath(PAGE)
    if ('skipped' in res) return { error: res.reason === 'running' ? 'A check is already running — wait a moment.' : 'A newer check has already been published.' }
    await logAuditEventChecked({ action: AUDIT_ACTIONS.detachment.master_sheet_read, resourceType: 'master_sheet', metadata: { open: res.open, resolved: res.resolved } })
    return { ok: true, runId: res.runId, open: res.open, resolved: res.resolved }
  } catch (e) {
    revalidatePath(PAGE)
    return { error: readFailure(e) }
  }
}

async function loadPairingInputs() {
  const admin = createAdminClient()
  const { rows, lastOk } = await loadLatestRun(admin)
  const dets = await fetchAllRows<PairDetachment>(() => (admin as any).from('detachments').select('id, name, status, parent_detachment_id, is_main_office')) // eslint-disable-line @typescript-eslint/no-explicit-any
  const links = await loadAllLinks(admin)
  return { rows, dets, links, runId: lastOk?.id ?? null }
}

type Pair = { sheetRowId: string; detachmentId: string }

// The pair / skip / unpair audit rows (who, when, which sheet row, which detachment, the previous target) are written by the RPC itself,
// in its transaction, so a direct RPC call leaves the same trail as this page.

/**
 * Pairs sheet rows to detachments through the link RPC (the user's own session: the database re-checks the edit gate and the
 * pairing rules). mode 'bulk' first re-runs the suggestions on the latest read and sends only pairs that are STILL exact.
 */
export async function confirmPairs(pairs: Pair[], mode: 'bulk' | 'manual' = 'manual'): Promise<{ ok: true; paired: number; skipped: string[] } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  if (!Array.isArray(pairs) || pairs.length === 0) return { error: 'Nothing to pair.' }
  let todo = pairs
  const skipped: string[] = []
  let exactRunId: string | null = null
  try {
    if (mode === 'bulk') {
      const { rows, dets, links, runId } = await loadPairingInputs()
      exactRunId = runId
      const exact = new Map(suggestPairs(rows, dets, links).filter((s) => s.confidence === 'exact').map((s) => [s.sheetRowId, s.candidates[0].id]))
      todo = pairs.filter((p) => {
        const ok = exact.get(p.sheetRowId) === p.detachmentId
        if (!ok) skipped.push(p.sheetRowId)
        return ok
      })
    }
  } catch {
    return { error: 'Could not re-check the suggestions. Try again.' }
  }
  const sb = await createClient()
  let paired = 0
  for (let i = 0; i < todo.length; i++) {
    const p = todo[i]
    // A bulk pair carries the read its exact match came from: a newer successful read (a rename or merge since) makes the database refuse it as stale, and
    // that pair and the rest go back to the staff to review instead of pairing.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (sb as any).rpc('master_sheet_set_link', { p_action: 'pair', p_sheet_row_id: p.sheetRowId, p_detachment_id: p.detachmentId, p_skip_reason: null, ...(mode === 'bulk' ? { p_expected_run_id: exactRunId } : {}) })
    if (error) {
      if (mode === 'bulk' && (error.message ?? '').includes('master_sheet_run_stale')) {
        skipped.push(...todo.slice(i).map((x) => x.sheetRowId))
        break
      }
      revalidatePath(PAGE)
      return { error: linkErrorText(error) }
    }
    paired++
  }
  revalidatePath(PAGE)
  return { ok: true, paired, skipped }
}

async function setLink(action: 'skip' | 'unpair' | 'add_site', sheetRowId: string, reason: string | null, detachmentId: string | null = null): Promise<{ ok: true } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  const sb = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (sb as any).rpc('master_sheet_set_link', { p_action: action, p_sheet_row_id: sheetRowId, p_detachment_id: detachmentId, p_skip_reason: reason })
  if (error) return { error: linkErrorText(error) }
  revalidatePath(PAGE)
  return { ok: true }
}

export async function skipSheetRow(sheetRowId: string, reason: string) {
  return setLink('skip', sheetRowId, reason)
}

/** Adds one more site to a sheet row that already has one (the explicit "Add another site" control; `pair` never does). */
export async function addSite(sheetRowId: string, detachmentId: string) {
  return setLink('add_site', sheetRowId, null, detachmentId)
}

/** `detachmentId` and `skipReason` are what the page showed (a skipped row: no detachment, its reason): the RPC refuses when the saved link is no longer that one. */
export async function unpair(sheetRowId: string, detachmentId: string | null, skipReason: string | null) {
  return setLink('unpair', sheetRowId, skipReason, detachmentId)
}

/**
 * "Looks right" / "Mark all as checked": marks the offered automatic pairs checked through the RPC (the user's own session: the database re-checks the edit gate).
 * Each pair names the link row (linkId) the page showed, so a link replaced since is not marked. Only auto-paired links that are still unchecked change; the page lists exactly those, so a stale list marks nothing it did not show.
 * Returns what THIS call marked: the count, the check's timestamp (the database's text, unchanged) and those links, so the Undo can clear exactly those checks and no other.
 */
export async function markAutoPairsChecked(pairs: (Pair & { linkId: string })[]): Promise<{ ok: true; marked: number; checkedAt: string | null; links: (Pair & { linkId: string })[] } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  if (!Array.isArray(pairs) || pairs.length === 0) return { error: 'Nothing to mark.' }
  const sb = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).rpc('master_sheet_mark_auto_pairs_checked', { p_pairs: pairs.map((p) => ({ id: p.linkId, sheet_row_id: p.sheetRowId, detachment_id: p.detachmentId })) })
  if (error) return { error: linkErrorText(error) }
  revalidatePath(PAGE)
  const marked = typeof data?.count === 'number' ? data.count : 0
  const links: (Pair & { linkId: string })[] = Array.isArray(data?.links)
    ? data.links.filter((l: unknown) => !!l && typeof (l as Record<string, unknown>).linkId === 'string' && typeof (l as Record<string, unknown>).sheetRowId === 'string' && typeof (l as Record<string, unknown>).detachmentId === 'string')
        .map((l: { linkId: string; sheetRowId: string; detachmentId: string }) => ({ linkId: l.linkId, sheetRowId: l.sheetRowId, detachmentId: l.detachmentId }))
    : []
  return { ok: true, marked, checkedAt: typeof data?.checkedAt === 'string' ? data.checkedAt : null, links }
}

/**
 * "Send back to review" / the Undo of "Looks right" and "Mark all as checked": clears the checked state of the offered automatic pairs through the RPC (the user's own
 * session: the database re-checks the edit and view gates). Same list shape as markAutoPairsChecked; `checkedAt` is the check the caller saw (the text the page or the
 * mark gave, unchanged) and only links still carrying exactly that check change, so a stale list, a manual link, a link replaced since (another linkId) or a link
 * re-checked since is left alone. `onlyOwn` (the Undo) also requires the caller to be the one who checked. The pair returns to the review list.
 */
export async function unmarkAutoPairsChecked(pairs: (Pair & { linkId: string })[], checkedAt: string, onlyOwn = false): Promise<{ ok: true; unmarked: number } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  if (!Array.isArray(pairs) || pairs.length === 0 || typeof checkedAt !== 'string' || checkedAt === '') return { error: 'Nothing to send back.' }
  const sb = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).rpc('master_sheet_unmark_auto_pairs_checked', { p_pairs: pairs.map((p) => ({ id: p.linkId, sheet_row_id: p.sheetRowId, detachment_id: p.detachmentId })), p_checked_at: checkedAt, p_only_own: onlyOwn === true })
  if (error) return { error: linkErrorText(error) }
  revalidatePath(PAGE)
  return { ok: true, unmarked: typeof data === 'number' ? data : 0 }
}

/** Reads the sheet fresh and saves what an import would change as a server-owned, one-use preview (2 hours). */
export async function previewImport(): Promise<{ previewId: string; runId: string; rows: ImportPreviewRow[] } | { error: string }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  const admin = createAdminClient()
  try {
    const { runId, rows } = await readAndSnapshot(admin, 'import', gate.access.userId)
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const links = await loadAllLinks(admin)
    const ids = links.map((l) => l.detachment_id).filter((x): x is string => !!x)
    const dets = await selectAllInChunks<DetachmentSpecRow>(ids, (chunk) => (admin as any).from('detachments').select(SPEC_COLS).in('id', chunk))
    // Every batch, not just the active ones: the preview shows the CURRENT batch number, and only an active batch is a target.
    const uniformCanon = await loadUniformCanon(admin)
    const batches = await fetchAllRows<{ id: string; batch_number: number; active: boolean }>(() => (admin as any).from('payroll_batches').select('id, batch_number, active'))
    const preview = buildImportPreview(rows, links, dets, batches, uniformCanon, await loadClientRequirements(admin))
    const { data, error } = await (admin as any).from('master_sheet_import_previews').insert({ run_id: runId, created_by: gate.access.userId, items: toPreviewItems(preview) }).select('id').single()
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (error || !data) return { error: 'Could not save the preview. Try again.' }
    return { previewId: data.id as string, runId, rows: preview }
  } catch (e) {
    return { error: readFailure(e) }
  }
}

/**
 * Applies the ticked changes: a fresh read first, then ONE call to the definer RPC, which re-checks everything (preview unused,
 * same sheet rows, same links per site, same app values) and writes all-or-nothing. The picks must be whole units; the database refuses a
 * partial lady-guard group.
 */
export async function applyImport(input: {
  previewId: string
  picks: { sheetRowId: string; detachmentId: string; fields: ImportField[] }[]
}): Promise<{ ok: true; updated: number; auditFailed: boolean } | { error: string; stale?: true }> {
  const gate = await editGate()
  if (!gate.ok) return { error: gate.error }
  const picks = Array.isArray(input.picks) ? input.picks : []
  if (!input.previewId || picks.length === 0) return { error: 'Tick at least one change to apply.' }
  // One bad pick refuses the whole request: dropping it would apply the rest and still use up the one-use preview.
  const wellFormed = (p: { sheetRowId?: unknown; detachmentId?: unknown; fields?: unknown } | null) =>
    !!p && typeof p.sheetRowId === 'string' && p.sheetRowId !== '' && typeof p.detachmentId === 'string' && p.detachmentId !== '' && Array.isArray(p.fields) && p.fields.length > 0 && p.fields.every((f) => IMPORT_FIELD_KEYS.includes(f as ImportField))
  if (!picks.every(wellFormed)) return { error: 'The selection does not match the preview — preview again', stale: true }
  let runId: string
  try {
    runId = (await readAndSnapshot(createAdminClient(), 'import', gate.access.userId)).runId
  } catch (e) {
    return { error: readFailure(e) }
  }
  const sb = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (sb as any).rpc('apply_master_sheet_import', {
    p_preview_id: input.previewId,
    p_fresh_run_id: runId,
    p_picks: picks.map((p) => ({ sheet_row_id: p.sheetRowId, detachment_id: p.detachmentId, fields: p.fields })),
  })
  if (error) return importErrorText(error)
  const fields = Number((data as { fields?: number } | null)?.fields ?? 0)
  const detachments = Number((data as { detachments?: number } | null)?.detachments ?? 0)
  const logged = await logAuditEventChecked({ action: AUDIT_ACTIONS.detachment.master_sheet_import, resourceType: 'master_sheet', metadata: { detachments, fields } })
  revalidatePath(PAGE)
  return { ok: true, updated: detachments, auditFailed: !logged }
}
