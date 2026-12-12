// scripts/lib/movement-attachment-move.mjs
// Pure planning half of scripts/storage-cleanup/move-movement-attachments.mjs (PR #1533 part A): which legacy public-photos references
// move into the private movement-documents bucket, what to do about a destination that already exists, how a CAS outcome is read, and
// what is left over afterwards. No I/O: unit-tested in scripts/__tests__/move-movement-attachments.test.ts. The grammar comes from
// lib/movements/attachment-ref.ts (loaded by bare node: erasable TS only), the same parse the database and the viewing route use.
//
// Rules this module encodes (plan rev 3 part A, rev 3.1):
//   - the SOURCE OBJECT is derived from the PARSED path of the stored URL (raw reading, and the percent-decoded reading) - never from
//     fetching the URL and never from its host;
//   - raw and decoded name two DIFFERENT existing objects  ->  skip and report (we cannot know which one the writer meant);
//   - the DESTINATION NAME is the source name byte-for-byte; an existing destination is accepted only when size AND sha256 match;
//   - a CAS that returns false or EW410 leaves the row legacy and replans it next pass;
//   - NOTHING here (or in the script) ever deletes: sources become ordinary orphans and leave through the cron's claim protocol.
import {
  ATTACHMENT_COLUMNS, MOVEMENT_DOCUMENTS_BUCKET, inScope, parseAttachmentRef, privateRef,
} from '../../lib/movements/attachment-ref.ts'

export const SOURCE_BUCKET = 'photos'
export const DEST_BUCKET = MOVEMENT_DOCUMENTS_BUCKET
/** Where legacy movement attachments live in photos (a residual under either prefix is reported after the move). */
export const SOURCE_PREFIXES = ['guard-movements/', 'discipline/ias_guard_explanation/']
/** Every action planRef can return. There is deliberately no delete among them (asserted by the test). */
export const ACTIONS = ['already-private', 'invalid', 'out-of-scope', 'both-exist', 'source-missing', 'dest-ref-invalid', 'move']

/** The 22 allowlisted columns as [{ table, column, kind, scope }] (scope 'ias' for ias_records, else 'movement'). */
export function attachmentColumns() {
  const out = []
  for (const [table, c] of Object.entries(ATTACHMENT_COLUMNS)) {
    const scope = table === 'ias_records' ? 'ias' : 'movement'
    for (const column of c.scalar) out.push({ table, column, kind: 'scalar', scope })
    for (const column of c.array) out.push({ table, column, kind: 'array', scope })
  }
  return out
}

/** Stable identity of one stored reference (an array element is identified by its value: duplicates collapse, the CAS replaces them all). */
export const refKey = (r) => `${r.table}.${r.column}.${r.id}\u0000${r.value}`

/** Every non-empty stored reference of `rows` (each row { id, <column>: value | value[] | null }) of one table. */
export function enumerateRefs(table, rows) {
  const cols = attachmentColumns().filter((c) => c.table === table)
  const seen = new Set()
  const refs = []
  for (const row of rows) {
    for (const c of cols) {
      const v = row[c.column]
      const values = c.kind === 'array' ? (Array.isArray(v) ? v : []) : [v]
      for (const value of values) {
        if (typeof value !== 'string' || value === '') continue
        const ref = { table, id: row.id, column: c.column, kind: c.kind, scope: c.scope, value }
        const k = refKey(ref)
        if (seen.has(k)) continue
        seen.add(k)
        refs.push(ref)
      }
    }
  }
  return refs
}

/** decodeURIComponent that returns null instead of throwing on a malformed escape. */
export function safeDecode(s) {
  try { return decodeURIComponent(s) } catch { return null }
}

/**
 * Plan one reference. ctx = { source: Map<name, { size }> (photos objects under SOURCE_PREFIXES), dest: Map<name, { size }> (movement-documents) }.
 * Returns { action, ... } with action one of ACTIONS. Only 'move' carries work: { source, newValue, destExists, srcSize, dstSize }.
 */
export function planRef(ref, ctx) {
  const parsed = parseAttachmentRef(ref.value)
  if (parsed === null) return { action: 'invalid', reason: 'empty' }
  if (parsed.kind === 'private') return { action: 'already-private' }
  if (parsed.kind === 'invalid') return { action: 'invalid', reason: 'not a movement attachment reference' }
  if (!inScope(parsed, ref.scope)) return { action: 'out-of-scope', path: parsed.path }
  const raw = parsed.path
  const dec = safeDecode(raw)
  const rawObj = ctx.source.get(raw)
  const decObj = dec !== null && dec !== raw ? ctx.source.get(dec) : undefined
  if (rawObj && decObj) return { action: 'both-exist', raw, decoded: dec }
  const source = rawObj ? raw : decObj ? dec : null
  if (source === null) return { action: 'source-missing', raw, decoded: dec }
  const newValue = privateRef(source)   // destination name = source name, byte for byte
  const check = parseAttachmentRef(newValue)
  if (check?.kind !== 'private' || check.key !== source || !inScope(check, ref.scope, true)) {
    return { action: 'dest-ref-invalid', source }
  }
  const dst = ctx.dest.get(source)
  return { action: 'move', source, newValue, destExists: !!dst, srcSize: (rawObj ?? decObj).size, dstSize: dst?.size ?? null }
}

