// In-memory stand-in for the service-role client the import actions use, plus the two database functions they call (mcdo_import_commit and
// mcdo_import_revert), so a test reads what a call did to the stores instead of asserting on request shapes. The functions apply the payload the way
// the SQL does (B1's freshness rule: every snapshot row must still be contained in the live row; the replay of a committed attempt answers
// `committed` and writes nothing). Shared by the import action tests; the pgTAP file proves the real SQL.
export type Row = Record<string, any>
export type RpcOut = { data: unknown; error: { code?: string; message?: string } | null; status?: number }
type Call = { table: string; op: 'insert' | 'update' | 'delete'; payload?: unknown; filters: [string, string, unknown][] }

export const db = {
  /** mcdo_stores */
  stores: [] as Row[],
  /** The import being committed / revised / undone. */
  imp: null as Row | null,
  /** Every OTHER import row (for "the newest committed import"). */
  importRows: [] as Row[],
  detachments: [] as Row[],
  /** Every write that went through from(): the new commit and Undo write nothing this way (the function does). */
  calls: [] as Call[],
  rpcCalls: [] as { fn: string; args: Record<string, any> }[],
  /** Selects, for assertions on what was read. */
  reads: [] as { table: string; cols: string; filters: [string, string, unknown][]; orders: unknown[][] }[],
  /** One entry per import-function call, consumed in order; `apply` runs the default behaviour (the call lands). */
  script: [] as ((apply: () => RpcOut) => RpcOut | Promise<RpcOut>)[],
  /** Store ids a roving list or a report points at: deleting one is refused with 23503 and the whole call rolls back. */
  referenced: new Set<string>(),
  failStoreRead: false,
  failNewestRead: false,
  failReread: false,
  /** audit_log rows the Undo function wrote IN its own transaction (the app writes none for an Undo). */
  auditRows: [] as Row[],
}

export function resetDb() {
  Object.assign(db, { stores: [], imp: null, importRows: [], detachments: [], calls: [], rpcCalls: [], reads: [], script: [], auditRows: [], referenced: new Set(), failStoreRead: false, failNewestRead: false, failReread: false })
}

export const fileRow = (o: Row = {}): Row => ({
  store_code: '1', store_name: 'Alpha', region: 'North', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann', rgm_contact: '1', rgm_email: 'a+synthetic@mcd.com.ph', ...o,
})
export const storeRow = (o: Row = {}): Row => ({
  id: 's1', store_code: '1', store_name: 'Alpha', region: 'North', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann', rgm_contact: '1', rgm_email: 'a+synthetic@mcd.com.ph',
  manually_edited: false, closed_at: null, source_quarter: 'May 2026',
  last_imported_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z', detachment_id: null, edited_at: null, ...o,
})
export function stagePreview(stores: Row[], rows: Row[], payloadExtra: Row = {}, imp: Row = {}) {
  db.stores = stores
  db.imp = { id: 'imp1', status: 'preview', source_quarter: 'Sep 2026', payload_rev: 0, pre_image: null, commit_attempt: null, committed_at: null, parsed_payload: { rows, ...payloadExtra }, ...imp }
}

const BEFORE_KEYS = ['id', 'store_code', 'store_name', 'region', 'pc', 'om_name', 'om_phone', 'om_email', 'oc_name', 'oc_phone', 'oc_email', 'rgm_name', 'rgm_contact', 'rgm_email',
  'closed_at', 'manually_edited', 'source_quarter', 'last_imported_at', 'updated_at']
const ans = (data: Record<string, unknown>): RpcOut => ({ data, error: null, status: 200 })
const refuse = (code: string, status = 400): RpcOut => ({ data: null, error: { code, message: 'database text that must never reach a screen' }, status })

// B1's order: committed_at DESC NULLS LAST, id DESC.
function newestCommitted(): Row | null {
  const rows = [...db.importRows, ...(db.imp ? [db.imp] : [])].filter((r) => r.status === 'committed')
  rows.sort((a, b) => {
    if (!!a.committed_at !== !!b.committed_at) return a.committed_at ? -1 : 1
    if (a.committed_at !== b.committed_at) return a.committed_at > b.committed_at ? -1 : 1
    return a.id > b.id ? -1 : 1
  })
  return rows[0] ?? null
}

