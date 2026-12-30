// Pure half of scripts/check-orphan-photo-refs.mjs: the catalog query, the function-body parse and the comparison.
// Unit-tested in scripts/__tests__/orphan-photo-ref-invariant.test.ts; the runner's self-test proves the SQL actually
// sees a new photo column, a function that stopped reading one, and a skipped column that went away.

// The characters encodeURI leaves alone. supabase-js getPublicUrl() builds a photo's URL with encodeURI(key). Until
// 20261019121500 (#1503) get_orphan_storage_paths() compared the URL suffix to storage.objects.name WITHOUT decoding, so a
// photos-bucket object whose name holds anything else (a space, non-ASCII, '%', ...) was read as unreferenced and deleted
// while still referenced. Since that migration the function compares raw ∪ percent-decoded paths, so such an object is no
// longer deleted and this check is no longer the safeguard. It STAYS as a cheap belt-and-braces tripwire: a name encodeURI
// would escape is still never expected (lib/storage/safe-extension.ts stops new ones; production held none on 2026-10-13,
// 0 of 74,100), other code that compares a stored URL with an object name may not decode, and the decode itself is only
// proved by the sql-arms spec, not by this catalog query. Seeing one means a writer bypassed safeExtension — investigate.
export const ENCODE_URI_SAFE_NAME = "^[A-Za-z0-9;,/?:@&=+$_.!~*'()#-]*$"
export const ENCODED_NAME_EXAMPLES = 5

// Floors measured on the local replay 2026-10-09: 89 candidate columns (a replay of the whole history can only add
// to that), 46 referenced pairs in 20261009103000. Candidates are set to (count − 10); referenced to 40 (count − 6).
export const CANDIDATE_FLOOR = 79
export const REFERENCED_FLOOR = 40
// Columns the function MUST read. guard_soundoffs.photo_url is the original, deployment_soundoffs.photo_url is the one
// whose omission deleted four arrival photos on 2026-10-09.
export const REQUIRED_REFS = [['guard_soundoffs', 'photo_url'], ['deployment_soundoffs', 'photo_url']]
export const FUNCTION_SIGNATURE = 'public.get_orphan_storage_paths(integer)'
// 20270314100000: a stored reference may also be the app link /media/photos/<key>. The arms do not take that prefix off; the function adds the
// app-link paths on top (that union reads no table, so it is not an arm). A restatement that loses it lists photos in use as orphans.
// Since 20270320100100 it is two pieces of text: the strip of the prefix with its row filter, and the union of what was stripped.
export const APP_LINK_BRANCH = "regexp_replace(path, '^(https?://[^/]+)?/media/photos/', '') AS bare FROM paths WHERE strpos(path, '/media/photos/') > 0"
export const APP_LINK_UNION = 'UNION ALL SELECT bare FROM odd'
// 20261019121900 (part R of #1533, the storage retirement protocol): storage_reference_arms() is THE registry of every column that
// can hold a storage reference, and every registry table carries one BEFORE INSERT OR UPDATE OF <its columns> row trigger that
// refuses (or, on sound-offs, degrades) a NEW reference to a retired object. The registry must equal the arms of
// get_orphan_storage_paths (table, column, scalar|array) and each trigger must carry exactly its table's registry columns.
// COVERAGE (plan F7): "every writer of a registry column". Escalation jsonb snapshots and non-registry tables are outside the
// barrier on purpose (they never protect an object from the orphan query either).
export const REGISTRY_FUNCTION = 'public.storage_reference_arms()'
export const BARRIER_TRIGGER = 'a_storage_ref_not_retired'
export const REGISTRY_FLOOR = 40

const IDENT = /^[a-z_][a-z0-9_]*$/

/** A column name that could plausibly hold a storage path or URL. Kept in one place so the SQL and the tests agree. */
export const NAME_PATTERN =
  '(^|_)(photo|photos|image|images|attachment|attachments|proof|evidence|letter|cert|file|files|document|documents|video|videos|logo|signature|explanation|form|picture|selfie|scan|upload|media)(_|$)|_urls?$|_path$'