/**
 * A destination that exists (pre-existing, or just copied) is accepted only when size AND sha256 match the source.
 * fresh = this run made it: a mismatch is then a failed copy ('verify-failed'), otherwise somebody else's object ('conflict').
 */
export function decideDestination({ srcSize, srcSha, dstSize, dstSha, fresh = false }) {
  if (srcSize === dstSize && typeof srcSha === 'string' && srcSha.length > 0 && srcSha === dstSha) return 'verified'
  return fresh ? 'verify-failed' : 'conflict'
}

/** Read a movement_attachment_cas result: true = rewritten; false (row changed since the plan) or EW410 (source claimed for removal) = replan. */
export function classifyCas({ data, error }) {
  if (error) {
    const text = `${error.code ?? ''} ${error.message ?? ''} ${error.details ?? ''}`
    if (/EW410|storage_ref_retired/.test(text)) return 'replan-retired'
    return 'error'
  }
  return data === true ? 'rewritten' : 'replan-changed'
}

/**
 * Plan every reference. Returns
 *   copies    one entry per distinct source: { source, newValue-less dest name, destExists, srcSize, dstSize, refs: [ref...] }
 *   counts    per action
 *   reports   the non-move outcomes that need a human or the next pass: [{ action, ref, ...detail }] (already-private is not reported)
 */
export function buildPlan(refs, ctx) {
  const copies = new Map()
  const counts = Object.fromEntries(ACTIONS.map((a) => [a, 0]))
  const reports = []
  const planByRef = new Map()
  for (const ref of refs) {
    const p = planRef(ref, ctx)
    counts[p.action]++
    planByRef.set(refKey(ref), p)
    if (p.action === 'move') {
      const c = copies.get(p.source) ?? { source: p.source, dest: p.source, newValue: p.newValue, destExists: p.destExists, srcSize: p.srcSize, dstSize: p.dstSize, refs: [] }
      c.refs.push(ref)
      copies.set(p.source, c)
    } else if (p.action !== 'already-private') {
      reports.push({ ...p, ref })
    }
  }
  return { copies: [...copies.values()].sort((a, b) => (a.source < b.source ? -1 : 1)), counts, reports, planByRef }
}

/** The paged listing is complete only when the rows equal the database's own count for the same prefix. */
export function reconcileListing(rowCount, dbCount) {
  const count = dbCount == null ? NaN : Number(dbCount)
  return { ok: Number.isFinite(count) && rowCount === count, rows: rowCount, count }
}

const isObject = (r) => r.size != null && !r.name.endsWith('/.emptyFolderPlaceholder')

/**
 * What is left in photos under SOURCE_PREFIXES, judged against the CURRENT references (call it again after the pass for the final word).
 *   referenced   objects some legacy reference still names (raw or decoded path): `pending` when every such reference is in
 *                `pending` (a set of refKey: it will move this pass), else a BLOCKER listed with table.column.id - rerun the pass
 *   unreferenced objects nothing references: the orphan cron removes them (older than 8 days, through claim/remove/finish)
 *   unmatched    legacy values in scope that name no (unique) object, or are outside their column's namespace / invalid
 */
export function residualReport(objects, refs, pending = new Set()) {
  const byName = new Map()
  const unmatched = []
  const names = new Set(objects.filter(isObject).map((o) => o.name))
  for (const ref of refs) {
    const parsed = parseAttachmentRef(ref.value)
    if (!parsed || parsed.kind === 'private') continue
    if (parsed.kind === 'invalid') { unmatched.push({ ref, reason: 'invalid' }); continue }
    const dec = safeDecode(parsed.path)
    const hits = [parsed.path, ...(dec !== null && dec !== parsed.path ? [dec] : [])].filter((n) => names.has(n))
    if (hits.length === 0) {
      if (SOURCE_PREFIXES.some((p) => parsed.path.startsWith(p))) unmatched.push({ ref, reason: 'no object' })
      continue
    }
    for (const n of hits) {
      const list = byName.get(n) ?? []
      list.push(ref)
      byName.set(n, list)
    }
  }
  const referenced = []
  const unreferenced = []
  for (const name of [...names].sort()) {
    const rs = byName.get(name)
    if (!rs) { unreferenced.push(name); continue }
    referenced.push({
      name,
      refs: rs.map((r) => `${r.table}.${r.column}.${r.id}`),
      pending: rs.every((r) => pending.has(refKey(r))),
    })
  }
  return { referenced, unreferenced, unmatched }
}
