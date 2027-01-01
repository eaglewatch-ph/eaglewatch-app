'use server'

import { revalidatePath } from 'next/cache'
import * as XLSX from 'xlsx'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { requireSectionEdit, passesSectionView } from '@/lib/admin-rbac/require'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { logAuditEvent, resolveAuditContext, AUDIT_ACTIONS } from '@/lib/audit-log'
import { parseOrgChartXlsx } from '@/lib/mcdo-stores/import/parse-xlsx'
import { parseFlatStores } from '@/lib/mcdo-stores/import/parse-flat'
import { computeImportPlan, presentUnchangedIds } from '@/lib/mcdo-stores/import/diff'
import { IMPORT_FIELDS, conflictSeen, type NormalizedStoreRow, type ExistingStore, type ImportPlan, type ConflictDecision, type ParseWarning, type ImportField, type LayoutSuspectSheet } from '@/lib/mcdo-stores/import/types'
import { markPreviousDrops } from '@/lib/mcdo-stores/import/column-blanking'
import { insertCols, updateCols, recodeCols } from '@/lib/mcdo-stores/import/write-cols'
import { emailDomainWarnings } from '@/lib/mcdo-stores/import/email-hints'
import { applyRevision, type RevisionOp } from '@/lib/mcdo-stores/import/revise'
import { type PreImage } from '@/lib/mcdo-stores/import/revert'
import { buildImportNotices, readImportNotices } from '@/lib/mcdo-stores/import/notices'
import { deliverImportNotices } from '@/lib/mcdo-stores/import/notice-outbox'
import { resolveFileSaved, compareWithLive, type FileSaved, type FileDateBasis, type OlderFile } from '@/lib/mcdo-stores/import/file-date'
import { loadLiveAsOf, liveAsOfFrom, newestManualEdit } from '@/lib/mcdo-stores/import/live-asof'
import { rankCandidates, type StoreLite } from '@/lib/mcdo-stores/match'
import { resolveDerivedForDetachments } from '@/lib/mcdo-stores/derived'
import { invalidateMcdoSendsForDetachments } from '@/lib/mcdo-stores/mcdo-sends'
import { commitReleaseDetachmentIds, revertReleaseDetachmentIds } from '@/lib/mcdo-stores/import/release'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { DEADLOCK, rpcRetryOnDeadlock } from '@/lib/mcdo-stores/rpc-deadlock-retry'

const STORES_PATH = '/dashboard/reports/securityassistant/mcdonalds/stores'
const IMPORT_PATH = `${STORES_PATH}/import`
const BUCKET = 'mcdo-org-charts'
const MAX_ROWS = 5000

type ParseResultOut = { ok: true; importId: string; plan: ImportPlan; payloadRev: number } | { error: string }

export type ImportMatch = {
  detachment: { id: string; name: string }
  store: { id: string; store_code: string; store_name: string }
  score: number
  saName: string | null
}
export type ImportMatches = { high: ImportMatch[]; medium: ImportMatch[] }

type CommitResultOut =
  | { ok: true; counts: Record<string, number>; matches: ImportMatches; /** The plan that was committed (the done screen's CSV). */ plan: ImportPlan }
  | { error: string; needConfirm?: boolean; needConfirmOlder?: boolean; /** With needConfirmOlder: what the preview must show so the operator can acknowledge. */ olderFile?: OlderFile
      /** With a refusal that needs a new review: the preview as it is now, and the payload revision it was built from. */ plan?: ImportPlan; payloadRev?: number }

type StoredPayload = {
  rows: NormalizedStoreRow[]
  warnings: ParseWarning[]
  absentFields: ImportField[]
  presenceBasis: 'header' | 'inferred'
  layoutSuspectSheets: LayoutSuspectSheet[]
  heldOutKeys: string[]
  zeroStoreSheets: string[]
  /** storeKey()s of file rows the operator forced to import as new stores. */
  forceNewKeys: string[]
  /** When the uploaded file was saved, and where that date came from. null = unknown (no warning). */
  fileSavedAt: string | null
  fileDateBasis: FileDateBasis | null
}

// Tolerant reader: parsed_payload was historically a bare NormalizedStoreRow[],
// then { rows, warnings }, then + column presence, and now + the layout-guard
// result. An import row written before any of those degrades to the
// conservative default — no proven-absent columns, no suspect tabs, nothing
// held out — which is exactly the pre-guard behaviour.
function readPayload(raw: unknown): StoredPayload {
  if (Array.isArray(raw)) {
    return { rows: raw as NormalizedStoreRow[], warnings: [], absentFields: [], presenceBasis: 'inferred', layoutSuspectSheets: [], heldOutKeys: [], zeroStoreSheets: [], forceNewKeys: [], fileSavedAt: null, fileDateBasis: null }
  }
  const p = (raw ?? {}) as Partial<StoredPayload>
  return {
    rows: p.rows ?? [],
    warnings: p.warnings ?? [],
    absentFields: p.absentFields ?? [],
    presenceBasis: p.presenceBasis ?? 'inferred',
    layoutSuspectSheets: p.layoutSuspectSheets ?? [],
    heldOutKeys: p.heldOutKeys ?? [],
    zeroStoreSheets: p.zeroStoreSheets ?? [],
    forceNewKeys: p.forceNewKeys ?? [],
    fileSavedAt: p.fileSavedAt ?? null,
    fileDateBasis: p.fileDateBasis ?? null,
  }
}

const savedOf = (p: Pick<StoredPayload, 'fileSavedAt' | 'fileDateBasis'>): FileSaved | null =>
  p.fileSavedAt && p.fileDateBasis ? { fileSavedAt: p.fileSavedAt, basis: p.fileDateBasis } : null

// Is the file older than the live store data? ok:false = the live date could not be read. An unknown file
// date is never a warning (nothing to compare).
async function olderFileFor(admin: ReturnType<typeof createAdminClient>, saved: FileSaved | null): Promise<{ ok: true; olderFile: OlderFile | null } | { ok: false }> {
  if (!saved) return { ok: true, olderFile: null }
  const live = await loadLiveAsOf(admin)
  if (!live) return { ok: false }
  return { ok: true, olderFile: compareWithLive(saved, live.imported, live.manualEdit) }
}
const OLDER_FILE_READ_FAILED = 'Could not check whether this file is older than the current store list, so nothing was imported. Please try again.'
const olderFileMessage = () => 'This file is older than the current store list — confirm that you know it is older to proceed.'

async function requireAdminId(userId: string): Promise<boolean> {
  const supabase = await createClient()
  const { data: profile } = await supabase.from('profiles').select('roles, status').eq('id', userId).single<{ roles: string[]; status: string }>()
  return isAdminRole(activeRolesOf(profile))
}

const LOAD_FAILED = 'Could not read the current stores, so nothing was changed. Please try again.'

