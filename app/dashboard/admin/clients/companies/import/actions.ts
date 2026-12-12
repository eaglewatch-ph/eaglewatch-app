'use server'
// "Import Client IDs" (spec §3.3, §5). Preview: parse + match on the server against fresh data, nothing written or
// staged (§5.5). Commit: re-validate the confirmed plan against fresh data, apply it in ONE RPC transaction, audit ONCE
// with the RPC's recovery payload. Rate-limited and gated in each export (a server action is its own POST endpoint).
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { logAuditEventChecked, AUDIT_ACTIONS } from '@/lib/audit-log'
import { readGrid, IMPORT_MAX_BYTES, ImportReadError } from '@/lib/clients/client-id-import-read'
import {
  suggestMapping, parseRows, buildImportPreview, validatePlan, validatePlanShape, toRpcRows,
  type ColumnMapping, type ClientLite, type GroupLite, type GridCell, type ImportPreview, type ParsedRow, type PlanRow,
} from '@/lib/clients/client-id-import'
import { importRpcErrorKind, IMPORT_ERROR_TEXT } from '@/lib/clients/client-identity'

const COMPANIES = '/dashboard/admin/clients/companies'
const GROUPS = '/dashboard/admin/clients/companies/groups'
const IMPORT = '/dashboard/admin/clients/companies/import'   // a later task lists recent imports here
const LABEL = 'import Client IDs'

// A failed read of a multi-sheet workbook also returns the sheet list and the sheet the failure belongs to (R3-B1), so the
// page can show the picker beside the error.
export type PreviewError = { error: string; sheets?: string[]; sheet?: string }

export type PreviewPayload = {
  sheets: string[]; sheet: string; headerRowIndex: number; headers: string[]; mapping: ColumnMapping
  sample: GridCell[][]   // first 5 data rows
  parsed: { rows: ParsedRow[]; ignoredBlank: number }
  clients: ClientLite[]; groups: GroupLite[]
  preview: ImportPreview
}

// Paged (fetchAllRows, id tiebreak): matching and conflict checks must see EVERY company (inactive ones included, no
// filter) and group, not the first 1,000 (h18). fetchAllRows rejects on a failed page; that becomes null here (fail closed).
async function loadState(supabase: any): Promise<{ clients: ClientLite[]; groups: GroupLite[] } | null> {
  try {
    const [clients, groups] = await Promise.all([
      fetchAllRows<ClientLite>(() => supabase.from('clients').select('id, name, client_number, client_group_id')),
      fetchAllRows<GroupLite>(() => supabase.from('client_groups').select('id, name')),
    ])
    return { clients, groups }
  } catch (e) {
    console.error('[client-ids import] state read failed', { error: e })
    return null
  }
}

function parseMapping(raw: FormDataEntryValue | null, headerCount: number): ColumnMapping | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const m = JSON.parse(raw) as Record<string, unknown>
    const col = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < headerCount ? (v as number) : null)
    return { name: col(m.name), clientNumber: col(m.clientNumber), group: col(m.group) }
  } catch { return null }
}

export const previewClientIdImport = withRateLimit(null, async (_user, fd: FormData):
  Promise<{ ok: true; data: PreviewPayload } | PreviewError> => {
  const gate = await requireAdminSectionEdit('clients', LABEL)
  if (!gate.ok) return { error: gate.error }
  const file = fd.get('file')
  if (!(file instanceof File) || file.size === 0) return { error: 'Choose a file to upload.' }
  // Checked before the bytes are read into memory; the reader checks again (defence in depth).
  if (file.size > IMPORT_MAX_BYTES) return { error: 'The file is larger than 5 MB.' }
  let grid
  try {
    const sheet = fd.get('sheet')
    grid = readGrid(Buffer.from(await file.arrayBuffer()), file.name, typeof sheet === 'string' && sheet ? sheet : undefined)
  } catch (e) {
    if (e instanceof ImportReadError) {
      // raw-db-error-ok: ImportReadError messages are our own fixed sentences
      return e.sheets && e.sheet !== undefined ? { error: e.message, sheets: e.sheets, sheet: e.sheet } : { error: e.message }
    }
    console.error('[client-ids import] read failed', { error: e })
    return { error: 'Could not read this file. Save it again as .xlsx or .csv and retry.' }
  }
  const mapping = parseMapping(fd.get('mapping'), grid.headers.length) ?? suggestMapping(grid.headers)
  // Company name and Client ID are both required (spec §5.1); until both are mapped the preview is empty.
  const parsed = mapping.name == null || mapping.clientNumber == null
    ? { rows: [] as ParsedRow[], ignoredBlank: 0 }
    : parseRows(grid, mapping)
  const supabase = await createClient()
  const state = await loadState(supabase)
  if (!state) return { error: 'Could not load the current companies. Try again.' }
  const { rows, ignoredBlank } = parsed
  const preview = buildImportPreview({ rows, ignoredBlank, ...state })
  return {
    ok: true,
    data: {
      sheets: grid.sheets, sheet: grid.sheet, headerRowIndex: grid.headerRowIndex, headers: grid.headers, mapping,
      sample: grid.rows.slice(0, 5) as GridCell[][], parsed: { rows, ignoredBlank }, ...state, preview,
    },
  }
})

export const commitClientIdImport = withRateLimit(null, async (_user, input: { rows: PlanRow[] }):
  Promise<{ ok: true; updated: number; groupsCreated: number; groupsAssigned: number; importId: string; auditFailed: boolean } | { error: string; stale?: true }> => {
  const gate = await requireAdminSectionEdit('clients', LABEL)
  if (!gate.ok) return { error: gate.error }
  const shape = validatePlanShape(input)
  if (!shape.ok) return { error: IMPORT_ERROR_TEXT.invalid }
  const supabase = await createClient()
  const state = await loadState(supabase)
  if (!state) return { error: IMPORT_ERROR_TEXT.unknown }
  const check = validatePlan(shape.plan, state.clients, state.groups)
  if (!check.ok) return check.kind === 'shape' ? { error: IMPORT_ERROR_TEXT.invalid } : { error: IMPORT_ERROR_TEXT.stale, stale: true }

  const { data, error } = await (supabase as any).rpc('import_client_identifiers', { p_rows: toRpcRows(shape.plan) })
  if (error) {
    const kind = importRpcErrorKind(error)
    console.error('[client-ids import] rpc failed', { code: error.code, error })
    return kind === 'stale' || kind === 'taken' ? { error: IMPORT_ERROR_TEXT[kind], stale: true } : { error: IMPORT_ERROR_TEXT[kind] }
  }
  const payload = data as { importId: string; createdGroups: unknown[]; companies: unknown[]; updated: number; groupsCreated: number; groupsAssigned: number }
  const audited = await logAuditEventChecked({
    action: AUDIT_ACTIONS.client.ids_import,
    resourceType: 'client_import',
    resourceId: payload.importId,
    // The recovery payload: ids, numbers, counts only (spec §3.3). Readable in the audit viewer's metadata cell.
    metadata: { importId: payload.importId, createdGroups: payload.createdGroups, companies: payload.companies },
  })
  if (!audited) console.error('[client-ids import] audit write failed', { import_id: payload.importId })
  revalidatePath(COMPANIES)
  revalidatePath(GROUPS)
  revalidatePath(IMPORT)
  return { ok: true, updated: payload.updated, groupsCreated: payload.groupsCreated, groupsAssigned: payload.groupsAssigned, importId: payload.importId, auditFailed: !audited }
})
