// Server-only reader of public.employee_edit_history (#2746). The table is closed to every session role (the values include
// closed employees columns), so it is read with the service-role client BEHIND the page's own gate: this module runs that
// gate itself, FIRST, so both entry points (the profile page's first page and the "Show older" server action) are covered
// without depending on a layout that may not have rendered (h13).
import 'server-only'
import { requireAdmin } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectInChunksStrict, IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  accountLabel,
  attributionLabel,
  formatChange,
  groupEditRows,
  groupOp,
  idsInChanges,
  joinsGroup,
  mergeGroupChanges,
  ACCOUNT_FIELDS,
  DETACHMENT_FIELD,
  STORE_FIELD,
  type AccountEditHistoryEntry,
  type ChangeLine,
  type EditHistoryCursor,
  type EditHistoryEntry,
  type EditorDirectory,
  type EditorEmployee,
  type EditorProfile,
  type RawChange,
} from '@/lib/employees/edit-history-pure'

export const EDIT_HISTORY_PAGE_SIZE = 50

export type EditHistoryPage =
  | { ok: true; entries: EditHistoryEntry[]; nextCursor: EditHistoryCursor | null }
  /** The read FAILED (error, or no response at all). Never rendered as the empty state or as "Deleted account". */
  | { ok: false }

