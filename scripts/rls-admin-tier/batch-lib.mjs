// scripts/rls-admin-tier/batch-lib.mjs
// The admin-tier batch engine (spec docs/superpowers/specs/2026-10-08-rls-admin-tier-pr1-design.md §4).
// Input is pg_policies text as Postgres deparses it, so every shape is canonical: the rules below match
// that spelling exactly, and anything they do not recognise is REFUSED (hasResidualAdmin), never skipped.
// Output is source text the generator writes into T1 units (docs/rls/apply-path-findings.md).
// replay-ok: emits catalog postconditions over pg_policies (schema, not rows); they hold on a from-zero replay.
import { adminLiteralIsLegacy, unwrappedHelperCalls } from '../lib/admin-tier-matchers.mjs'
import { T1_CAPS } from './check-unit-template.mjs'

export const TIER = '(SELECT public.is_admin_tier())'
export const ACTIVE = '(SELECT public.is_active_user())'
// Quote-aware whitespace normaliser for the rewrite and every policy-text comparison: runs of whitespace collapse to
// one space only OUTSIDE '…' literals (with '' escapes) and "…" identifiers; quoted content is kept byte-for-byte, so a
// rewrite never changes a string value ('two  spaces' stays) and diffPolicySets sees such a change.
const QUOTE_TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|[^'"]+|['"]/g
export const norm = (s) => (s == null ? null : s.replace(QUOTE_TOKEN, (t) => (t[0] === "'" || t[0] === '"' ? t : t.replace(/\s+/g, ' '))).trim())
// Mirrors the SQL side of the restore pins EXACTLY: regexp_replace(x, '\s+', ' ', 'g') collapses every run, quoted or
// not, and does not trim. It must NOT be the quote-aware norm(): the pin compares against pg_policies text collapsed by
// that SQL expression, so the JS side has to collapse the same way or the pin could never match a policy with a literal
// holding a double space.
export const collapseWsLikeSql = (s) => (s == null ? null : s.replace(/\s+/g, ' '))

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const UID = '( SELECT auth.uid() AS uid)'
const MYROLES = `( SELECT profiles.roles FROM profiles WHERE (profiles.id = ${UID}))`
const LIST_RE = String.raw`((?:'[a-z_]+'::text(?:, )?)+)`
const listOf = (s) => [...s.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1])
const listText = (roles) => roles.map((r) => `'${r}'::text`).join(', ')

// template: '@OP@' = the operator group (@> or &&), '@LIST@' = the role list, '@ROLE@' = one role literal (= ANY form).
const RULES = [
  { name: 'myroles', template: `(${MYROLES} @OP@ ARRAY[@LIST@])` },
  { name: 'myroles-p', template: `(( SELECT p.roles FROM profiles p WHERE (p.id = ${UID})) @OP@ ARRAY[@LIST@])` },
  { name: 'exists-wrapped', template: `( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND (p.roles @OP@ ARRAY[@LIST@])))) AS "exists")` },
  { name: 'exists-bare', template: `(EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND (p.roles @OP@ ARRAY[@LIST@]))))` },
  { name: 'exists-profiles', template: `(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (profiles.roles @OP@ ARRAY[@LIST@]))))` },
  { name: 'exists-profiles-any', template: `(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (@ROLE@ = ANY (profiles.roles)))))`, any: true },
].map((r) => ({
  ...r,
  re: new RegExp(esc(r.template).replace('@OP@', '(@>|&&)').replace('@LIST@', LIST_RE).replace('@ROLE@', `'([a-z_]+)'::text`), 'g'),
}))
const IS_ADMIN = '( SELECT is_admin() AS is_admin)'

