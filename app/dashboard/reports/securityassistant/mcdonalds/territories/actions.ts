'use server'
// app/dashboard/reports/securityassistant/mcdonalds/territories/actions.ts
//
// Server actions for SA territory PROPOSALS (PR B): create / rename / discard a draft, set or clear a store's move,
// rebase stale rows, import a batch. Every export is its own POST endpoint (h13), so each one runs the same gate
// pair FIRST, before reading its input or touching the database:
//   - requireAdmin()                       the admin tier (throws Forbidden; redirects an anonymous caller)
//   - requireSectionEdit('reports-sa')     the calling page's section, so a read-only classification is refused
// Denials THROW (the same contract as the sibling admin actions; they are not widened into `{ error }`).
//
// The writes are SECURITY DEFINER functions executable by service_role only, so they run on the admin client with
// `p_actor` = the VERIFIED session user id (never anything from the input); the SQL re-checks that the actor is an
// active admin-tier profile. Section rights live here, not in SQL, so this gate order is load-bearing.
//
// Results are `{ ok: true, data } | { error }` (invariant 7). A refusal the SQL raises on purpose maps to a fixed
// sentence by its stable `sa_territory: <code>` name; everything else is one fixed retry line, never exception text.
// Each result carries what the editor needs to repaint before the refresh lands (h22). Audit metadata is ids and
// counts only (no names, labels or coordinates). Each write revalidates the tab once at the end (h21); a caller doing
// a burst of per-click writes passes `{ revalidate: false }` and finishes with one `revalidateTerritories()`.
import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { loadProposalRows } from '@/lib/sa-territories/load-proposals'
import { isTerritoryClientKey, TERRITORIES_PATHS, type TerritoryClientKey } from '@/lib/sa-territories/clients'
import { resolveTerritoryClientId } from '@/lib/sa-territories/load'
import type { SaTerritoryImportRows } from '@/lib/sa-territories/import-parse'
import type { ProposalRow } from '@/lib/sa-territories/proposals'
import type { ProposalSummary } from '@/lib/sa-territories/types'

const RETRY_TEXT = 'Could not save that change. Please try again.'
const NAME_MAX = 80
const NOTE_MAX = 2000
const LABEL_MAX = 80
const CLEAR_MAX = 1000
const IMPORT_MAX = 1000

/** A row `sa_territory_import_rows` refused (the whole batch is then rolled back). */
export interface ImportRefusal {
  /** 0-based index into the submitted rows. */
  index: number
  detachmentId: string | null
  /** One of the SQL problem codes, or 'unknown'. */
  problem: string
}

export type TerritoryActionResult<T> = { ok: true; data: T } | { error: string; refused?: ImportRefusal[] }

export interface WriteOptions {
  /** Default true. Pass false for a burst of per-click writes, then call `revalidateTerritories()` once (h21). */
  revalidate?: boolean
}

// ---- fixed sentences for the refusals the SQL raises on purpose ---------------------------------------------------

const REFUSALS: Record<string, string> = {
  duplicate_name: 'A draft proposal with that name already exists. Choose a different name.',
  invalid_name: `Enter a proposal name of 1 to ${NAME_MAX} characters.`,
  invalid_note: `The note is too long (${NOTE_MAX} characters at most).`,
  unknown_client: 'Could not find that client. Refresh the page and try again.',
  proposal_not_found: 'That proposal no longer exists. Refresh the page.',
  proposal_not_draft: 'That proposal is no longer a draft, so it cannot be changed. Refresh the page.',
  invalid_label: `Enter an SA label of 1 to ${LABEL_MAX} characters.`,
  missing_target: 'Pick an SA, or type a label for an SA who is not in the app yet.',
  ambiguous_target: 'Pick an SA or type a label, not both.',
  store_not_eligible: 'That store is not an active store of this client, so it cannot be moved.',
  terminated_store: 'That store has been terminated, so it cannot be moved.',
  needs_review: 'That store has an inconsistent SA assignment. Fix it first (see the needs-review list).',
  target_not_found: 'That SA could not be found. Refresh the page.',
  target_not_sa: 'That employee is not a Security Assistant.',
  inactive_target: 'That SA is no longer active.',
  invalid_rows: `The import has no usable rows, or more than ${IMPORT_MAX}.`,
  duplicate_store: 'A store appears more than once in the import.',
  import_rejected: 'Some rows were refused, so nothing was imported. Fix them and import again.',
}
const FORBIDDEN_TEXT = 'You are not allowed to change territory proposals.'