type HistoryRow = {
  id: number
  employee_id: string
  op: 'insert' | 'update' | 'delete'
  changed_at: string
  actor_id: string | null
  impersonator_id: string | null
  changes: Record<string, RawChange> | null
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** The audience of Edit Employee: an admin-tier session that may view the Human Resources section. Throws on denial. */
async function requireEditHistoryAudience(): Promise<void> {
  await requireAdmin()
  const access = await getAdminAccess()
  // isAdmin inline: canViewSection alone is true for a profile holding admin_classifications but no admin role (lint:authz).
  if (!access || !access.isAdmin || !canViewSection(access, 'human-resources')) {
    throw new Error('Forbidden: Human Resources access required')
  }
}

/** A real array out of a read, or throw: `.error` and the transport failure `{data:null,error:null,status:0}` are both failures. */
function rowsOf<T>(res: { data: T[] | null; error: unknown; status?: number }): T[] {
  if (res.error || res.status === 0 || !Array.isArray(res.data)) throw new Error('edit history read failed')
  return res.data
}

/** Editors + account-valued fields -> directory. Every read goes through the chunked reader at its default 50 (h12). */
async function resolveEditors(admin: ReturnType<typeof createAdminClient>, ids: string[]): Promise<EditorDirectory> {
  const unique = Array.from(new Set(ids.filter((i) => UUID_RE.test(i))))
  const [profileRows, employeeRows] = await Promise.all([
    selectInChunksStrict<EditorProfile>(unique, (chunk) =>
      // pii-read: service-role — the caller passes createAdminClient()
      (admin as any).from('profiles').select('id, full_name, email, roles, status').in('id', chunk),
    IN_CHUNK_SIZE),
    selectInChunksStrict<EditorEmployee>(unique, (chunk) =>
      (admin as any)
        .from('employees')
        .select('id, full_name, position, status, user_id, linked_user_ids')
        .or(`user_id.in.(${chunk.join(',')}),linked_user_ids.ov.{${chunk.join(',')}}`),
    IN_CHUNK_SIZE),
  ])
  // A login that matches in two chunks (primary in one, alias in another) must not appear twice.
  const employees = Array.from(new Map(employeeRows.map((e) => [e.id, e])).values())
  return { profiles: new Map(profileRows.map((p) => [p.id, p])), employees }
}

/** Detachment / store ids held by the page's changes -> names (employees.store_id references public.stores). A row that is gone
 *  is simply absent, and the id shows instead. */
async function resolveNames(
  admin: ReturnType<typeof createAdminClient>,
  table: 'detachments' | 'stores',
  ids: string[],
): Promise<ReadonlyMap<string, string>> {
  const unique = Array.from(new Set(ids.filter((i) => UUID_RE.test(i))))
  const rows = await selectInChunksStrict<{ id: string; name: string | null }>(unique, (chunk) =>
    (admin as any).from(table).select('id, name').in('id', chunk),
  IN_CHUNK_SIZE)
  return new Map(rows.filter((r) => r.name?.trim()).map((r) => [r.id, r.name!.trim()]))
}

/** The extension read after a page boundary that would split a group (see readEmployeeEditHistory). */
const EXTENSION_LIMIT = 101

/** What one read is about: one employee's history, or every edit one ACCOUNT made (as the actor or as the impersonator behind it). */
type Scope = { employeeId: string } | { accountId: string }

/** Row id -> the id of the NEWEST row of the employee-history save the row belongs to (the identity of a save). */
type SaveIds = (rows: HistoryRow[]) => Promise<Map<number, number>>

/**
 * The paged, grouped rows of a scope, newest first, ordered `(changed_at DESC, id DESC)`.
 *
 * One Save = one entry (#3137): rows of the same editor on the same employee within 60 s of the group's newest row are shown as ONE
 * entry (see groupEditRows). `limit` caps the ROWS read before any extension, not the entries. The server never ends a page mid-group:
 * when row `limit + 1` would join the page's trailing group, ONE extension read (keyset strictly after the page's last row,
 * same order, 101 rows) absorbs the leading run of joining rows, and `nextCursor` is the last absorbed row, so the next page
 * starts at the next group and no row is dropped or repeated (h17). Degenerate case: all 101 extension rows join (more than
 * 150 rows by one editor inside 60 s, a bulk import) -> the cursor is the last absorbed row and that group is split there.
 *
 * The by-account scope passes `saveIds`: two rows are then "the same group" when they are the same SAVE OF THE EMPLOYEE'S HISTORY (see
 * saveIdsOf), not when the account's own rows happen to be adjacent. The same boundary rule applies, with that identity.
 */
async function readPagedRows(
  admin: ReturnType<typeof createAdminClient>,
  scope: Scope,
  opts: { limit: number; cursor: EditHistoryCursor | null; bookkeeping: boolean; saveIds?: SaveIds },
): Promise<{ rows: HistoryRow[]; nextCursor: EditHistoryCursor | null; saveOf: Map<number, number> | null }> {
  const { limit, cursor } = opts
  const readRows = async (after: EditHistoryCursor | null, n: number): Promise<HistoryRow[]> => {
    // pii-read: service-role — the public readers below run requireEditHistoryAudience() (requireAdmin + canViewSection('human-resources')) before this client is built
    let q = (admin as any)
      .from('employee_edit_history')
      .select('id, employee_id, op, changed_at, actor_id, impersonator_id, changes')
      .eq('bookkeeping', opts.bookkeeping)
    // The ids are validated UUIDs (isUuid / UUID_RE) before they reach a filter string.
    q = 'employeeId' in scope ? q.eq('employee_id', scope.employeeId) : q.or(`actor_id.eq.${scope.accountId},impersonator_id.eq.${scope.accountId}`)
    if (after) {
      // Keyset on the ONE order (changed_at DESC, id DESC). changed_at is the raw Postgres text, quoted so the `+` of the
      // offset survives; the id is a validated positive integer. The cursor was validated by parseCursor before it got here.
      // A second `.or()` is a second `or=` query parameter, which PostgREST ANDs with the first (account scope).
      q = q.or(`changed_at.lt."${after.changedAt}",and(changed_at.eq."${after.changedAt}",id.lt.${after.id})`)
    }
    return rowsOf<HistoryRow>(await q.order('changed_at', { ascending: false }).order('id', { ascending: false }).limit(n))
  }
  const fetched = await readRows(cursor, limit + 1)
  const rows = fetched.slice(0, limit)
  let nextCursor: EditHistoryCursor | null = null
  if (opts.saveIds) {
    const saveOf = await opts.saveIds(fetched)
    if (fetched.length > limit && rows.length > 0) {
      const last = rows[rows.length - 1]
      if (saveOf.get(last.id) === saveOf.get(fetched[limit].id)) {
        const extension = await readRows({ changedAt: last.changed_at, id: last.id }, EXTENSION_LIMIT)
        for (const [id, save] of await opts.saveIds([last, ...extension])) saveOf.set(id, save)
        let run = 0
        while (run < extension.length && saveOf.get(extension[run].id) === saveOf.get(last.id)) run++
        for (let i = 0; i < run; i++) rows.push(extension[i])
        if (run < extension.length || extension.length === EXTENSION_LIMIT) nextCursor = { changedAt: rows[rows.length - 1].changed_at, id: rows[rows.length - 1].id }
      } else {
        nextCursor = { changedAt: last.changed_at, id: last.id }
      }
    }
    return { rows, nextCursor, saveOf }
  }
  if (fetched.length > limit && rows.length > 0) {
    const anchor = groupEditRows(rows).at(-1)![0]
    if (joinsGroup(anchor, fetched[limit])) {
      const extension = await readRows({ changedAt: rows[rows.length - 1].changed_at, id: rows[rows.length - 1].id }, EXTENSION_LIMIT)
      let run = 0
      while (run < extension.length && joinsGroup(anchor, extension[run])) run++
      rows.push(...extension.slice(0, run))
      // Something is left after the absorbed run (a row that did not join, or a full extension that may hold more).
      if (run < extension.length || extension.length === EXTENSION_LIMIT) nextCursor = { changedAt: rows[rows.length - 1].changed_at, id: rows[rows.length - 1].id }
    } else {
      nextCursor = { changedAt: rows[rows.length - 1].changed_at, id: rows[rows.length - 1].id }
    }
  }
  return { rows, nextCursor, saveOf: null }
}

/** The editor directory and the value resolver (accounts, detachments, stores) for one page of rows. */
async function resolverFor(admin: ReturnType<typeof createAdminClient>, rows: HistoryRow[]) {
  const wanted: string[] = []
  const detachmentIds: string[] = []
  const storeIds: string[] = []
  for (const r of rows) {
    if (r.actor_id) wanted.push(r.actor_id)
    if (r.impersonator_id) wanted.push(r.impersonator_id)
    wanted.push(...idsInChanges(r.changes, ACCOUNT_FIELDS))
    detachmentIds.push(...idsInChanges(r.changes, [DETACHMENT_FIELD]))
    storeIds.push(...idsInChanges(r.changes, [STORE_FIELD]))
  }
  const [dir, detachmentNames, storeNames] = await Promise.all([
    resolveEditors(admin, wanted),
    resolveNames(admin, 'detachments', detachmentIds),
    resolveNames(admin, 'stores', storeIds),
  ])
  const resolve = (field: string, id: string) =>
    field === DETACHMENT_FIELD ? (detachmentNames.get(id) ?? id) : field === STORE_FIELD ? (storeNames.get(id) ?? id) : accountLabel(id, dir)
  return { dir, resolve }
}

/**
 * One page of an employee's edit history, newest first, ordered `(changed_at DESC, id DESC)`. The default list and the header
 * read only `NOT bookkeeping` entries; `bookkeeping: true` pages the system-stamp-only entries separately (the toggle).
 * Grouping and paging: see readPagedRows.
 *
 * Throws when the caller is not an admin-tier session with the Human Resources section (BEFORE any privileged client exists).
 * A failed read is returned as `{ ok: false }`, never as an empty page.
 */
export async function readEmployeeEditHistory(
  employeeId: string,
  opts: { limit?: number; cursor?: EditHistoryCursor | null; bookkeeping?: boolean } = {},
): Promise<EditHistoryPage> {
  await requireEditHistoryAudience()
  if (!UUID_RE.test(employeeId)) return { ok: false }
  const limit = Math.min(Math.max(opts.limit ?? EDIT_HISTORY_PAGE_SIZE, 1), 100)

  try {
    const admin = createAdminClient()
    const { rows, nextCursor } = await readPagedRows(admin, { employeeId }, { limit, cursor: opts.cursor ?? null, bookkeeping: opts.bookkeeping === true })
    const { dir, resolve } = await resolverFor(admin, rows)
    const entries: EditHistoryEntry[] = groupEditRows(rows).map((group) => {
      const newest = group[0]
      return {
        id: newest.id,
        op: groupOp(group),
        changedAt: newest.changed_at,
        editor: attributionLabel(newest.actor_id, newest.impersonator_id, dir),
        changes: Object.entries(mergeGroupChanges(group)).map(([field, change]) => formatChange(field, change, resolve)),
      }
    })
    return { ok: true, entries, nextCursor }
  } catch (err) {
    console.error('[edit-history] read failed', err instanceof Error ? { name: err.name } : {})
    return { ok: false }
  }
}

/** The metadata grouping needs of a history row (no `changes`: the context reads below never carry payloads). */
type MetaRow = Omit<HistoryRow, 'changes'>
const META_COLUMNS = 'id, employee_id, op, changed_at, actor_id, impersonator_id'
/** The first read of NEWER rows of the employee one cluster makes to find where its save starts (see saveIdsOf); most saves end inside it. */
const NEWER_LIMIT = 101
/** Size of each further newer-rows read when the first one holds no definite group start (PostgREST's max-rows). */
const NEWER_BATCH = 1000
/** The most newer rows one cluster reads in total; past it the newest row read is taken as a start (see saveIdsOf). */
const NEWER_CAP = 5000
/** Context reads in flight at once. */
const CONTEXT_PARALLEL = 8

/**
 * The save (the employee history's group, readEmployeeEditHistory) each of these account rows belongs to, as row id -> the id of the
 * save's NEWEST row. `rows` are the account's rows in `(changed_at DESC, id DESC)` order.
 *
 * The account read only sees the account's own rows, but the employee history groups ALL rows of an employee: another editor's row
 * between two of the account's saves splits them, and the group anchor (its newest row) decides who joins it. So a row's save cannot be
 * told from the account's rows alone. Only account rows of ONE employee within 60 s of each other (a "cluster") can share a save, so a
 * lone row is its own save and only a cluster reads context, metadata columns only: that employee's rows (any editor, NOT bookkeeping)
 * across the cluster's span, plus the NEWER rows needed to anchor it as the employee history does. A group's start is only known
 * from the rows newer than it, so the newer read goes up (oldest first) until a row that cannot join the group above it (another
 * editor, a delete, more than 60 s apart, or no newer row at all) — a definite group start — and grouping runs from there. The first
 * read holds NEWER_LIMIT rows; while it (and each following read of NEWER_BATCH rows, keyset-continued after the last row read) comes
 * back full without a definite start, the scan goes on, joins across the batch boundary included. It stops at a definite start, when
 * a read comes back short (the top of the history: the newest row read is a real start), or at NEWER_CAP newer rows in total.
 * Degenerate case: more than NEWER_CAP rows chained within 60 s by one editor on one employee (a bulk import). The newest row read is
 * then taken as a start although it may not be one, so every pair below it can shift by one against the employee history's grouping.
 */
async function saveIdsOf(admin: ReturnType<typeof createAdminClient>, rows: HistoryRow[]): Promise<Map<number, number>> {
  const saveOf = new Map<number, number>()
  const byEmployee = new Map<string, HistoryRow[]>()
  for (const r of rows) {
    const list = byEmployee.get(r.employee_id)
    if (list) list.push(r)
    else byEmployee.set(r.employee_id, [r])
  }
  const clusters: HistoryRow[][] = []
  for (const list of byEmployee.values()) {
    let current = [list[0]]
    for (let i = 1; i < list.length; i++) {
      // The previous account row must be able to join the newer one's group: same editor, within the window, no delete.
      if (joinsGroup(current[current.length - 1], list[i])) current.push(list[i])
      else { clusters.push(current); current = [list[i]] }
    }
    clusters.push(current)
  }
  const multi: HistoryRow[][] = []
  for (const c of clusters) {
    if (c.length === 1) saveOf.set(c[0].id, c[0].id)
    else multi.push(c)
  }
  const readCluster = async (cluster: HistoryRow[]) => {
    const newest = cluster[0]
    const oldest = cluster[cluster.length - 1]
    const readNewer = async (after: MetaRow, limit: number) =>
      rowsOf<MetaRow>(
        await (admin as any)
          .from('employee_edit_history')
          .select(META_COLUMNS)
          .eq('employee_id', newest.employee_id)
          .eq('bookkeeping', false)
          .or(`changed_at.gt."${after.changed_at}",and(changed_at.eq."${after.changed_at}",id.gt.${after.id})`)
          .order('changed_at', { ascending: true })
          .order('id', { ascending: true })
          .limit(limit),
      )
    // Newer rows, oldest first, starting at the cluster's newest row: find the nearest definite group start.
    const scanNewer = async (): Promise<MetaRow[]> => {
      const upward: MetaRow[] = [newest]
      let limit = NEWER_LIMIT
      for (;;) {
        const batch = await readNewer(upward[upward.length - 1], limit)
        const from = upward.length - 1
        upward.push(...batch)
        for (let i = from; i < upward.length - 1; i++) {
          // (the last row read is itself a start when nothing newer exists)
          if (!joinsGroup(upward[i + 1], upward[i])) return upward.slice(0, i + 1)
        }
        // A short read = the top of the history. At the cap the newest row read is taken as a start (the documented degenerate case).
        if (batch.length < limit || upward.length - 1 >= NEWER_CAP) return upward
        limit = Math.min(NEWER_BATCH, NEWER_CAP - (upward.length - 1))
      }
    }
    // pii-read: service-role — same gate as readPagedRows (the public reader ran requireEditHistoryAudience() first); metadata columns only
    const [within, upward] = await Promise.all([
      fetchAllRows<MetaRow>(
        () =>
          (admin as any)
            .from('employee_edit_history')
            .select(META_COLUMNS)
            .eq('employee_id', newest.employee_id)
            .eq('bookkeeping', false)
            .gte('changed_at', oldest.changed_at)
            .lte('changed_at', newest.changed_at)
            .order('changed_at', { ascending: false })
            .order('id', { ascending: false }),
        1000,
        { tiebreak: null },
      ),
      scanNewer(),
    ])
    const start = upward.length - 1
    const list: MetaRow[] = []
    for (let i = start; i >= 1; i--) list.push(upward[i])
    // `within` ends at the cluster's newest changed_at: rows tied with it that are newer in the order are already in `upward`.
    for (const r of within) if (!(r.changed_at === newest.changed_at && r.id > newest.id)) list.push(r)
    for (const group of groupEditRows(list)) for (const r of group) saveOf.set(r.id, group[0].id)
  }
  for (let i = 0; i < multi.length; i += CONTEXT_PARALLEL) await Promise.all(multi.slice(i, i + CONTEXT_PARALLEL).map(readCluster))
  return saveOf
}

/** The page's rows (newest first) as entries: consecutive rows of the same employee-history save form one entry. */
function groupBySave(rows: HistoryRow[], saveOf: ReadonlyMap<number, number>): HistoryRow[][] {
  const groups: HistoryRow[][] = []
  for (const r of rows) {
    const current = groups[groups.length - 1]
    if (current && saveOf.get(current[0].id) === saveOf.get(r.id)) current.push(r)
    else groups.push([r])
  }
  return groups
}

/** Shown for a live employee record whose name is blank (it is NOT the deleted one: the link stays). */
const UNNAMED_EMPLOYEE = 'Unnamed employee'

export type AccountEditHistoryPage =
  | { ok: true; entries: AccountEditHistoryEntry[]; nextCursor: EditHistoryCursor | null }
  | { ok: false }

/**
 * One page of the employee edits an ACCOUNT made, newest first (Manage Users sheet, "Edits made by this account"): rows where the
 * account is the actor OR the impersonator behind the actor (an officer acting as someone else still shows under the officer), never
 * system-bookkeeping. Same audience, grouping (per employee), paging and withheld values as readEmployeeEditHistory; the only addition
 * is the employee each entry changed (name from the live record; null = deleted).
 *
 * Throws when the caller is not an admin-tier session with the Human Resources section (BEFORE any privileged client exists).
 */
export async function readAccountEditHistory(
  accountId: string,
  opts: { limit?: number; cursor?: EditHistoryCursor | null } = {},
): Promise<AccountEditHistoryPage> {
  await requireEditHistoryAudience()
  if (!UUID_RE.test(accountId)) return { ok: false }
  const limit = Math.min(Math.max(opts.limit ?? EDIT_HISTORY_PAGE_SIZE, 1), 100)

  try {
    const admin = createAdminClient()
    const { rows, nextCursor, saveOf } = await readPagedRows(admin, { accountId }, { limit, cursor: opts.cursor ?? null, bookkeeping: false, saveIds: (r) => saveIdsOf(admin, r) })
    const [{ dir, resolve }, employeeNames] = await Promise.all([
      resolverFor(admin, rows),
      selectInChunksStrict<{ id: string; full_name: string | null }>(Array.from(new Set(rows.map((r) => r.employee_id))), (chunk) =>
        (admin as any).from('employees').select('id, full_name').in('id', chunk),
      IN_CHUNK_SIZE),
    ])
    // Row presence decides "deleted" (absent from the map -> null); a present row with a blank name is unnamed, not deleted.
    const names = new Map(employeeNames.map((e) => [e.id, e.full_name?.trim() || UNNAMED_EMPLOYEE]))
    const entries: AccountEditHistoryEntry[] = groupBySave(rows, saveOf!).map((group) => {
      const newest = group[0]
      return {
        id: newest.id,
        op: groupOp(group),
        changedAt: newest.changed_at,
        employeeId: newest.employee_id,
        employeeName: names.get(newest.employee_id) ?? null,
        // Nothing to attribute when the account itself edited; an impersonated edit names both sides.
        editor: newest.impersonator_id ? attributionLabel(newest.actor_id, newest.impersonator_id, dir) : null,
        changes: Object.entries(mergeGroupChanges(group)).map(([field, change]) => formatChange(field, change, resolve)),
      }
    })
    return { ok: true, entries, nextCursor }
  } catch (err) {
    console.error('[edit-history] account read failed', err instanceof Error ? { name: err.name } : {})
    return { ok: false }
  }
}