// Positive-context guard (Codex 10-29). TIER is never NULL, but the myroles* scalar subqueries are NULL for a missing
// profile / NULL roles; NULL and false agree only where every ancestor is AND/OR. The guard does not parse: it refuses a
// policy that uses any non-monotone construct anywhere, and an atom whose immediate neighbours are not ( / AND / OR.
// Quoted literals are blanked first so a string such as 'NOT' never trips it.
const blankQuoted = (t) => t.replace(QUOTE_TOKEN, (x) => (x[0] === "'" || x[0] === '"' ? "''" : x))
const NON_POSITIVE = [
  /\bNOT\b/i, /\bCASE\b/i, /\bCOALESCE\s*\(/i, /\bNULLIF\s*\(/i, /\bIS\s+DISTINCT\s+FROM\b/i,
  /\bIS\s+(?:TRUE|FALSE|UNKNOWN)\b/i, /(?:=|<>|!=)\s*(?:true|false)\b/i,
]
const nonPositiveText = (t) => {
  const x = blankQuoted(t).replace(/\bIS\s+NOT\s+NULL\b/gi, 'IS_NOT_NULL')
  return NON_POSITIVE.some((re) => re.test(x))
}
const GUARD_MSG = (rule) => `${rule}: 'admin' atom in a non-positive context (NOT / CASE / coalesce / nullif / IS …); hand-rewrite it (override)`
// Text right before the atom must be the start, "(" groups, or AND / OR; right after it ")" groups then end, AND or OR.
// A "(" glued to a word (f(atom)), "= (atom)", "IN (atom)" and the like therefore refuse.
const positiveNeighbours = (before, after) => {
  const b = before.replace(/\(+$/, '')
  const a = after.replace(/^\)+/, '')
  return (b === '' || /\b(?:AND|OR) $/.test(b)) && (a === '' || /^ (?:AND|OR)\b/.test(a))
}

export function rewriteAdminAtoms(text, { isAdmin = false } = {}) {
  if (text == null) return { text: null, atoms: [] }
  let out = norm(text)
  const atoms = []
  let nonPositive // computed lazily, once, on the whole policy text
  for (const rule of RULES) {
    out = out.replace(rule.re, (whole, ...g) => {
      const offset = g[g.length - 2]
      const input = g[g.length - 1]
      const op = rule.any ? '=' : g[0]
      const roles = rule.any ? [g[0]] : listOf(g[1])
      if (!roles.includes('admin')) return whole
      if (op === '@>' && roles.length > 1) {
        throw new Error(`${rule.name}: @> ARRAY[${roles.join(', ')}] is contains-all, not a tier test; hand-rewrite it (override)`)
      }
      nonPositive ??= nonPositiveText(out)
      if (nonPositive || !positiveNeighbours(input.slice(0, offset), input.slice(offset + whole.length))) throw new Error(GUARD_MSG(rule.name))
      atoms.push({ rule: rule.name, roles })
      const rest = roles.filter((r) => r !== 'admin')
      if (rest.length === 0) return TIER
      return `(${TIER} OR ${rule.template.replace('@OP@', '&&').replace('@LIST@', listText(rest))})`
    })
  }
  if (isAdmin && out.includes(IS_ADMIN)) {
    out = out.split(IS_ADMIN).join(TIER)
    atoms.push({ rule: 'is-admin', roles: ['admin'] })
  }
  return { text: out, atoms }
}

// Also true for an array-literal spelling ('{admin}'::text[], '{supervisor,admin}'::text[]); \badmin\b keeps 'administrator' out.
export const hasResidualAdmin = (text) => text != null && /'admin'::text|'\{[^']*\badmin\b[^']*\}'/.test(text)

export function validateAfter(p) {
  const problems = []
  for (const [k, v] of [['USING', p.using], ['WITH CHECK', p.check]]) {
    if (v == null) continue
    if (hasResidualAdmin(v) || adminLiteralIsLegacy(v)) problems.push(`${p.table}.${p.name} ${k}: still gates on literal 'admin'`)
    if (unwrappedHelperCalls(v).length) problems.push(`${p.table}.${p.name} ${k}: unwrapped (bare) helper call`)
  }
  return problems
}

const ident = (s) => `"${s.replace(/"/g, '""')}"`
const lit = (s) => `'${s.replace(/'/g, "''")}'`
const roleList = (roles) => roles.map((r) => (r === 'public' ? 'public' : ident(r))).join(', ')

export function policyDdl(p) {
  const lines = [
    `DROP POLICY IF EXISTS ${ident(p.name)} ON public.${ident(p.table)};`,
    `CREATE POLICY ${ident(p.name)} ON public.${ident(p.table)}`,
    `    AS ${p.permissive} FOR ${p.cmd} TO ${roleList(p.roles)}`,
  ]
  if (p.using != null) lines.push(`    USING (${p.using})`)
  if (p.check != null) lines.push(`    WITH CHECK (${p.check})`)
  lines[lines.length - 1] += ';'
  return lines.map((l, i) => (i === 0 ? l : `  ${l}`)).join('\n')
}

const valuesList = (rows, f) => rows.map(f).join(',\n      ')
const tableList = (rows) => [...new Set(rows.map((r) => lit(r.table)))].join(', ')
const pairList = (rows) => valuesList(rows, (r) => `(${lit(r.table)}, ${lit(r.name)})`)

function setCheck(expected) {
  return `  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ${valuesList(expected, (e) => `(${lit(e.table)}, ${lit(e.name)}, ${lit(e.cmd)})`)}),
    have AS (SELECT tablename::text AS tbl, policyname::text AS pol, cmd::text AS cmd FROM pg_policies
              WHERE schemaname = 'public' AND tablename IN (${tableList(expected)}))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol, coalesce(w.cmd, h.cmd) AS cmd,
           CASE WHEN w.pol IS NULL THEN 'unexpected' ELSE 'missing' END AS what
      FROM want w FULL JOIN have h ON (w.tbl, w.pol, w.cmd) = (h.tbl, h.pol, h.cmd)
     WHERE w.pol IS NULL OR h.pol IS NULL
  LOOP
    problems := problems || format('%s policy public.%s.%s (%s)', r.what, r.tbl, r.pol, r.cmd);
  END LOOP;`
}

// A B unit that shares policies with its batch's A unit must refuse to run once the A unit's gate is on them: its
// DROP/CREATE would rebuild them from the pre-A text and silently lose the is_active_user() gate. Pre-batch these
// policies carry no gate, so "has is_active_user()" means the A unit ran. Sits right after the T1 caps (the template
// checker allows any statement after them; it only bans a second cap and an EXCEPTION WHEN handler).
const sqlMsg = (s) => lit(s).replace(/%/g, '%%')
function rerunGuard(label, groups) {
  return groups.map((g) => `
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND (tablename::text, policyname::text) IN (
      ${pairList(g.pairs)})
              AND coalesce(qual, '') || ' ' || coalesce(with_check, '') ~ 'is_active_user\\(\\)') THEN
    RAISE EXCEPTION ${sqlMsg(`rls batch unit ${label}: A-unit already applied on (${g.pairs.map((p) => `public.${p.table}.${p.name}`).join(', ')}); re-running this unit would drop its active-user gate`)};
  END IF;`).join('\n')
}

// emit 2 postconditions (B2+). Typed scalar comparisons only, never a record comparison (an anonymous record against
// uncast literals can raise "cannot compare dissimilar column types"); reuses the declared r record, so no new DECLARE
// line. Both sides sort in code-unit order (COLLATE "C" here, JS .sort() in the literal), so a multi-role policy compares
// order-free whatever the database default collation is. catalogSql's own dump order is not used by this comparison.
const roleSetCheck = (rows) => `
  FOR r IN WITH want(tbl, pol, perm, rls) AS (VALUES
      ${valuesList(rows, (p) => `(${lit(p.table)}::text, ${lit(p.name)}::text, ${lit(p.permissive)}::text, ARRAY[${[...p.roles].sort().map(lit).join(', ')}]::text[])`)})
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.permissive::text IS DISTINCT FROM w.perm
        OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls
  LOOP problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol); END LOOP;`
// The tier must sit in the clause the atom was rewritten in (a contains-anywhere test would pass a policy whose
// USING still gates on the literal but whose WITH CHECK already carries the tier).
const clauseTierCheck = (rows) => `
  FOR r IN WITH want(tbl, pol, u, c) AS (VALUES
      ${valuesList(rows, (t) => `(${lit(t.table)}::text, ${lit(t.name)}::text, ${t.clauses.includes('using')}, ${t.clauses.includes('check')})`)})
    SELECT w.tbl, w.pol, w.u, w.c, h.qual AS qual, h.with_check AS with_check FROM want w
      JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
  LOOP
    IF r.u AND coalesce(r.qual, '') !~ 'is_admin_tier\\(\\)' THEN problems := problems || format('not on the tier (USING): public.%s.%s', r.tbl, r.pol); END IF;
    IF r.c AND coalesce(r.with_check, '') !~ 'is_admin_tier\\(\\)' THEN problems := problems || format('not on the tier (WITH CHECK): public.%s.%s', r.tbl, r.pol); END IF;
  END LOOP;`

// B3a onward (batch option sourceGuard): the unit takes the lock its DROPs need FIRST (inside the lock_timeout cap), then refuses to
// replace any policy whose current definition is not the one the plan was built from (a policy tightened on prod after the drift check
// or the preflight would otherwise be silently reopened). Same collapse as the restore pins and the preflight assertions
// (regexp_replace(x, '\s+', ' ', 'g'); the JS side is collapseWsLikeSql), over cmd | permissive | roles (sorted, code-unit order) | USING | WITH CHECK.
// A policy that is absent also raises. The check raises before the first DROP, so nothing changes.
const sourceDef = (p) => [p.cmd, p.permissive, [...p.roles].sort().join(','), collapseWsLikeSql(p.using) ?? '', collapseWsLikeSql(p.check) ?? ''].join(' | ')
function sourceGuard(label, before) {
  const tables = [...new Set(before.map((p) => p.table))]
  return `  LOCK TABLE ${tables.map((t) => `public.${ident(t)}`).join(', ')} IN ACCESS EXCLUSIVE MODE;
  FOR r IN WITH want(tbl, pol, def) AS (VALUES
      ${valuesList(before, (p) => `(${lit(p.table)}::text, ${lit(p.name)}::text, ${lit(sourceDef(p))}::text)`)})
    SELECT w.tbl, w.pol FROM want w LEFT JOIN pg_policies h ON h.schemaname = 'public' AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
     WHERE h.policyname IS NULL OR h.cmd::text || ' | ' || h.permissive::text || ' | '
             || coalesce((SELECT string_agg(x::text, ',' ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x), '') || ' | '
             || regexp_replace(coalesce(h.qual, ''), '\\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(h.with_check, ''), '\\s+', ' ', 'g')
             IS DISTINCT FROM w.def
  LOOP problems := problems || format('public.%s.%s', r.tbl, r.pol); END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION ${lit(`rls batch unit ${label}: source policy changed or missing since the committed prod dump, nothing applied: `.replace(/%/g, '%%') + '%')}, array_to_string(problems, '; ');
  END IF;
`
}

export function unitSql({ label, header, ddl, expected, rewritten, activeGated = [], sharedWithActive = [], emit = 1, roleAsserts = ddl, clauseTier = [], sourceBefore = null }) {
  // emit 1 (B1, frozen byte-for-byte): one body test for the literal and one contains-anywhere tier test.
  // emit 2: roles/permissive, the tier per rewritten clause, then the residual regex that also catches an array literal.
  const residualRe = emit === 2 ? `'''admin''::text|''\\{[^'']*\\madmin\\M'` : `'''admin''::text'`
  const residualLoop = rewritten.length ? `
  FOR r IN SELECT tablename::text AS tbl, policyname::text AS pol, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS body FROM pg_policies
            WHERE schemaname = 'public' AND (tablename::text, policyname::text) IN (
      ${pairList(rewritten)})
  LOOP
    IF r.body ~ ${residualRe} THEN problems := problems || format('still literal admin: public.%s.%s', r.tbl, r.pol); END IF;${emit === 2 ? '' : `
    IF r.body !~ 'is_admin_tier\\(\\)' THEN problems := problems || format('not on the tier: public.%s.%s', r.tbl, r.pol); END IF;`}
  END LOOP;` : ''
  const tierCheck = emit === 2
    ? (roleAsserts.length ? roleSetCheck(roleAsserts) : '') + (clauseTier.length ? clauseTierCheck(clauseTier) : '') + residualLoop
    : residualLoop
  const gated = activeGated.length ? `
  FOR r IN SELECT tablename::text AS tbl, policyname::text AS pol FROM pg_policies
            WHERE schemaname = 'public' AND (tablename::text, policyname::text) IN (
      ${pairList(activeGated)})
              AND NOT ((qual IS NULL OR qual ~ 'is_active_user\\(\\)') AND (with_check IS NULL OR with_check ~ 'is_active_user\\(\\)')
                       AND (qual IS NOT NULL OR with_check IS NOT NULL))
  LOOP problems := problems || format('no active-user gate: public.%s.%s', r.tbl, r.pol); END LOOP;` : ''
  return `${header}

-- BEGIN UNIT
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  ${T1_CAPS[0]}
  ${T1_CAPS[1]}
${sourceBefore ? `${sourceGuard(label, sourceBefore)}` : ''}${sharedWithActive.length ? `${rerunGuard(label, sharedWithActive)}\n` : ''}
${ddl.map((p) => `  ${policyDdl(p)}`).join('\n\n')}

  -- Postconditions (problems accumulate, raise once).
${setCheck(expected)}
${tierCheck}${gated}
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch unit ${label}: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END UNIT
`
}

export function restoreSection({ label, before, expected, emit = 1 }) {
  // emit 2: the forward units' typed roles/permissive loop against the PRE-batch roles (a policy the batch moved off
  // public must end back TO public); it reuses r and the section's own problems array, so the DECLARE is unchanged.
  const roleCheck = emit === 2 && before.length ? `\n${roleSetCheck(before)}` : ''
  const pins = before.map((p) => `
  IF (SELECT regexp_replace(coalesce(qual, ''), '\\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = ${lit(p.table)} AND policyname = ${lit(p.name)})
     IS DISTINCT FROM ${lit(`${collapseWsLikeSql(p.using) ?? ''} | ${collapseWsLikeSql(p.check) ?? ''}`)} THEN
    problems := array_append(problems, ${lit(`not restored verbatim: public.${p.table}.${p.name}`)}::text);
  END IF;`).join('')
  return `-- BEGIN RESTORE ${label}
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  ${T1_CAPS[0]}
  ${T1_CAPS[1]}

${before.map((p) => `  ${policyDdl(p)}`).join('\n\n')}
${setCheck(expected)}${pins}${roleCheck}
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'rls batch restore ${label}: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END RESTORE ${label}
`
}

// `context`: tables the batch's policies READ but do not own (employees, sa_client_heads, …). Their columns are dumped
// so the differential can build them; their policies are never dumped or compared (a context table is not in `tl`).
export function catalogSql(tables, fns, context = []) {
  const tl = tables.map(lit).join(', ')
  const fl = fns.map(lit).join(', ')
  const cl = context.map((t) => `${lit(t)}, `).join('')
  return `SELECT json_build_object(
  'taken_at', now(),
  'server_version', current_setting('server_version'),
  'policies', (SELECT coalesce(json_agg(json_build_object(
      'schema', schemaname, 'table', tablename, 'name', policyname, 'cmd', cmd, 'permissive', permissive,
      'roles', (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(roles) x), 'using', qual, 'check', with_check)
      ORDER BY tablename, policyname, cmd), '[]'::json)
    FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tl})),
  'columns', (SELECT json_object_agg(relname, cols) FROM (
      SELECT c.relname::text AS relname,
             json_agg(json_build_object('name', a.attname::text, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum) AS cols
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
         AND c.relname IN (${tl}, ${cl}'profiles')
       GROUP BY c.relname) x),
  'functions', (SELECT coalesce(json_agg(json_build_object('name', p.proname::text, 'def', pg_get_functiondef(p.oid)) ORDER BY p.proname), '[]'::json)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname IN (${fl})),
  'realtime', (SELECT coalesce(json_agg(tablename::text ORDER BY tablename), '[]'::json)
    FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename IN (${tl})),
  'tier_without_admin', (SELECT count(*) FROM public.profiles
    WHERE roles && ARRAY['super_admin', 'department_manager']::text[] AND NOT roles @> ARRAY['admin']::text[])
)::text AS dump`
}