interface PgErrorLike {
  code?: string | null
  message?: string | null
  details?: string | null
}

/** The stable `sa_territory: <code>` name in a function's message, only when it is one of the known codes. */
function refusalCode(e: PgErrorLike): string | null {
  const m = /^sa_territory: ([a-z_]+)/.exec(e.message ?? '')
  return m && Object.hasOwn(REFUSALS, m[1]) ? m[1] : null
}

/** Reads the DETAIL json of `import_rejected` into whitelisted fields; anything malformed gives []. */
function parseRefusals(details: string | null | undefined): ImportRefusal[] {
  if (!details) return []
  try {
    const raw: unknown = JSON.parse(details)
    if (!Array.isArray(raw)) return []
    const out: ImportRefusal[] = []
    for (const el of raw.slice(0, IMPORT_MAX)) {
      if (!el || typeof el !== 'object') continue
      const o = el as Record<string, unknown>
      const problem = typeof o.problem === 'string' && Object.hasOwn(REFUSALS, o.problem) ? o.problem : 'unknown'
      out.push({
        index: typeof o.index === 'number' && Number.isInteger(o.index) ? o.index : -1,
        detachmentId: isUuid(o.detachment_id) ? o.detachment_id : null,
        problem,
      })
    }
    return out
  } catch {
    return []
  }
}

function refusal(fn: string, e: PgErrorLike): { error: string; refused?: ImportRefusal[] } {
  const code = refusalCode(e)
  if (code === 'import_rejected') return { error: REFUSALS[code], refused: parseRefusals(e.details) }
  if (code) return { error: REFUSALS[code] }
  if (e.code === '42501') return { error: FORBIDDEN_TEXT }
  console.error('[sa-territories] proposal write failed', { kind: fn, code: e.code ?? 'unknown' })
  return { error: RETRY_TEXT }
}

// ---- gate + plumbing -----------------------------------------------------------------------------------------------

type Authorized = { userId: string } | { error: string }

/** The gate pair, then the rate limit. Throws on a denial; returns `{ error }` only for a rate-limited caller. */
async function authorize(): Promise<Authorized> {
  await requireAdmin()
  const section = await requireSectionEdit('reports-sa')
  if (!section.ok) throw new Error(section.error)
  if (!section.access.isAdmin) throw new Error('Forbidden: admin role required')
  const userId = section.access.userId
  const limit = await gate('sa_territory_edit', `user:${userId}`, { userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'sa_territory_edit').message }
  return { userId }
}

function isRedirect(e: unknown): boolean {
  return typeof (e as { digest?: unknown } | null)?.digest === 'string' && (e as { digest: string }).digest.startsWith('NEXT_REDIRECT')
}

/** Runs the post-gate body: a thrown failure becomes the fixed retry line (a redirect is rethrown, invariant 7). */
async function guarded<T>(fn: string, body: () => Promise<TerritoryActionResult<T>>): Promise<TerritoryActionResult<T>> {
  try {
    return await body()
  } catch (e) {
    if (isRedirect(e)) throw e
    console.error('[sa-territories] proposal action failed', { kind: fn, error: e })
    return { error: RETRY_TEXT }
  }
}

async function callRpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: PgErrorLike | null }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- hand-written Database type has no entry for these RPCs (repo pattern)
  const res = await (createAdminClient() as any).rpc(fn, args)
  return { data: res.data ?? null, error: res.error ?? null }
}

/** Every client's Territories tab: proposal-id actions carry no client input, and the write is cheap to over-revalidate. */
function revalidateAllTerritories(): void {
  for (const path of TERRITORIES_PATHS) revalidatePath(path)
}