// null = the read failed: a diff against a partial or empty snapshot would plan every file row as
// "new" (or close every store), so callers must stop. All rows, paged: the table passes 1,000.
async function loadExisting(admin: ReturnType<typeof createAdminClient>): Promise<ExistingStore[] | null> {
  try {
    // pii-read: service-role — callers pass the client built after requireAdminId and requireSectionEdit('reports-sa')
    return await fetchAllRows<ExistingStore>(() => (admin as any).from('mcdo_stores').select(
      'id, store_code, store_name, region, pc, om_name, om_phone, om_email, oc_name, oc_phone, oc_email, rgm_name, rgm_contact, rgm_email, manually_edited, closed_at, source_quarter, last_imported_at, updated_at, detachment_id, edited_at'))
  } catch (e) {
    console.error('[mcdo-import] loading existing stores failed', e)
    return null
  }
}

// Names for the detachments behind plan.newRows[].reusesCodeOf, in one chunked read (hard rule h12).
// Preview-only. A failed read just leaves the names off (the hint still shows the store).
async function withDetachmentNames(admin: ReturnType<typeof createAdminClient>, plan: ImportPlan): Promise<ImportPlan> {
  const ids = [...new Set(plan.newRows.map((n) => n.reusesCodeOf?.detachmentId).filter((d): d is string => !!d))]
  if (ids.length === 0) return plan
  let names: Map<string, string>
  try {
    const rows = await selectAllInChunks<{ id: string; name: string | null }>(
      ids, (chunk) => (admin as any).from('detachments').select('id, name').in('id', chunk))
    names = new Map(rows.filter((d) => d.name).map((d) => [d.id, d.name as string]))
  } catch (e) {
    console.error('[mcdo-import] loading detachment names for the reused-code hint failed', e)
    return plan
  }
  return {
    ...plan,
    newRows: plan.newRows.map((n) => {
      const r = n.reusesCodeOf
      if (!r?.detachmentId) return n
      return { ...n, reusesCodeOf: { ...r, detachmentName: names.get(r.detachmentId) ?? null } }
    }),
  }
}

// ---- parseImport: upload → parse → diff → write preview row ----
export const parseImport = withRateLimit(null, async (user, fd: FormData): Promise<ParseResultOut> => {
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required to import.' }
  // requireAdminId() above proves the role; requireSectionEdit is the
  // classification axis on top — { ok: true } for every non-admin, narrowing
  // only an admin whose classification is read-only on 'reports-sa', the
  // section this McDonald's Stores Import page lives under (writes
  // mcdo_store_imports/mcdo_stores, but the key tracks the calling page).
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const quarter = String(fd.get('quarter') ?? '').trim()
  const file = fd.get('file') as File | null
  if (!quarter) return { error: 'Enter the quarter label (e.g. "August 2026").' }
  if (!file) return { error: 'Choose a file to upload.' }

  const lower = file.name.toLowerCase()
  const isXls = lower.endsWith('.xlsx') || lower.endsWith('.xls')
  const isCsv = lower.endsWith('.csv')
  let parsed
  let workbookDate: Date | null = null
  try {
    if (isXls) {
      const buf = Buffer.from(await file.arrayBuffer())
      // Org-chart vs flat-xlsx: a flat export has a header row with "store_code".
      const wb = XLSX.read(buf, { type: 'buffer' })
      workbookDate = wb.Props?.ModifiedDate ?? wb.Props?.CreatedDate ?? null
      const firstRow = (XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' })[0] ?? []) as string[]
      const looksFlat = firstRow.map((c) => String(c).toLowerCase()).includes('store_code')
      parsed = looksFlat ? parseFlatStores(XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]])) : parseOrgChartXlsx(buf)
    } else if (isCsv) {
      parsed = parseFlatStores(await file.text())
    } else {
      return { error: 'Upload a .xlsx, .xls, or .csv file.' }
    }
  } catch {
    return { error: 'Could not read that file. Make sure it is the org chart or a store export.' }
  }
  if (parsed.rows.length === 0) return { error: 'No store rows found in that file.' }
  if (parsed.rows.length > MAX_ROWS) return { error: `That file has ${parsed.rows.length} rows (max ${MAX_ROWS}).` }

  // When the file was saved: its own properties, else the browser's last-modified, else a date in its name.
  const saved = resolveFileSaved({ workbookDate, browserModified: fd.get('fileLastModified'), fileName: file.name, nowMs: Date.now() })

  const admin = createAdminClient()
  // Parallel: no read depends on another.
  const [existing, prevImport, older] = await Promise.all([
    loadExisting(admin),
    (admin as any).from('mcdo_store_imports')
      .select('source_quarter, columns_present').eq('status', 'committed')
      .order('committed_at', { ascending: false }).limit(1).maybeSingle()
      .then(({ data }: { data: { source_quarter: string; columns_present: { absent?: string[] } | null } | null }) => data),
    olderFileFor(admin, saved),
  ])

  if (!existing) return { error: LOAD_FAILED }

  const computed = computeImportPlan(parsed.rows, existing, {
    quarter,
    warnings: [...parsed.warnings, ...emailDomainWarnings(parsed.rows)],
    absentFields: parsed.absentFields,
    presenceBasis: parsed.presenceBasis,
    heldOutKeys: parsed.heldOutKeys,
    layoutSuspectSheets: parsed.layoutSuspectSheets,
    zeroStoreSheets: parsed.zeroStoreSheets,
    forceNewKeys: [],
  })
  const plan = await withDetachmentNames(admin, computed)
  if (older.ok && older.olderFile) plan.olderFile = older.olderFile
  markPreviousDrops(plan.columnBlanking, prevImport?.columns_present?.absent ?? [], prevImport?.source_quarter ?? null)

  const counts = planCounts(plan)
  // mcdo_store_imports is not yet in the generated Database type; (admin as any) is the
  // established codebase pattern for new tables. Avoid generic type args on `any` chains
  // (TS2347); cast the result instead.
  const { data: rawImp, error } = await (admin as any).from('mcdo_store_imports').insert({
    imported_by: user.id, source_quarter: quarter, status: 'preview',
    parsed_payload: {
      rows: parsed.rows, warnings: parsed.warnings,
      absentFields: parsed.absentFields, presenceBasis: parsed.presenceBasis,
      layoutSuspectSheets: parsed.layoutSuspectSheets, heldOutKeys: parsed.heldOutKeys,
      zeroStoreSheets: parsed.zeroStoreSheets,
      forceNewKeys: [],
      fileSavedAt: saved?.fileSavedAt ?? null, fileDateBasis: saved?.basis ?? null,
    },
    columns_present: {
      present: IMPORT_FIELDS.filter((f) => !parsed.absentFields.includes(f as ImportField)),
      absent: parsed.absentFields,
      basis: parsed.presenceBasis,
    },
    counts,
  }).select('id, payload_rev').single()
  const imp = rawImp as { id: string; payload_rev?: number } | null
  if (error || !imp) return { error: 'Could not start the import. Please try again.' }

  // Store the raw file (best-effort; failure doesn't block preview).
  const path = `${imp.id}/${file.name}`
  await admin.storage.from(BUCKET).upload(path, file, { upsert: false }).then(async ({ error: upErr }) => {
    if (!upErr) await (admin as any).from('mcdo_store_imports').update({ file_path: `${BUCKET}/${path}` }).eq('id', imp.id)
  })

  await logAuditEvent({ action: AUDIT_ACTIONS.mcdo_import.preview, resourceType: 'mcdo_store_import', resourceId: imp.id, metadata: { quarter, counts } })
  // Strip the internal Set before serialising to the client; commitImport recomputes server-side.
  const { _presentKeys: _omit, ...clientPlan } = plan
  return { ok: true, importId: imp.id, plan: clientPlan, payloadRev: imp.payload_rev ?? 0 }
})