/**
 * One result set, three row kinds (ORDER BY kind, table, column):
 *   candidate — every column of a public base table (relkind r, p; tables named _snap_* are throwaway copies) whose type can
 *               hold a reference (text, text[], varchar, varchar[], json, jsonb) and whose name matches NAME_PATTERN
 *   column    — EVERY column of every public table the function reads, so a column the function reads but that no longer
 *               exists is provable from the same result (dangling-reference)
 *   function  — the body of get_orphan_storage_paths (def), for the parse
 *   registry  — every row of storage_reference_arms(): table, column, def = 'kind|bucket'
 *   trigger   — every public a_storage_ref_not_retired trigger: table, name, def = JSON {args, type, enabled, cols} (tgargs as
 *               escaped text, tgtype bits, tgenabled, the UPDATE OF columns)
 *   encoded-object — ALWAYS one row: count of photos-bucket storage.objects whose name encodeURI would escape (in "column", as
 *               text) and up to ENCODED_NAME_EXAMPLES of their names as a JSON array (def). parseEncodedObjects reads it.
 * pg_get_functiondef errors if the function is missing, which is the loud answer.
 */
export function buildCandidatesSql() {
  const def = `pg_get_functiondef('${FUNCTION_SIGNATURE}'::regprocedure)`
  return `SELECT 'candidate' AS kind, c.relname AS "table", a.attname AS "column", NULL::text AS def
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname !~ '^_snap_'
   AND a.atttypid IN ('text'::regtype, '_text'::regtype, 'varchar'::regtype, '_varchar'::regtype, 'jsonb'::regtype, 'json'::regtype)
   AND a.attname ~ '${NAME_PATTERN}'
UNION ALL
SELECT 'column', c.relname, a.attname, NULL::text
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
   AND c.relname IN (SELECT m[1] FROM regexp_matches(${def}, '(?:FROM|JOIN)\\s+public\\.([a-z_][a-z0-9_]*)', 'g') AS m)
UNION ALL
SELECT 'function', 'get_orphan_storage_paths', 'body', ${def}
UNION ALL
SELECT 'registry', a.tbl, a.col, a.kind || '|' || a.bucket FROM ${REGISTRY_FUNCTION} a
UNION ALL
SELECT 'trigger', c.relname, t.tgname,
       json_build_object('args', encode(t.tgargs, 'escape'), 'type', t.tgtype::int, 'enabled', t.tgenabled::text,
         'cols', coalesce((SELECT json_agg(x.attname::text ORDER BY x.attname) FROM pg_attribute x
                            WHERE x.attrelid = t.tgrelid AND x.attnum = ANY (t.tgattr::int2[])), '[]'::json))::text
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND t.tgname = '${BARRIER_TRIGGER}' AND NOT t.tgisinternal
UNION ALL
SELECT 'encoded-object', 'objects', e.n::text,
       (SELECT coalesce(json_agg(x.name), '[]'::json)::text
          FROM (SELECT o.name FROM storage.objects o
                 WHERE o.bucket_id = 'photos' AND o.name !~ '${ENCODE_URI_SAFE_NAME.replace(/'/g, "''")}'
                 ORDER BY o.name LIMIT ${ENCODED_NAME_EXAMPLES}) x)
  FROM (SELECT count(*) AS n FROM storage.objects
         WHERE bucket_id = 'photos' AND name !~ '${ENCODE_URI_SAFE_NAME.replace(/'/g, "''")}') e
 ORDER BY 1, 2, 3`
}