function finish(opts: WriteOptions | undefined): void {
  if (opts?.revalidate !== false) revalidateAllTerritories()
}

/** Best-effort fresh copy of the proposal's rows for the editor to paint; null when the read-back fails (the write stands). */
async function readBackRows(proposalId: string): Promise<ProposalRow[] | null> {
  try {
    return await loadProposalRows(await createClient(), proposalId)
  } catch {
    return null
  }
}

// ---- input validation (before any database call) -------------------------------------------------------------------

function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const t = name.trim()
  return t.length >= 1 && t.length <= NAME_MAX ? t : null
}

function cleanNote(note: unknown): { ok: true; value: string | null } | { ok: false } {
  if (note == null) return { ok: true, value: null }
  if (typeof note !== 'string') return { ok: false }
  const t = note.trim()
  if (t.length > NOTE_MAX) return { ok: false }
  return { ok: true, value: t === '' ? null : t }
}

function cleanLabel(label: unknown): string | null | undefined {
  if (label == null) return null
  if (typeof label !== 'string') return undefined
  const t = label.trim()
  if (t === '') return null
  return t.length <= LABEL_MAX ? t : undefined
}

const BAD_ID = { error: 'That request was not valid. Refresh the page and try again.' } as const

// ---- actions -------------------------------------------------------------------------------------------------------

export async function createProposal(
  input: { name: string; note?: string | null; clientKey?: TerritoryClientKey },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<{ proposal: ProposalSummary }>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  // A missing key (undefined) means McDonald's (the original client); null, '' or an unknown one is refused before anything is read or written.
  const clientKey = input?.clientKey === undefined ? 'mcdo' : input.clientKey
  if (!isTerritoryClientKey(clientKey)) return BAD_ID
  const name = cleanName(input?.name)
  if (!name) return { error: REFUSALS.invalid_name }
  const note = cleanNote(input?.note)
  if (!note.ok) return { error: REFUSALS.invalid_note }

  return guarded('create', async () => {
    // Only the client KEY is input (checked above); the client id is resolved here, never taken from input.
    const clientId = await resolveTerritoryClientId(await createClient(), clientKey)
    const { data, error } = await callRpc('sa_territory_create_proposal', {
      p_actor: auth.userId,
      p_client_id: clientId,
      p_name: name,
      p_note: note.value,
    })
    if (error) return refusal('create', error)
    if (!isUuid(data)) return { error: RETRY_TEXT }
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.proposal_created,
      resourceType: 'sa_territory_proposal',
      resourceId: data,
      metadata: { proposalId: data, clientId },
    })
    finish(opts)
    return {
      ok: true,
      data: { proposal: { id: data, clientId, name, note: note.value, status: 'draft', createdAt: null, updatedAt: null } },
    }
  })
}

export async function renameProposal(
  input: { proposalId: string; name: string },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<{ proposalId: string; name: string }>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_ID
  const name = cleanName(input?.name)
  if (!name) return { error: REFUSALS.invalid_name }

  return guarded('rename', async () => {
    const { error } = await callRpc('sa_territory_rename_proposal', {
      p_actor: auth.userId,
      p_proposal_id: input.proposalId,
      p_name: name,
    })
    if (error) return refusal('rename', error)
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.proposal_renamed,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId },
    })
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId, name } }
  })
}

export async function discardProposal(
  input: { proposalId: string },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<{ proposalId: string }>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_ID

  return guarded('discard', async () => {
    const { error } = await callRpc('sa_territory_discard_proposal', { p_actor: auth.userId, p_proposal_id: input.proposalId })
    if (error) return refusal('discard', error)
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.proposal_discarded,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId },
    })
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId } }
  })
}

/** The jsonb `sa_territory_set_row` returns, parsed defensively into the editor's row shape. */
function parseSetRowResult(data: unknown): ProposalRow | null {
  if (!data || typeof data !== 'object') return null
  const o = data as Record<string, unknown>
  if (!isUuid(o.detachment_id)) return null
  const emp = isUuid(o.proposed_employee_id) ? o.proposed_employee_id : null
  const label = typeof o.proposed_sa_label === 'string' ? o.proposed_sa_label : null
  if (!emp && !label) return null
  const base = Array.isArray(o.base_employee_ids) ? o.base_employee_ids.filter(isUuid) : []
  return { detachmentId: o.detachment_id, proposedEmployeeId: emp, proposedSaLabel: label, baseEmployeeIds: base }
}