let tick = 0
function commit(a: Record<string, any>): RpcOut {
  const imp = db.imp
  if (!imp || imp.id !== a.p_import_id) return refuse('P0002')
  if (imp.status === 'committed' && imp.commit_attempt === a.p_attempt) return ans({ status: 'committed', committed_at: imp.committed_at })
  if (imp.status !== 'preview') return ans({ status: 'not_preview', import_status: imp.status })
  if ([...db.importRows, imp].some((r) => r.status === 'preview' && r.pre_image)) return ans({ status: 'legacy_partial' })
  // the audit context and the owed notices are validated before any write (constant refusals), like the SQL's steps 2b / 2c
  const au = a.p_audit, nt = a.p_notices
  if (!a.p_actor || !au || typeof au !== 'object' || typeof au.actor_role !== 'string' || ['anonymous', 'system'].includes(au.actor_role)) return refuse('P0001')
  if (!nt || typeof nt !== 'object' || Array.isArray(nt) || nt.v !== 1 || typeof nt.quarter !== 'string' || !['contact', 'closed', 'droppedColumns', 'layoutSuspect'].every((k) => Array.isArray(nt[k])) || !nt.closed.every((x: unknown) => typeof x === 'string')) return refuse('22023')
  if (imp.payload_rev !== a.p_payload_rev) return ans({ status: 'payload_changed' })
  const snap = a.p_snapshot as Row[]
  const fresh = snap.length === db.stores.length && snap.every((u) => {
    const s = db.stores.find((x) => x.id === u.id)
    return !!s && Object.entries(u).every(([k, v]) => s[k] === v)
  })
  if (!fresh || (newestCommitted()?.id ?? null) !== (a.p_latest_import_id ?? null)) return ans({ status: 'stale' })
  const writeIds = new Set((a.p_writes as Row[]).map((w) => w.id))
  const before = db.stores.filter((s) => writeIds.has(s.id)).map((s) => Object.fromEntries(BEFORE_KEYS.map((k) => [k, s[k]])))
  for (const i of a.p_inserts as Row[]) db.stores.push({ manually_edited: false, closed_at: null, detachment_id: null, edited_at: null, updated_at: null, ...i })
  for (const w of a.p_writes as Row[]) Object.assign(db.stores.find((s) => s.id === w.id)!, w.set)
  const at = `2026-12-01T00:00:0${(tick = (tick + 1) % 10)}.000Z`
  Object.assign(imp, {
    status: 'committed', committed_at: at, commit_attempt: a.p_attempt, counts: a.p_counts, columns_present: a.p_columns_present,
    pre_image: { version: 1, inserted: (a.p_inserts as Row[]).map((i) => i.id), updated: before, detachments: [], firstAttemptAt: at },
    notices: a.p_notices, notices_done: [], notices_emailed: [], notices_claim: null, notices_claimed_at: null, notices_sent_at: null,
  })
  // the one history row, in the same transaction (the same-attempt replay above returns before this and writes none)
  db.auditRows.push({
    actor_id: a.p_actor, actor_email: typeof au.actor_email === 'string' ? au.actor_email.toLowerCase() : null, actor_role: au.actor_role,
    action: 'mcdo_import.commit', resource_type: 'mcdo_store_import', resource_id: imp.id, ip: au.ip ?? null, user_agent: au.user_agent ?? null,
    metadata: { quarter: imp.source_quarter, counts: a.p_counts },
  })
  return ans({ status: 'committed', committed_at: at })
}