// An arm reads one column one of three ways:
//   SELECT <col> AS ref FROM public.<table>                                      (20270320100100 and later)
//   regexp_replace(<col>, '<pattern>', '<repl>') [AS path] FROM public.<table>   (earlier bodies)
//   SELECT unnest(<col>) AS <alias> FROM public.<table>                          (arrays, both)
// Alignment padding and the optional AS alias are tolerated. The outer `regexp_replace(u, ...) FROM (SELECT unnest ...` of
// an array arm is followed by `(`, not `public.`, so it cannot match as the scalar shape and is read through its unnest.
const QUOTED = `'(?:[^']|'')*'`
const SCALAR_ARM = new RegExp(`regexp_replace\\(\\s*([a-z_][a-z0-9_]*)\\s*,\\s*${QUOTED}\\s*(?:,\\s*${QUOTED}\\s*)?\\)\\s*(?:AS\\s+[a-z_][a-z0-9_]*\\s+)?FROM\\s+public\\.([a-z_][a-z0-9_]*)`, 'gi')
const RAW_SCALAR_ARM = /\bSELECT\s+([a-z_][a-z0-9_]*)\s+AS\s+ref\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi
const ARRAY_ARM = /unnest\(\s*([a-z_][a-z0-9_]*)\s*\)\s+AS\s+[a-z_][a-z0-9_]*\s+FROM\s+public\.([a-z_][a-z0-9_]*)/gi
const ANY_ARM = /\bFROM\s+public\.[a-z_][a-z0-9_]*/gi

/** Every distinct (table, column) the function body reads, in first-seen order. */
export function parseReferencedPairs(fnDef) {
  const seen = new Map()
  const add = (table, column) => { const k = key(table.toLowerCase(), column.toLowerCase()); if (!seen.has(k)) seen.set(k, split(k)) }
  for (const m of fnDef.matchAll(SCALAR_ARM)) add(m[2], m[1])
  for (const m of fnDef.matchAll(RAW_SCALAR_ARM)) add(m[2], m[1])
  for (const m of fnDef.matchAll(ARRAY_ARM)) add(m[2], m[1])
  return [...seen.values()]
}

/** `FROM public.<table>` occurrences in the body vs arms the parser understood (neither de-duplicated): a gap is an arm of an unread shape. */
export function countArms(fnDef) {
  return {
    seen: [...fnDef.matchAll(ANY_ARM)].length,
    parsed: [SCALAR_ARM, RAW_SCALAR_ARM, ARRAY_ARM].reduce((n, arm) => n + [...fnDef.matchAll(arm)].length, 0),
  }
}

export function parseInventory(text) {
  const j = JSON.parse(text)
  if (!j || !Array.isArray(j.skipped) || typeof j.reasonCodes !== 'object' || j.reasonCodes === null) {
    throw new Error('orphan-photo-ref inventory: expected { reasonCodes, skipped[] }')
  }
  for (const e of j.skipped) {
    if (!IDENT.test(e?.table ?? '') || !IDENT.test(e?.column ?? '')) {
      throw new Error(`orphan-photo-ref inventory: unsafe identifier ${JSON.stringify(e)}`)
    }
    if (!Object.hasOwn(j.reasonCodes, e.reason)) throw new Error(`orphan-photo-ref inventory: unknown reason ${JSON.stringify(e)}`)
  }
  return j
}

const key = (t, c) => `${t}.${c}`
const split = (k) => { const i = k.indexOf('.'); return { table: k.slice(0, i), column: k.slice(i + 1) } }

/**
 * candidates — rows {table, column} of kind candidate; referenced — [{table, column}] from parseReferencedPairs;
 * existing — rows of kind candidate OR column (default: the candidates alone).
 * Kinds, in report order: duplicate, both, unreferenced (the one that matters), stale-skipped, dangling-reference.
 */
export function compareInventory(candidates, referenced, inv, existing = candidates) {
  const cand = new Set(candidates.map((r) => key(r.table, r.column)))
  const exists = new Set(existing.map((r) => key(r.table, r.column)))
  const ref = new Set(referenced.map((r) => key(r.table, r.column)))
  const findings = []
  const skipped = new Set()
  for (const e of inv.skipped) {
    const k = key(e.table, e.column)
    if (skipped.has(k)) findings.push({ kind: 'duplicate', ...split(k) })
    skipped.add(k)
  }
  for (const k of skipped) if (ref.has(k)) findings.push({ kind: 'both', ...split(k) })
  for (const k of cand) if (!ref.has(k) && !skipped.has(k)) findings.push({ kind: 'unreferenced', ...split(k) })
  for (const k of skipped) if (!cand.has(k)) findings.push({ kind: 'stale-skipped', ...split(k) })
  for (const k of ref) if (!exists.has(k)) findings.push({ kind: 'dangling-reference', ...split(k) })
  const order = ['duplicate', 'both', 'unreferenced', 'stale-skipped', 'dangling-reference']
  return findings.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || key(a.table, a.column).localeCompare(key(b.table, b.column)))
}