/** Moves one store: exactly one of `employeeId` (an existing SA) or `label` (an SA not in the app yet). */
export async function setProposalRow(
  input: { proposalId: string; detachmentId: string; employeeId?: string | null; label?: string | null },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<{ proposalId: string; row: ProposalRow }>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId) || !isUuid(input?.detachmentId)) return BAD_ID
  const employeeId = input.employeeId ?? null
  if (employeeId !== null && !isUuid(employeeId)) return BAD_ID
  const label = cleanLabel(input.label)
  if (label === undefined) return { error: REFUSALS.invalid_label }
  if (employeeId === null && label === null) return { error: REFUSALS.missing_target }
  if (employeeId !== null && label !== null) return { error: REFUSALS.ambiguous_target }

  return guarded('set_row', async () => {
    const { data, error } = await callRpc('sa_territory_set_row', {
      p_actor: auth.userId,
      p_proposal_id: input.proposalId,
      p_detachment_id: input.detachmentId,
      p_employee_id: employeeId,
      p_label: label,
    })
    if (error) return refusal('set_row', error)
    const row = parseSetRowResult(data)
    if (!row) return { error: RETRY_TEXT }
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.row_set,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId, detachmentId: row.detachmentId, employeeId: row.proposedEmployeeId, labelOnly: row.proposedEmployeeId === null },
    })
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId, row } }
  })
}

/** Removes the moves of the given stores ("Revert to current", "remove N ineligible rows"). Never validates the store. */
export async function clearProposalRows(
  input: { proposalId: string; detachmentIds: string[] },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<{ proposalId: string; detachmentIds: string[]; cleared: number }>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_ID
  const ids = Array.isArray(input.detachmentIds) ? [...new Set(input.detachmentIds)] : []
  if (ids.length === 0 || ids.length > CLEAR_MAX || !ids.every(isUuid)) return BAD_ID

  return guarded('clear_rows', async () => {
    const { data, error } = await callRpc('sa_territory_clear_rows', {
      p_actor: auth.userId,
      p_proposal_id: input.proposalId,
      p_detachment_ids: ids,
    })
    if (error) return refusal('clear_rows', error)
    const cleared = typeof data === 'number' && Number.isInteger(data) && data >= 0 ? data : null
    if (cleared === null) return { error: RETRY_TEXT }
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.rows_cleared,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId, count: cleared, requested: ids.length, detachmentIds: ids.length <= 25 ? ids : undefined },
    })
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId, detachmentIds: ids, cleared } }
  })
}

/** A count the function returned from its own transaction: a whole number within `max`, else null (an older function, or nonsense). */
function exactCount(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null
}

export interface RebaseResult {
  proposalId: string
  rebased: number
  /**
   * Rows THIS call re-based that now propose the SA their store already has (counted inside the rebase transaction), or null when the
   * database function predates `no_change` (the app can deploy before the migration): the editor then falls back to its own comparison.
   */
  noChange: number | null
  /** Rows whose store is no longer eligible: the editor offers "remove N ineligible rows" (clearProposalRows). */
  ineligible: string[]
  /** Rows whose store is now "needs review": flagged, left as they are. */
  needsReview: string[]
  /** The proposal's rows after the rebase (fresh bases), or null when the read-back failed (refresh instead). */
  rows: ProposalRow[] | null
}