// ---- reviseImportPlan: edit/remove/rescue a preview row, re-diff, one compare-and-set write ----
// The write only lands on the revision the operator saw (status preview AND payload_rev = input.payloadRev) and bumps it, so a confirm built from
// another revision is refused by the commit function, and two tabs cannot overwrite each other's edit.
export const reviseImportPlan = withRateLimit(null, async (
  user, input: { importId: string; op: RevisionOp; /** The payload revision the operator is looking at. */ payloadRev: number },
): Promise<{ ok: true; plan: ImportPlan; revisedKeys: string[]; payloadRev: number } | { error: string; plan?: ImportPlan; payloadRev?: number }> => {
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required to import.' }
  // See parseImport for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const admin = createAdminClient()
  // The edit was not saved: say why, and hand back the preview as it is now so the operator edits the current one.
  const conflict = async (): Promise<{ error: string; plan?: ImportPlan; payloadRev?: number }> => {
    const r = await reloadReview(admin, input.importId)
    if (r.kind === 'ok') return { error: REVISE_CONFLICT_TEXT, plan: r.plan, payloadRev: r.payloadRev }
    if (r.kind === 'gone') return { error: r.status ? notPreviewText(r.status) : 'Import not found.' }
    return { error: REVISE_CONFLICT_TEXT }
  }
  const impRes = await readImportRow(admin, input.importId)
  if ('failed' in impRes) return { error: IMPORT_READ_FAILED }
  const imp = impRes.row
  if (!imp) return { error: 'Import not found.' }
  if (imp.status !== 'preview') return { error: notPreviewText(imp.status) }
  // Another tab revised it since this one loaded: apply nothing.
  if (imp.payload_rev !== input.payloadRev) return conflict()

  const { rows, warnings, absentFields, presenceBasis, layoutSuspectSheets, heldOutKeys, zeroStoreSheets, forceNewKeys, fileSavedAt, fileDateBasis } = readPayload(imp.parsed_payload)
  const revised = applyRevision(rows, warnings, input.op, forceNewKeys)
  if ('error' in revised) return { error: revised.error }

  // Read BEFORE saving (as parseImport does): LOAD_FAILED promises nothing was changed.
  // The newest committed import feeds the repeat flag below; read here so its failure also leaves everything unsaved.
  const [existing, newest] = await Promise.all([loadExisting(admin), loadNewestCommitted(admin)])
  if (!existing || 'failed' in newest) return { error: LOAD_FAILED }

  const { data: saved, error: updateErr } = await (admin as any).from('mcdo_store_imports')
    // A revision changes ROWS, never which columns the file carried nor which
    // tabs were withheld: carry both results through untouched.
    .update({ parsed_payload: { rows: revised.rows, warnings: revised.warnings, absentFields, presenceBasis, layoutSuspectSheets, heldOutKeys, zeroStoreSheets, forceNewKeys: revised.forceNewKeys, fileSavedAt, fileDateBasis }, payload_rev: input.payloadRev + 1 })
    .eq('id', imp.id).eq('status', 'preview').eq('payload_rev', input.payloadRev).select('id')
  if (updateErr) return { error: 'Could not save the revision. Please try again.' }
  // Nothing matched: the row was committed, discarded or revised by someone else between the read and the write.
  if (!Array.isArray(saved) || saved.length === 0) return conflict()

  const computed = computeImportPlan(revised.rows, existing, {
    quarter: imp.source_quarter,
    warnings: [...revised.warnings, ...emailDomainWarnings(revised.rows)],
    absentFields, presenceBasis,
    heldOutKeys, layoutSuspectSheets, zeroStoreSheets,
    forceNewKeys: revised.forceNewKeys,
  })
  // Same repeat flag the first preview showed: a revise must not make it vanish.
  markPreviousDrops(computed.columnBlanking, newest.row?.columns_present?.absent ?? [], newest.row?.source_quarter ?? null)
  const plan = await withDetachmentNames(admin, computed)
  const older = await olderFileFor(admin, savedOf({ fileSavedAt, fileDateBasis }))
  if (older.ok && older.olderFile) plan.olderFile = older.olderFile

  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_import.revise, resourceType: 'mcdo_store_import',
    resourceId: imp.id, metadata: { op: input.op.type },
  })

  const { _presentKeys: _omit, ...clientPlan } = plan
  return { ok: true, plan: clientPlan, revisedKeys: revised.revisedKeys, payloadRev: input.payloadRev + 1 }
})

// ---- commitImport: ONE database call (mcdo_import_commit) per attempt ----
// The function locks, re-proves every input (the whole store list as read, the payload revision, the newest committed import), builds the Undo record
// itself and writes everything with the committed mark in one transaction (#2866). This action only reads, plans and sends; it never writes a store.
const STALE_TEXT = 'Store records were changed while you were importing, so nothing was imported. Please press Confirm again.'
const NOTHING_TEXT = 'The import did not go through, so nothing was imported. Please try again.'
const MAYBE_TEXT = 'The import may have finished. Reload the page to check before trying again.'
const LEGACY_TEXT = 'An earlier attempt at an import stopped half-way, so this import cannot run yet. Nothing was imported. Discard the stopped attempt under Import history, then try again.'
const REVIEW_AGAIN_TEXT = 'The preview changed since you reviewed it, so nothing was imported. Check the updated preview, then confirm again.'
const REVISE_CONFLICT_TEXT = 'This preview was changed in another tab, so your edit was not saved. Please try again.'
const BUSY_TEXT = 'Another import confirmation is running. Wait a moment, then reload the page to check before trying again.'
const ALREADY_TEXT = 'This import was already committed.'
const DISCARDED_TEXT = 'This import was discarded. Upload the file again to import it.'
const IMPORT_READ_FAILED = 'Could not read the import, so nothing was imported. Please try again.'
const LOCK_TIMEOUT = '55P03'
const MAX_ATTEMPTS = 3

const notPreviewText = (status: string | null | undefined) => (status === 'discarded' ? DISCARDED_TEXT : ALREADY_TEXT)

type ImportRow = { id: string; status: string; source_quarter: string; parsed_payload: unknown; pre_image: PreImage | null; payload_rev: number }
const IMPORT_COLS = 'id, status, source_quarter, parsed_payload, pre_image, payload_rev'