/**
 * The encoded-object row of the catalog query -> findings. Throws when the row is absent (a query that stopped looking would
 * report "none" over a population of zero). A finding is { kind: 'encoded-object-name', table: 'storage.objects',
 * column: 'photos', count, examples } — table/column are constants so the runner's self-test can key on them.
 */
export function encodedObjectFindings(rows) {
  const row = rows.find((r) => r.kind === 'encoded-object')
  if (!row) throw new Error('orphan-photo-ref: the query returned no encoded-object row — the object-name check is blind')
  const count = Number(row.column)
  if (!Number.isInteger(count) || count < 0) throw new Error(`orphan-photo-ref: unreadable encoded-object count ${JSON.stringify(row.column)}`)
  if (count === 0) return []
  return [{ kind: 'encoded-object-name', table: 'storage.objects', column: 'photos', count, examples: JSON.parse(row.def ?? '[]') }]
}

/** candidates — candidate rows; referenced — parsed pairs; fnDef — the function body (optional: skips the arm-count check). */
export function censusProblems(candidates, referenced, fnDef) {
  const cand = new Set(candidates.map((r) => key(r.table, r.column)))
  const ref = new Set(referenced.map((r) => key(r.table, r.column)))
  const out = []
  if (cand.size < CANDIDATE_FLOOR) out.push(`census: ${cand.size} candidate photo columns, below the floor ${CANDIDATE_FLOOR} — the query is blind or the schema shrank; "no findings" would mean nothing`)
  if (ref.size < REFERENCED_FLOOR) out.push(`census: get_orphan_storage_paths reads ${ref.size} columns, below the floor ${REFERENCED_FLOOR} — the body parse is blind or the function lost arms`)
  for (const [t, c] of REQUIRED_REFS) if (!ref.has(key(t, c))) out.push(`census: required reference ${t}.${c} is not read by get_orphan_storage_paths`)
  if (fnDef !== undefined) {
    const { seen, parsed } = countArms(fnDef)
    if (seen > parsed) out.push(`census: the function body has ${seen} "FROM public.<table>" arms but only ${parsed} were understood — a new arm has a shape parseReferencedPairs does not read (scripts/lib/orphan-photo-ref-invariant.mjs)`)
    if (!fnDef.includes(APP_LINK_BRANCH) || !fnDef.includes(APP_LINK_UNION)) out.push('census: get_orphan_storage_paths does not read the /media/photos/ app link form — a photo named only that way would be listed as an orphan')
  }
  return out
}

/** Every distinct (table, column, kind) the function body reads: kind is 'array' for an unnest arm, else 'scalar'. */
export function parseReferencedArms(fnDef) {
  const seen = new Map()
  for (const m of fnDef.matchAll(SCALAR_ARM)) seen.set(key(m[2].toLowerCase(), m[1].toLowerCase()), 'scalar')
  for (const m of fnDef.matchAll(RAW_SCALAR_ARM)) seen.set(key(m[2].toLowerCase(), m[1].toLowerCase()), 'scalar')
  for (const m of fnDef.matchAll(ARRAY_ARM)) seen.set(key(m[2].toLowerCase(), m[1].toLowerCase()), 'array')
  return [...seen].map(([k, kind]) => ({ ...split(k), kind }))
}

// tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE, 32 TRUNCATE, 64 INSTEAD
const WANT_TYPE = 1 | 2 | 4 | 16
const UNWANTED_TYPE = 8 | 32 | 64

const triggerArgs = (args) => {
  const parts = String(args ?? '').split('\\000')
  if (parts.at(-1) === '') parts.pop()
  const triples = new Map()
  for (let i = 0; i + 2 < parts.length; i += 3) triples.set(parts[i], `${parts[i + 1]}|${parts[i + 2]}`)
  return { triples, malformed: parts.length % 3 !== 0 }
}