function revert(a: Record<string, any>): RpcOut {
  const imp = db.imp
  if (!imp || imp.id !== a.p_import_id) return refuse('P0002')
  const pre0 = imp.pre_image as { inserted?: unknown[]; updated?: unknown[] } | null
  // the same attempt again (a lost answer): nothing is written; the counts are the Undo record's lengths
  if (imp.status === 'reverted' && imp.revert_attempt && imp.revert_attempt === a.p_attempt) return ans({ status: 'reverted', deleted: pre0?.inserted?.length ?? 0, restored: pre0?.updated?.length ?? 0, detachmentsSkipped: db.auditRows.find((r) => r.resource_id === imp.id)?.metadata.detachmentsSkipped ?? 0 })
  if (imp.status !== 'committed') return ans({ status: 'not_committed', import_status: imp.status })
  if (!imp.pre_image || !imp.committed_at) return ans({ status: 'no_undo' })
  if (imp.pre_image.version !== 1) return ans({ status: 'bad_version' })
  if (newestCommitted()?.id !== imp.id) return ans({ status: 'newer' })
  // the audit context is validated before any write (constant refusal), like the SQL
  const au = a.p_audit
  if (!a.p_actor || !au || typeof au !== 'object' || typeof au.actor_role !== 'string' || ['anonymous', 'system'].includes(au.actor_role)) return refuse('P0001')
  const pre = imp.pre_image as { inserted: string[]; updated: Row[]; detachments?: { id: string; store_id?: string }[] }
  // the posts the restore leaves alone, counted at call time (after the locks, in the SQL): a recorded store no longer linked to its post, gone, or recorded without its id
  const skipped = (pre.detachments ?? []).filter((d) => !d.store_id || db.stores.find((s) => s.id === d.store_id)?.detachment_id !== d.id).length
  const gone = new Set(pre.inserted)
  if (db.stores.some((s) => gone.has(s.id) && db.referenced.has(s.id))) return refuse('23503', 409)
  let deleted = 0
  for (let i = db.stores.length - 1; i >= 0; i--) if (gone.has(db.stores[i].id)) { db.stores.splice(i, 1); deleted++ }
  let restored = 0
  for (const b of pre.updated) {
    const s = db.stores.find((x) => x.id === b.id)
    if (!s) continue
    for (const k of Object.keys(b)) if (k !== 'id') s[k] = b[k]   // a present key writes that value, null included
    restored++
  }
  Object.assign(imp, { status: 'reverted', reverted_by: a.p_actor, revert_attempt: a.p_attempt })
  // the trigger of the Undo transaction: what is still owed is cancelled
  if (imp.notices && !imp.notices_sent_at) Object.assign(imp, { notices_sent_at: '2026-12-01T00:00:09.000Z', notices_claim: null, notices_claimed_at: null, notices_emailed: [] })
  // the one audit row, in the same transaction, with the REAL counts (the same-attempt replay above returns before this and writes none)
  db.auditRows.push({
    actor_id: a.p_actor, actor_email: typeof au.actor_email === 'string' ? au.actor_email.toLowerCase() : null, actor_role: au.actor_role,
    action: 'mcdo_import.revert', resource_type: 'mcdo_store_import', resource_id: imp.id, ip: au.ip ?? null, user_agent: au.user_agent ?? null,
    metadata: { deleted, restored, detachmentsSkipped: skipped },
  })
  return ans({ status: 'reverted', deleted, restored, detachmentsSkipped: skipped })
}