// null = the row is not there; { failed } = the read failed (never read as "not found").
async function readImportRow(admin: ReturnType<typeof createAdminClient>, id: string): Promise<{ row: ImportRow | null } | { failed: true }> {
  try {
    const { data, error } = await (admin as any).from('mcdo_store_imports').select(IMPORT_COLS).eq('id', id).single()
    if (error && error.code !== 'PGRST116') {
      console.error('[mcdo-import] reading the import row failed', { op: 'read_import', code: typeof error.code === 'string' ? error.code : undefined })
      return { failed: true }
    }
    return { row: (data ?? null) as ImportRow | null }
  } catch (e) {
    console.error('[mcdo-import] reading the import row threw', { op: 'read_import', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
    return { failed: true }
  }
}

// The newest committed import in B1's order (committed_at DESC NULLS LAST, id DESC): its id is what the function compares, its file date feeds the
// older-file rule. ONE query for both, so the two can never come from different moments (REV 2).
type NewestImport = { id: string; committed_at: string | null; file_saved_at: string | null; file_date_basis: FileDateBasis | null; source_quarter: string | null; columns_present: { absent?: string[] } | null }
async function loadNewestCommitted(admin: ReturnType<typeof createAdminClient>): Promise<{ row: NewestImport | null } | { failed: true }> {
  try {
    const { data, error } = await (admin as any).from('mcdo_store_imports')
      .select('id, committed_at, file_saved_at:parsed_payload->>fileSavedAt, file_date_basis:parsed_payload->>fileDateBasis, source_quarter, columns_present')
      .eq('status', 'committed')
      .order('committed_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false })
      .limit(1).maybeSingle()
    if (error) {
      console.error('[mcdo-import] reading the newest committed import failed', { op: 'read_newest', code: typeof error.code === 'string' ? error.code : undefined })
      return { failed: true }
    }
    return { row: (data ?? null) as NewestImport | null }
  } catch (e) {
    console.error('[mcdo-import] reading the newest committed import threw', { op: 'read_newest', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
    return { failed: true }
  }
}

const toClientPlan = (plan: ImportPlan): ImportPlan => { const { _presentKeys: _omit, ...rest } = plan; return rest }

function planFor(imp: Pick<ImportRow, 'source_quarter' | 'parsed_payload'>, existing: ExistingStore[], applyBlanks: ImportField[] | undefined, withWarnings: boolean) {
  const p = readPayload(imp.parsed_payload)
  return computeImportPlan(p.rows, existing, {
    quarter: imp.source_quarter,
    ...(withWarnings ? { warnings: [...p.warnings, ...emailDomainWarnings(p.rows)] } : {}),
    absentFields: p.absentFields, presenceBasis: p.presenceBasis,
    // Without these two the preview spares the withheld stores and the commit closes them: the guard would cause the harm it exists to prevent.
    heldOutKeys: p.heldOutKeys, layoutSuspectSheets: p.layoutSuspectSheets, zeroStoreSheets: p.zeroStoreSheets,
    // Same forced-new rows as the preview showed: preview and commit must agree.
    forceNewKeys: p.forceNewKeys,
    // Re-validated inside computeImportPlan against its OWN classification: the client's opt-in is a request, not an instruction.
    applyBlanks: applyBlanks ?? [],
  })
}

// The preview as it is NOW (what a refused Confirm or Revise hands back so the operator reviews it again), with the revision it was built from.
async function reloadReview(admin: ReturnType<typeof createAdminClient>, importId: string):
  Promise<{ kind: 'ok'; plan: ImportPlan; payloadRev: number } | { kind: 'gone'; status: string | null } | { kind: 'failed' }> {
  const [impRes, existing, newest] = await Promise.all([readImportRow(admin, importId), loadExisting(admin), loadNewestCommitted(admin)])
  if ('failed' in impRes || !existing || 'failed' in newest) return { kind: 'failed' }
  const imp = impRes.row
  if (!imp) return { kind: 'gone', status: null }
  if (imp.status !== 'preview') return { kind: 'gone', status: imp.status }
  const saved = savedOf(readPayload(imp.parsed_payload))
  const live = liveAsOfFrom(newest.row, newestManualEdit(existing))
  const rebuilt = planFor(imp, existing, undefined, true)
  // Same repeat flag the first preview showed: a revise or a refused Confirm must not make it vanish.
  markPreviousDrops(rebuilt.columnBlanking, newest.row?.columns_present?.absent ?? [], newest.row?.source_quarter ?? null)
  const plan = await withDetachmentNames(admin, rebuilt)
  const olderFile = saved ? compareWithLive(saved, live.imported, live.manualEdit) : null
  if (olderFile) plan.olderFile = olderFile
  return { kind: 'ok', plan: toClientPlan(plan), payloadRev: imp.payload_rev }
}

type Rpc = { data: unknown; error: { code?: unknown } | null; status?: number }
// One rpc, deadlock-retried once (a 40P01 victim was rolled back whole); a throw reads as "no database answer".
async function callRpc(admin: ReturnType<typeof createAdminClient>, fn: string, args: Record<string, unknown>): Promise<Rpc> {
  try {
    return await rpcRetryOnDeadlock<Rpc>(() => (admin as any).rpc(fn, args))
  } catch {
    return { data: null, error: { code: '' }, status: 0 }
  }
}
type Verdict = { kind: 'answer'; status: string; data: Record<string, unknown> } | { kind: 'refused'; code: string } | { kind: 'unknown' }
// answer = the function's own jsonb; refused = the database definitely said no (nothing happened); unknown = no readable answer (it may have landed).
function verdictOf(r: Rpc, known: readonly string[]): Verdict {
  if (r.error) {
    return isDefiniteRefusal(r.error, r.status) ? { kind: 'refused', code: typeof r.error.code === 'string' ? r.error.code : '' } : { kind: 'unknown' }
  }
  const s = (r.data as { status?: unknown } | null)?.status
  return typeof s === 'string' && known.includes(s) ? { kind: 'answer', status: s, data: r.data as Record<string, unknown> } : { kind: 'unknown' }
}

const sameIds = (a: string[], b: string[]) => {
  const inB = new Set(b)
  return a.length === b.length && new Set(a).size === a.length && a.every((id) => inB.has(id))
}
const INSERT_COLS = ['store_code', 'store_name', 'region', 'pc', 'om_name', 'om_phone', 'om_email', 'oc_name', 'oc_phone', 'oc_email', 'rgm_name', 'rgm_contact', 'rgm_email'] as const

// The writes of one confirm, in the shape the function takes: one entry per touched EXISTING store (main's step 1-5 payloads), the inserts with ids picked here.
function buildCommitPayload(plan: ImportPlan, existing: ExistingStore[], quarter: string, decisions: ConflictDecision[], now: string) {
  const takeByKey = new Map(decisions.map((d) => [d.key, d.take]))
  const inserts = plan.newRows.map((n) => {
    const cols = insertCols(n.row)
    return { id: crypto.randomUUID(), ...Object.fromEntries(INSERT_COLS.map((k) => [k, cols[k] ?? null])), source_quarter: quarter, last_imported_at: now }
  })
  const writes = new Map<string, Record<string, unknown>>()
  const put = (id: string, set: Record<string, unknown>) => writes.set(id, { ...(writes.get(id) ?? {}), ...set })
  for (const c of [...plan.changedClean, ...plan.reopened]) {
    put(c.id, { ...updateCols(c.row, c.changes, c.recode), closed_at: null, source_quarter: quarter, last_imported_at: now, updated_at: now })
  }
  for (const c of plan.changedConflict) {
    const base: Record<string, unknown> = { closed_at: null, source_quarter: quarter, last_imported_at: now, updated_at: now }
    // A recoded store's new code is written for BOTH choices: it is identity tracking (which chart row is this store), not an operator-editable value.
    Object.assign(base, recodeCols(c.recode))
    if ((takeByKey.get(c.key) ?? 'mine') === 'file') Object.assign(base, updateCols(c.row, c.changes, c.recode), { manually_edited: false })
    put(c.id, base)
  }
  for (const id of presentUnchangedIds(plan, existing)) put(id, { source_quarter: quarter, last_imported_at: now })
  for (const c of plan.closed) put(c.id, { closed_at: now, updated_at: now })
  return { inserts, writes: [...writes].map(([id, set]) => ({ id, set })) }
}

export const commitImport = withRateLimit(null, async (
  user, input: { importId: string; decisions: ConflictDecision[]; confirmClose: boolean; confirmOlder?: boolean; applyBlanks?: ImportField[]; /** The stores the operator saw closing. */ closeIds: string[]; /** The payload revision the operator reviewed. */ payloadRev: number },
): Promise<CommitResultOut> => {
  const startedAt = Date.now()
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required to import.' }
  // See parseImport for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  // The history row is written by the commit function itself, IN the commit transaction (as the Undo's is). The actor is resolved here BEFORE the call: a failed session read resolves to
  // 'anonymous' and the function refuses that role, so refuse first (nothing written, retriable). A role that is no longer admin-tier since the gate is refused too.
  const { actor, ip, userAgent } = await resolveAuditContext()
  const actorRole = actor.role ?? 'system'
  if (!isAdminRole([actorRole]) || actor.id !== user.id) {
    console.error('[commitImport] import commit refused', { op: 'audit_actor' })
    return { error: NOTHING_TEXT }
  }
  const audit = { actor_email: actor.email ?? null, actor_role: actorRole, ip, user_agent: userAgent }

  const admin = createAdminClient()
  // The preview to review again: the stores, the closures or the payload moved since the operator looked.
  const reviewAgain = async (): Promise<CommitResultOut> => {
    const r = await reloadReview(admin, input.importId)
    if (r.kind === 'ok') return { error: REVIEW_AGAIN_TEXT, plan: r.plan, payloadRev: r.payloadRev, needConfirm: r.plan.completeness.closeConfirmRequired }
    if (r.kind === 'gone') return { error: r.status ? notPreviewText(r.status) : 'Import not found.' }
    return { error: LOAD_FAILED }
  }

  // At most three rounds: a `stale` answer means something changed between the reads and the lock, so plan again from fresh reads.
  for (let round = 0; round < MAX_ATTEMPTS; round++) {
    const [impRes, existing, newest] = await Promise.all([readImportRow(admin, input.importId), loadExisting(admin), loadNewestCommitted(admin)])
    if ('failed' in impRes) return { error: IMPORT_READ_FAILED }
    const imp = impRes.row
    if (!imp) return { error: 'Import not found.' }
    // Status before pre_image: a committed row keeps its Undo record.
    if (imp.status !== 'preview') return { error: notPreviewText(imp.status) }
    // An earlier half-applied attempt of the old app: nothing here may build on it.
    if (imp.pre_image) return { error: LEGACY_TEXT }
    if (!existing) return { error: LOAD_FAILED }
    if ('failed' in newest) return { error: OLDER_FILE_READ_FAILED }
    // The operator reviewed another revision of this preview: nothing is applied from it.
    if (input.payloadRev !== imp.payload_rev) return reviewAgain()

    const plan = planFor(imp, existing, input.applyBlanks, false)
    // The repeat flag is stamped at the preview AND here: this plan is rebuilt from the saved file, and the notice below is built from it, so without this a column missing two imports running never escalates.
    markPreviousDrops(plan.columnBlanking, newest.row?.columns_present?.absent ?? [], newest.row?.source_quarter ?? null)
    // Closures are bound to what the operator approved: a store nobody saw closing is never closed.
    if (!sameIds(plan.closed.map((c) => c.id), input.closeIds)) return reviewAgain()
    // A File decision is bound to the field changes the operator saw on that row: a hand edit made to another field since then is never overwritten unseen.
    const conflictByKey = new Map(plan.changedConflict.map((c) => [c.key, c]))
    if (input.decisions.some((d) => d.take === 'file' && conflictByKey.has(d.key) && d.seen !== conflictSeen(conflictByKey.get(d.key)!.changes))) return reviewAgain()
    if (plan.completeness.closeConfirmRequired && !input.confirmClose) {
      return { error: `This will close ${plan.closed.length} stores — confirm to proceed.`, needConfirm: true }
    }

    // An older file would roll stores back to what they held before: the operator must say they know. Enforced here, every round, from the SAME reads
    // the function is about to re-prove (the newest import and the hand edits come from the rows read above).
    const saved = savedOf(readPayload(imp.parsed_payload))
    const live = liveAsOfFrom(newest.row, newestManualEdit(existing))
    const olderFile = saved ? compareWithLive(saved, live.imported, live.manualEdit) : null
    if (olderFile && !input.confirmOlder) return { error: olderFileMessage(), needConfirmOlder: true, olderFile }

    const now = new Date().toISOString()
    const { inserts, writes } = buildCommitPayload(plan, existing, imp.source_quarter, input.decisions, now)
    const counts = planCounts(plan)
    const attempt = crypto.randomUUID()
    const absentFields = readPayload(imp.parsed_payload).absentFields
    // What this commit owes its readers, recorded by the function in the commit transaction and delivered afterwards. Round-tripped through the strict reader: a record the
    // reader would refuse never reaches the database (nothing imported; the log carries only the op).
    const notices = buildImportNotices(plan, input.decisions, existing, imp.source_quarter)
    if (!readImportNotices(JSON.parse(JSON.stringify(notices)))) {
      console.error('[commitImport] import commit refused', { op: 'notices_build' })
      return { error: NOTHING_TEXT }
    }
    const args = {
      p_import_id: imp.id, p_attempt: attempt, p_payload_rev: imp.payload_rev, p_latest_import_id: newest.row?.id ?? null,
      p_snapshot: existing, p_inserts: inserts, p_writes: writes, p_counts: counts,
      p_columns_present: {
        present: IMPORT_FIELDS.filter((f) => !absentFields.includes(f as ImportField)),
        absent: absentFields,
        basis: readPayload(imp.parsed_payload).presenceBasis,
      },
      p_actor: user.id, p_audit: audit, p_notices: notices,
    }
    const known = ['committed', 'stale', 'payload_changed', 'not_preview', 'legacy_partial'] as const
    let v = verdictOf(await callRpc(admin, 'mcdo_import_commit', args), known)

    // No readable answer: the call may have landed. Send it ONCE more with the same attempt and payload: the function answers `committed` again for a row
    // this attempt committed, and waits on its lock for an original still running. A replay that hits the lock timeout is sent once more (two waits
    // outlast the original's own statement timeout); a replay that still has no answer is judged from the row.
    if (v.kind === 'unknown') {
      console.error('[commitImport] import commit answer lost', { op: 'commit_lost' })
      v = verdictOf(await callRpc(admin, 'mcdo_import_commit', args), known)
      if (v.kind === 'refused' && v.code === LOCK_TIMEOUT) v = verdictOf(await callRpc(admin, 'mcdo_import_commit', args), known)
      // A refusal of the replay says nothing about the FIRST call (it may have committed before a 57014 or 53300 cut the replay short): any non-answer is judged from the row.
      if (v.kind !== 'answer') {
        const read = await readCommitAttempt(admin, imp.id, attempt)
        if (read === 'mine') return await afterCommit(admin, { plan, existing, imp, counts, input, startedAt })
        if (read === 'other') return { error: ALREADY_TEXT }
        return { error: MAYBE_TEXT }
      }
    }
    if (v.kind === 'refused') {
      console.error('[commitImport] import commit refused', { op: 'commit', code: v.code || undefined })
      return { error: v.code === LOCK_TIMEOUT ? BUSY_TEXT : NOTHING_TEXT }
    }
    switch (v.status) {
      case 'committed': return await afterCommit(admin, { plan, existing, imp, counts, input, startedAt })
      case 'stale': continue
      case 'payload_changed': return reviewAgain()
      case 'legacy_partial': return { error: LEGACY_TEXT }
      default: return { error: notPreviewText(typeof v.data.import_status === 'string' ? v.data.import_status : null) }
    }
  }
  return { error: STALE_TEXT }
})

// Whose commit is on the row: 'mine' = this attempt's (success, once), 'other' = another attempt or a later status, 'unknown' = still a preview or unreadable.
async function readCommitAttempt(admin: ReturnType<typeof createAdminClient>, importId: string, attempt?: string): Promise<'mine' | 'other' | 'unknown'> {
  try {
    const { data, error } = await (admin as any).from('mcdo_store_imports').select('status, commit_attempt').eq('id', importId).single()
    if (error || !data) return 'unknown'
    const row = data as { status: string; commit_attempt: string | null }
    if (row.status === 'preview') return 'unknown'
    return row.status === 'committed' && row.commit_attempt === attempt ? 'mine' : 'other'
  } catch {
    return 'unknown'
  }
}

// What follows a commit that is known to have landed: the held-UIR re-check, the notice delivery, the match list. The history row and the owed notices are already in the
// database (written by the commit function in its own transaction); delivery is claimed per import (notice-outbox.ts), so a second caller, the cron sweep included, never repeats an item.
async function afterCommit(admin: ReturnType<typeof createAdminClient>, ctx: {
  plan: ImportPlan; existing: ExistingStore[]; imp: ImportRow; counts: Record<string, number>
  input: { decisions: ConflictDecision[] }; startedAt: number
}): Promise<CommitResultOut> {
  const { plan, existing, imp, counts, input, startedAt } = ctx

  // closed_at / region / PC / RGM changes can release or newly hold approved UIRs of the linked posts: re-check the
  // unlocked send rows (best effort, never fails the import; the hourly hold sweep is the backstop).
  await invalidateMcdoSendsForDetachments(admin, commitReleaseDetachmentIds(plan, existing, input.decisions), 'store_edited')

  // Deliver what the commit owes (never fails the commit; the mcdo-form-send cron delivers whatever is left). Items are started only in this action's first 20 s and only while >= 20 s
  // remain of its 60 s, so a slow notifier cannot be killed mid-item by the platform limit.
  try {
    const t = Date.now()
    await deliverImportNotices(admin, imp.id, { startItemsUntil: Math.min(t + 20_000, startedAt + 40_000) })
  } catch (e) {
    console.error('[commitImport] notice delivery failed', { op: 'notices_deliver', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
  }

  const matches = await computeHighConfidenceMatches(admin)
  revalidatePath(STORES_PATH)
  revalidatePath(IMPORT_PATH)
  // The committed plan, for the done screen's CSV (the preview it replaces may be older).
  return { ok: true, counts, matches, plan: toClientPlan(await withDetachmentNames(admin, plan)) }
}

const UNDO_NOT_RUN = 'The undo could not run, so nothing was undone. Please try again.'
const UNDO_MAYBE = 'The undo may have finished. Reload the page to check before trying again.'
type RevertResultOut = { ok: true; counts: { deleted: number; restored: number; detachmentsSkipped: number } } | { error: string }

// ---- revertImport: undo the latest committed import using its pre-image, as ONE database call (mcdo_import_revert) ----
// The function takes the same advisory lock as the commit, so a commit can never land mid-Undo; it deletes the inserted stores and restores the
// updated ones in one transaction, or does neither. This action keeps the gates, the reference check, and the READ-ONLY look-ups that tell which posts
// need their held sends re-checked and how many linked detachments the restore leaves alone.
export const revertImport = withRateLimit(null, async (user, importId: string): Promise<RevertResultOut> => {
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required.' }
  // See parseImport for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const admin = createAdminClient()
  const { data: rawRow } = await (admin as any).from('mcdo_store_imports')
    .select('id, status, committed_at, pre_image').eq('id', importId).single()
  const row = rawRow as { id: string; status: string; committed_at: string | null; pre_image: PreImage | null } | null
  if (!row) return { error: 'Import not found.' }
  if (row.status !== 'committed') return { error: row.status === 'reverted' ? 'This import was already undone.' : 'Only a committed import can be undone.' }
  if (!row.pre_image || !row.committed_at) return { error: 'This import predates undo support and cannot be undone automatically.' }

  const pre = row.pre_image
  // Forward-safety: only the v1 pre-image shape is understood here. A future capture version must ship its own restore logic rather than be misapplied.
  if (pre.version !== 1) return { error: 'This import was captured by a newer importer and cannot be undone here.' }
  // 0. Refuse BEFORE the call when an inserted store is still in use as a roving post's store or as a report's picked store: those foreign keys are RESTRICT
  // (migration 20261228100200), so the function would refuse anyway; this names the blocker. A list entry the admin can remove; a report's pick is kept as
  // history when its store leaves the list, so a pick alone cannot be cleared and the import stays un-undoable while a report points at the store.
  if (pre.inserted.length) {
    try {
      const [onList, picked] = await Promise.all([
        selectAllInChunks<{ mcdo_store_id: string }>(
          pre.inserted, (chunk) => (admin as any).from('mcdo_roving_stores').select('mcdo_store_id').in('mcdo_store_id', chunk),
          { tiebreak: ['detachment_id', 'mcdo_store_id'] }),
        selectAllInChunks<{ id: string }>(
          pre.inserted, (chunk) => (admin as any).from('guard_uirs').select('id').in('mcdo_store_id', chunk)),
      ])
      if (onList.length) {
        return { error: 'Some imported stores are on a roving post’s list; remove them from the list first.' }
      }
      if (picked.length) {
        return { error: 'Some imported stores are picked on a report, so this import cannot be undone while that report still points at them.' }
      }
    } catch (e) {
      console.error('[revertImport] roving reference check failed', { op: 'reference_check', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
      return { error: 'Could not check whether the imported stores are in use, so nothing was undone. Please try again.' }
    }
  }

  // Read-only look-ups BEFORE the call (the call changes what they would find). A failed one stops here: nothing has been written.
  // Detachments whose held UIRs need a re-check once the revert has committed: the post of a deleted linked store, and of a store whose release-relevant values rewind.
  const releaseDetIds = new Set<string>()
  let detachmentsSkipped = 0
  try {
    if (pre.inserted.length) {
      const rows = await selectAllInChunks<{ id: string; detachment_id: string | null }>(
        pre.inserted, (chunk) => (admin as any).from('mcdo_stores').select('id, detachment_id').in('id', chunk))
      for (const r of rows) if (r.detachment_id) releaseDetIds.add(r.detachment_id)
    }
    // Live values of the rows about to be rewound, to tell which ones really change (the pre-image also holds rows that were only stamped). A failed
    // read only skips this re-check; the 10-minute hold sweep covers it.
    try {
      const current = await selectAllInChunks<Parameters<typeof revertReleaseDetachmentIds>[0][number]>(
        pre.updated.map((b) => b.id),
        (chunk) => (admin as any).from('mcdo_stores').select('id, detachment_id, closed_at, store_code, store_name, region, pc, rgm_name, rgm_contact, rgm_email').in('id', chunk))
      for (const d of revertReleaseDetachmentIds(current, pre.updated)) releaseDetIds.add(d)
    } catch (e) {
      console.error('[revertImport] live store read failed', { op: 'live_read', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
    }
    // The detachments' copy of the code needs no write: the restore puts back each store's old store_code and the mcdo_stores trigger moves the copy of
    // whichever detachment that store is linked to NOW. A store no longer linked to the detachment it was linked to at import time leaves that detachment
    // alone. The function counts those itself after locking the stores (R6-B2: a relink between this read and the lock would make a count read here wrong) and audits and
    // answers that count; `detachmentsSkipped` here is only the estimate shown when the answer was lost and the row read says this attempt reverted it (an entry without store_id counts as skipped too).
    const detBefore = pre.detachments ?? []
    const storeIds = [...new Set(detBefore.map((d) => d.store_id).filter((x): x is string => !!x))]
    const links = await selectAllInChunks<{ id: string; detachment_id: string | null }>(
      storeIds, (chunk) => (admin as any).from('mcdo_stores').select('id, detachment_id').in('id', chunk))
    const linkOf = new Map(links.map((s) => [s.id, s.detachment_id]))
    for (const d of detBefore) if (!d.store_id || linkOf.get(d.store_id) !== d.id) detachmentsSkipped += 1
  } catch (e) {
    console.error('[revertImport] undo failed', { op: 'pre_read', code: typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : undefined })
    return { error: UNDO_NOT_RUN }
  }

  // The audit row is written by the function itself, IN the Undo transaction (R5-B1: it commits with the reversal or not at all, whatever happens to this
  // request or its answer). The actor is resolved here BEFORE the call, as reclassify does: a failed session read resolves to 'anonymous' and the function
  // refuses that role, so refuse here first (nothing was written, retriable).
  const { actor, ip, userAgent } = await resolveAuditContext()
  const actorRole = actor.role ?? 'system'
  // The gate above was an admin gate: a role read that is no longer admin-tier (a demotion since the gate) is refused here, as saveAiGrammarMode's audit context does,
  // so the service-role Undo never runs and no row names a non-admin as its actor. This also covers 'anonymous' / 'system'.
  if (!isAdminRole([actorRole]) || actor.id !== user.id) {
    console.error('[revertImport] undo failed', { op: 'audit_actor' })
    return { error: UNDO_NOT_RUN }
  }
  const audit = { actor_email: actor.email ?? null, actor_role: actorRole, ip, user_agent: userAgent }

  // The one call. `now`-free: the function stamps reverted_at itself.
  // After a lost answer the counts shown are the pre-image's array lengths when the function's own answer was a replay (the audit row holds the real ones).
  const finish = async (deleted: number, restored: number, skipped: number): Promise<RevertResultOut> => {
    // The deletes and restores are real: the immediate re-check of the held sends follows. A call whose answer is never read (the row read below still says
    // committed, the original Undo commits later) skips it; the hold sweep (lib/mcdo-form/sender.ts, every 10 minutes from the mcdo-form-send cron) re-evaluates
    // every held row from live data and is the backstop, as for every other store change (see invalidateMcdoSendsForDetachments).
    await invalidateMcdoSendsForDetachments(admin, releaseDetIds, 'store_edited')
    revalidatePath(STORES_PATH)
    revalidatePath(IMPORT_PATH)
    return { ok: true, counts: { deleted, restored, detachmentsSkipped: skipped } }
  }
  // One id per Undo call: the function records it on the row it reverts, so a lost answer is judged by whose attempt landed (not by who asked).
  const attempt = crypto.randomUUID()
  const revertArgs = { p_import_id: importId, p_actor: user.id, p_attempt: attempt, p_audit: audit }
  const known = ['reverted', 'not_committed', 'no_undo', 'bad_version', 'newer'] as const
  let v = verdictOf(await callRpc(admin, 'mcdo_import_revert', revertArgs), known)
  // No readable answer: the call may have landed or may still be running. Send it ONCE more with the same attempt (as the commit does): the function waits on
  // its lock for an original still running, then answers `reverted` for a row this attempt reverted (and writes nothing, the audit row included). A replay that hits
  // the lock timeout is sent once more; a replay that still has no answer is judged from the row.
  if (v.kind === 'unknown') {
    console.error('[revertImport] undo answer lost', { op: 'revert_lost' })
    v = verdictOf(await callRpc(admin, 'mcdo_import_revert', revertArgs), known)
    if (v.kind === 'refused' && v.code === LOCK_TIMEOUT) v = verdictOf(await callRpc(admin, 'mcdo_import_revert', revertArgs), known)
    if (v.kind !== 'answer') {
      try {
        const { data, error } = await (admin as any).from('mcdo_store_imports').select('status, revert_attempt').eq('id', importId).single()
        const seen = data as { status?: string; revert_attempt?: string | null } | null
        if (!error && seen?.status === 'reverted') {
          // Only the call whose own attempt landed claims the Undo (and audits it): another admin's Undo, or this admin's other tab, won while this answer was lost.
          return seen.revert_attempt === attempt ? finish(pre.inserted.length, pre.updated.length, detachmentsSkipped) : { error: 'This import was already undone.' }
        }
      } catch { /* read failed: the text below */ }
      return { error: UNDO_MAYBE }
    }
  }
  if (v.kind === 'answer') {
    switch (v.status) {
      case 'reverted': return finish(Number(v.data.deleted) || 0, Number(v.data.restored) || 0, Number(v.data.detachmentsSkipped) || 0)
      case 'newer': return { error: 'A newer import has since been committed — only the most recent import can be undone.' }
      case 'no_undo': return { error: 'This import predates undo support and cannot be undone automatically.' }
      case 'bad_version': return { error: 'This import was captured by a newer importer and cannot be undone here.' }
      default: return { error: v.data.import_status === 'reverted' ? 'This import was already undone.' : 'Only a committed import can be undone.' }
    }
  }
  if (v.kind === 'refused') {
    // The whole call was rolled back: a reference that landed after the check above refuses the delete.
    if (v.code === '23503') return { error: 'A roving list or a report started using an imported store while the undo ran, so nothing more was undone. Remove it from the list, then try Undo again.' }
    console.error('[revertImport] undo failed', { op: 'revert', code: v.code || undefined })
    // The advisory lock wait ran out: a confirm is running. Nothing was undone and Undo is safe to try again.
    if (v.code === LOCK_TIMEOUT) return { error: 'Another import is being confirmed, so nothing was undone. Wait a moment, then try Undo again.' }
    return { error: v.code === DEADLOCK ? 'Someone changed these stores at the same moment, so nothing was undone. Please try again.' : UNDO_NOT_RUN }
  }
  // Unreachable: a first call without an answer is replayed above, and a replay without an answer returned there.
  return { error: UNDO_MAYBE }
})

// ---- discardImport: stop a half-applied preview of the old app from blocking new imports ----
// The stores it already changed stay as they are (nothing is rewound); only the import row's status moves.
export const discardImport = withRateLimit(null, async (user, importId: string): Promise<{ ok: true } | { error: string }> => {
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required.' }
  // See parseImport for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const admin = createAdminClient()
  const { data, error } = await (admin as any).from('mcdo_store_imports')
    .update({ status: 'discarded' }).eq('id', importId).eq('status', 'preview').not('pre_image', 'is', null).select('id')
  if (error) {
    console.error('[discardImport] discard failed', { op: 'discard', code: typeof error.code === 'string' ? error.code : undefined })
    return { error: 'Could not discard this import. Please try again.' }
  }
  if (!Array.isArray(data) || data.length === 0) return { error: 'This import is no longer waiting.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.mcdo_import.discard, resourceType: 'mcdo_store_import', resourceId: importId, metadata: {} })
  revalidatePath(IMPORT_PATH)
  return { ok: true }
})

// ---- helpers ----
function planCounts(plan: ImportPlan): Record<string, number> {
  return {
    new: plan.newRows.length,
    changedClean: plan.changedClean.length,
    changedConflict: plan.changedConflict.length,
    reopened: plan.reopened.length,
    // A subset of changed/reopened: stores kept under a new chart code.
    recoded: [...plan.changedClean, ...plan.changedConflict, ...plan.reopened].filter((r) => r.recode).length,
    closed: plan.closed.length,
    unchanged: plan.unchangedCount,
    // Without these, a dropped column leaves no trace in the persisted record —
    // it reads as an unexplained dip in the changed count.
    blanked: plan.columnBlanking.reduce((n, c) => n + c.blanked, 0),
    columnsAbsent: plan.columnBlanking.filter((c) => c.status === 'absent').length,
    // A withheld tab is otherwise invisible in the persisted record.
    tabsWithheld: plan.layoutSuspectSheets.length,
    storesWithheld: plan.layoutSuspectSheets.reduce((n, s) => n + s.storeCount, 0),
  }
}

async function computeHighConfidenceMatches(admin: ReturnType<typeof createAdminClient>): Promise<ImportMatches> {
  // All stores, paged (the table passes 1,000): a store past the cap would be missing from both the
  // linked set and the pool. The import is already committed, so a failed read only costs the
  // suggestions (logged, empty lists) — it must not turn a finished commit into an error.
  let stores: (StoreLite & { detachment_id: string | null; closed_at: string | null })[]
  try {
    stores = await fetchAllRows(() => (admin as any).from('mcdo_stores').select('id, store_code, store_name, region, pc, agency, detachment_id, closed_at'))
  } catch (e) {
    console.error('[mcdo-import] loading stores for the match list failed', e)
    return { high: [], medium: [] }
  }
  const { data: dets } = await (admin as any).from('detachments').select('id, name').eq('client_id', MCDO_CLIENT_ID).in('status', [...DETACHMENT_ACTIVE_STATUSES])
  const linkedDetIds = new Set(stores.filter((s) => s.detachment_id).map((s) => s.detachment_id as string))
  // A post classified franchise is never offered: the Done panel's link clears the post's recon row, which would erase that decision. (Other classifications stay
  // offered: a no_store_found post whose store just arrived is exactly what this list is for.) A failed read costs the suggestions only, like the stores read.
  let franchiseDetIds: Set<string>
  try {
    const rows = await fetchAllRows<{ detachment_id: string }>(
      () => (admin as any).from('mcdo_detachment_recon').select('detachment_id').eq('classification', 'franchise'),
      1000,
      { tiebreak: 'detachment_id' },
    )
    franchiseDetIds = new Set(rows.map((r) => r.detachment_id))
  } catch (e) {
    console.error('[mcdo-import] loading franchise posts for the match list failed', e)
    return { high: [], medium: [] }
  }
  const pool: StoreLite[] = stores
    .filter((s) => !s.detachment_id && !s.closed_at)
    .map(({ detachment_id: _d, closed_at: _c, ...rest }) => rest)

  const high: ImportMatch[] = []
  const medium: ImportMatch[] = []
  for (const d of (dets ?? []) as { id: string; name: string }[]) {
    if (linkedDetIds.has(d.id) || franchiseDetIds.has(d.id)) continue // already linked, or classified franchise — skip
    const top = rankCandidates(d.name, pool, { limit: 1 })[0]
    if (!top) continue
    const m: ImportMatch = {
      detachment: { id: d.id, name: d.name },
      store: { id: top.store.id, store_code: top.store.store_code, store_name: top.store.store_name },
      score: top.score, saName: null,
    }
    if (top.band === 'high') high.push(m)
    else if (top.band === 'medium') medium.push(m)
  }

  // Resolve SA owners in one batch.
  const all = [...high, ...medium]
  const ids = all.map((m) => m.detachment.id)
  if (ids.length) {
    const derived = await resolveDerivedForDetachments(admin, ids)
    for (const m of all) m.saName = derived.get(m.detachment.id)?.sa_name ?? null
  }
  return { high, medium }
}

// ---- getImportFileUrl: admin-only signed URL for an archived source file ----
export const getImportFileUrl = withRateLimit(null, async (
  user, importId: string,
): Promise<{ ok: true; url: string } | { error: string }> => {
  if (!(await requireAdminId(user.id))) return { error: 'Admin role required.' }
  // The classification axis on top of the role gate. VIEW, not edit — this is a
  // read, so a read-only reports-sa admin keeps the download link. Already
  // id-based (the path is looked up server-side), so there is no
  // arbitrary-path surface here to close. passesSectionView, not bare canViewSection: an admin
  // who also holds the `sa` role can open this page (requireSectionViewPage) and must be able to
  // open its file link too.
  const access = await getAdminAccess()
  if (!access || !passesSectionView(access, 'reports-sa')) return { error: 'Forbidden.' }
  const admin = createAdminClient()
  const { data: row } = await (admin as any).from('mcdo_store_imports').select('file_path').eq('id', importId).single()
  const filePath = (row as { file_path: string | null } | null)?.file_path
  if (!filePath) return { error: 'No source file was saved for this import.' }
  // file_path is stored as `${BUCKET}/${path}`; createSignedUrl wants the path within the bucket.
  const inBucket = filePath.startsWith(`${BUCKET}/`) ? filePath.slice(BUCKET.length + 1) : filePath
  const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(inBucket, 600, { download: true }) // attachment: the page downloads it in place (a .csv could otherwise render and replace the app page)
  if (error || !data?.signedUrl) return { error: 'Could not generate a download link.' }
  return { ok: true, url: data.signedUrl }
})