/**
 * Registry parity and trigger coverage, as findings of the same { kind, table, column } shape as compareInventory.
 *   registry-missing  an arm of get_orphan_storage_paths that the registry lacks (the barrier would not guard that column)
 *   registry-extra    a registry column the function does not read
 *   registry-kind     scalar vs array disagree
 *   trigger-missing   a registry table without the barrier trigger (column '-')
 *   trigger-extra     the barrier trigger on a table that is not in the registry ('-')
 *   trigger-type      not an enabled BEFORE ROW INSERT OR UPDATE trigger ('-')
 *   trigger-columns   a registry column missing from the trigger's UPDATE OF list, or a listed column that is not registered
 *   trigger-args      a registry column whose (kind, bucket) the trigger arguments do not carry, or an argument for an unregistered column
 * arms — parseReferencedArms(function body); registry — rows {table, column, def:'kind|bucket'}; triggers — rows {table, def: JSON}.
 */
export function registryFindings(arms, registry, triggers) {
  const out = []
  const fnArms = new Map(arms.map((a) => [key(a.table, a.column), a.kind]))
  const reg = new Map(registry.map((r) => [key(r.table, r.column), String(r.def).split('|')]))
  for (const [k, kind] of fnArms) {
    if (!reg.has(k)) out.push({ kind: 'registry-missing', ...split(k) })
    else if (reg.get(k)[0] !== kind) out.push({ kind: 'registry-kind', ...split(k) })
  }
  for (const k of reg.keys()) if (!fnArms.has(k)) out.push({ kind: 'registry-extra', ...split(k) })

  const regByTable = new Map()
  for (const [k, [kind, bucket]] of reg) {
    const { table, column } = split(k)
    if (!regByTable.has(table)) regByTable.set(table, new Map())
    regByTable.get(table).set(column, `${kind}|${bucket}`)
  }
  const trgByTable = new Map()
  for (const t of triggers) {
    if (trgByTable.has(t.table)) out.push({ kind: 'trigger-type', table: t.table, column: '-' })
    trgByTable.set(t.table, JSON.parse(t.def))
  }
  for (const [table, want] of regByTable) {
    const t = trgByTable.get(table)
    if (!t) { out.push({ kind: 'trigger-missing', table, column: '-' }); continue }
    if ((t.type & WANT_TYPE) !== WANT_TYPE || (t.type & UNWANTED_TYPE) !== 0 || t.enabled !== 'O') out.push({ kind: 'trigger-type', table, column: '-' })
    const cols = new Set(t.cols ?? [])
    for (const c of want.keys()) if (!cols.has(c)) out.push({ kind: 'trigger-columns', table, column: c })
    for (const c of cols) if (!want.has(c)) out.push({ kind: 'trigger-columns', table, column: c })
    const { triples, malformed } = triggerArgs(t.args)
    if (malformed) out.push({ kind: 'trigger-args', table, column: '-' })
    for (const [c, kb] of want) if (triples.get(c) !== kb) out.push({ kind: 'trigger-args', table, column: c })
    for (const c of triples.keys()) if (!want.has(c)) out.push({ kind: 'trigger-args', table, column: c })
  }
  for (const table of trgByTable.keys()) if (!regByTable.has(table)) out.push({ kind: 'trigger-extra', table, column: '-' })
  const order = ['registry-missing', 'registry-extra', 'registry-kind', 'trigger-missing', 'trigger-extra', 'trigger-type', 'trigger-columns', 'trigger-args']
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || key(a.table, a.column).localeCompare(key(b.table, b.column)))
}

/** The registry read must not be blind: a floor on rows, and the same two required columns as the function. */
export function registryCensusProblems(registry, triggers) {
  const out = []
  const reg = new Set(registry.map((r) => key(r.table, r.column)))
  if (reg.size < REGISTRY_FLOOR) out.push(`census: ${reg.size} registry arms in ${REGISTRY_FUNCTION}, below the floor ${REGISTRY_FLOOR} — the read is blind or the registry lost arms`)
  for (const [t, c] of REQUIRED_REFS) if (!reg.has(key(t, c))) out.push(`census: required reference ${t}.${c} is not in the registry ${REGISTRY_FUNCTION}`)
  if (triggers.length < 1) out.push(`census: no ${BARRIER_TRIGGER} trigger found — the read is blind or the barrier is gone`)
  return out
}