function builder(table: string) {
  type F = [string, string, unknown]
  const filters: F[] = []
  const orders: unknown[][] = []
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select'
  let payload: unknown
  let cols = ''
  let selectAfterWrite = false
  let range: [number, number] | undefined
  let single = false
  const b: Record<string, unknown> = {}
  const chain = (m: string) => (...a: unknown[]) => {
    if (m === 'insert' || m === 'update' || m === 'delete') { op = m; payload = a[0] }
    else if (m === 'select') { if (op === 'select') cols = String(a[0] ?? ''); else selectAfterWrite = true }
    if (m === 'eq' || m === 'in' || m === 'neq' || m === 'gt') filters.push([m, String(a[0]), a[1]])
    if (m === 'not') filters.push(['not', String(a[0]), a[2]])
    if (m === 'order') orders.push([a[0], (a[1] as { ascending?: boolean; nullsFirst?: boolean } | undefined)?.ascending, (a[1] as { nullsFirst?: boolean } | undefined)?.nullsFirst])
    if (m === 'range') range = [a[0] as number, a[1] as number]
    if (m === 'single' || m === 'maybeSingle') single = true
    return b
  }
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'neq', 'gt', 'not', 'order', 'range', 'limit', 'single', 'maybeSingle']) b[m] = chain(m)
  const eqOf = (col: string) => filters.find(([m, c]) => m === 'eq' && c === col)?.[2]
  b.then = (resolve: (v: unknown) => void) => {
    if (op !== 'select') {
      db.calls.push({ table, op, payload, filters })
      if (table === 'mcdo_store_imports' && op === 'insert') return resolve({ data: { id: 'new1', payload_rev: 0 }, error: null })
      if (table === 'mcdo_store_imports' && op === 'update' && db.imp && eqOf('id') === db.imp.id) {
        // the compare-and-set: the row must still match every equality in the filter
        const match = filters.every(([m, c, v]) => m !== 'eq' || db.imp![c] === v) && filters.filter(([m]) => m === 'not').every(([, c]) => db.imp![c] != null)
        if (match) Object.assign(db.imp, payload)
        return resolve({ data: selectAfterWrite ? (match ? [{ id: db.imp.id }] : []) : null, error: null })
      }
      return resolve({ data: selectAfterWrite ? [] : null, error: null })
    }
    db.reads.push({ table, cols, filters, orders })
    const out = (data: unknown) => resolve({ data, error: null })
    const fail = () => resolve({ data: null, error: { code: 'XX000', message: 'boom' } })
    if (table === 'mcdo_store_imports') {
      if (filters.some(([m, c, v]) => m === 'eq' && c === 'status' && v === 'committed')) {
        if (db.failNewestRead) return fail()
        const n = newestCommitted()
        return out(n ? { id: n.id, committed_at: n.committed_at ?? null, file_saved_at: n.parsed_payload?.fileSavedAt ?? null, file_date_basis: n.parsed_payload?.fileDateBasis ?? null, source_quarter: n.source_quarter ?? null, columns_present: n.columns_present ?? null } : null)
      }
      if (eqOf('id') !== undefined) {
        if ((cols === 'status, commit_attempt' || cols === 'status, revert_attempt') && db.failReread) return fail()
        return db.imp && eqOf('id') === db.imp.id ? out(db.imp) : resolve({ data: null, error: single ? { code: 'PGRST116', message: 'no rows' } : null })
      }
      return out(db.importRows)
    }
    if (table === 'mcdo_stores') {
      if (db.failStoreRead) return fail()
      const ids = filters.find(([m, c]) => m === 'in' && c === 'id')?.[2] as string[] | undefined
      if (filters.some(([m, c, v]) => m === 'eq' && c === 'manually_edited' && v === true)) {   // the newest hand edit (the older-file check of parse and revise)
        const edited = db.stores.filter((s) => s.manually_edited && s.edited_at).sort((a, b) => (a.edited_at < b.edited_at ? 1 : -1))
        return out(single ? (edited[0] ? { edited_at: edited[0].edited_at } : null) : edited)
      }
      const rows = ids ? db.stores.filter((s) => ids.includes(s.id)) : db.stores
      return out(rows.slice(range?.[0] ?? 0, (range?.[1] ?? 999) + 1).map((r) => structuredClone(r)))   // a read hands back copies, as the wire does
    }
    if (table === 'detachments') {
      const ids = filters.find(([m, c]) => m === 'in' && c === 'id')?.[2] as string[] | undefined
      return out(ids ? db.detachments.filter((d) => ids.includes(d.id)) : db.detachments)
    }
    return out([])
  }
  return b
}

export function fakeAdmin() {
  return {
    from: (t: string) => builder(t),
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    rpc: async (fn: string, rawArgs: Record<string, any>): Promise<RpcOut> => {
      const args = structuredClone(rawArgs)   // what crosses the wire is a copy: later changes to the app's arrays must not reach it
      db.rpcCalls.push({ fn, args })
      if (fn !== 'mcdo_import_commit' && fn !== 'mcdo_import_revert') return { data: null, error: null }
      const apply = () => (fn === 'mcdo_import_commit' ? commit(args) : revert(args))
      const s = db.script.shift()
      return s ? s(apply) : apply()
    },
  }
}
/** The import-function calls only (not the held-send re-checks). */
export const importCalls = (fn = 'mcdo_import_commit') => db.rpcCalls.filter((c) => c.fn === fn)
export const lost = (): never => { throw new Error('socket closed') }