export async function rebaseProposalRows(
  input: { proposalId: string },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<RebaseResult>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_ID

  return guarded('rebase', async () => {
    const { data, error } = await callRpc('sa_territory_rebase_rows', { p_actor: auth.userId, p_proposal_id: input.proposalId })
    if (error) return refusal('rebase', error)
    const o = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
    if (!o || typeof o.rebased !== 'number' || !Array.isArray(o.ineligible) || !Array.isArray(o.needs_review)) {
      return { error: RETRY_TEXT }
    }
    const ineligible = o.ineligible.filter(isUuid)
    const needsReview = o.needs_review.filter(isUuid)
    const noChange = exactCount(o.no_change, o.rebased)
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.rebased,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId, count: o.rebased, ineligible: ineligible.length, needsReview: needsReview.length },
    })
    const rows = await readBackRows(input.proposalId)
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId, rebased: o.rebased, noChange, ineligible, needsReview, rows } }
  })
}

/** Keeps only the three payload keys, so nothing else from the client reaches the function. */
function cleanImportRows(rows: unknown): SaTerritoryImportRows | null {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > IMPORT_MAX) return null
  const out: SaTerritoryImportRows = []
  for (const r of rows) {
    if (!r || typeof r !== 'object') return null
    const o = r as Record<string, unknown>
    if (!isUuid(o.detachment_id)) return null
    const employeeId = o.employee_id ?? null
    if (employeeId !== null && !isUuid(employeeId)) return null
    const label = cleanLabel(o.label)
    if (label === undefined) return null
    if ((employeeId === null) === (label === null)) return null
    out.push({ detachment_id: o.detachment_id, employee_id: employeeId, label })
  }
  return out
}

export interface ImportResult {
  proposalId: string
  upserted: number
  /**
   * The split of the rows THIS call wrote, counted inside the import transaction (moves + noChange = upserted): `noChange` = rows naming
   * their store's current SA, `moves` = the rest (label rows included). Both null when the database function predates them (the app can
   * deploy before the migration): the editor then falls back to classifying the read-back rows.
   */
  moves: number | null
  noChange: number | null
  /** The proposal's rows after the import, or null when the read-back failed (refresh instead). */
  rows: ProposalRow[] | null
}

/** One all-or-nothing call: `rows` is `buildImportPayload(...)` from lib/sa-territories/import-parse.ts. */
export async function importProposalRows(
  input: { proposalId: string; rows: SaTerritoryImportRows },
  opts?: WriteOptions,
): Promise<TerritoryActionResult<ImportResult>> {
  const auth = await authorize()
  if ('error' in auth) return auth
  if (!isUuid(input?.proposalId)) return BAD_ID
  const rows = cleanImportRows(input.rows)
  if (!rows) return { error: REFUSALS.invalid_rows }

  return guarded('import', async () => {
    const { data, error } = await callRpc('sa_territory_import_rows', {
      p_actor: auth.userId,
      p_proposal_id: input.proposalId,
      p_rows: rows,
    })
    if (error) return refusal('import', error)
    const o = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
    const upserted = o?.upserted
    if (typeof upserted !== 'number') return { error: RETRY_TEXT }
    // Both or neither: a half-answer is never mixed with the fallback.
    const rawNoChange = exactCount(o?.no_change, upserted)
    const split = rawNoChange !== null && o?.moves === upserted - rawNoChange ? { moves: upserted - rawNoChange, noChange: rawNoChange } : null
    await logAuditEvent({
      action: AUDIT_ACTIONS.saTerritory.imported,
      resourceType: 'sa_territory_proposal',
      resourceId: input.proposalId,
      metadata: { proposalId: input.proposalId, count: upserted, submitted: rows.length },
    })
    const fresh = await readBackRows(input.proposalId)
    finish(opts)
    return { ok: true, data: { proposalId: input.proposalId, upserted, moves: split?.moves ?? null, noChange: split?.noChange ?? null, rows: fresh } }
  })
}

/** The one batched revalidation for a burst of `{ revalidate: false }` writes (h21). Same gates as the writes. */
export async function revalidateTerritories(): Promise<TerritoryActionResult<{ revalidated: true }>> {
  await requireAdmin()
  const section = await requireSectionEdit('reports-sa')
  if (!section.ok) throw new Error(section.error)
  if (!section.access.isAdmin) throw new Error('Forbidden: admin role required')
  revalidateAllTerritories()
  return { ok: true, data: { revalidated: true } }
}
