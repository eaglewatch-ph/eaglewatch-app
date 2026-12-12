// scripts/lib/rls-differential.mjs
// replay-ok: SQL builders for a disposable sql-arms fixture with synthetic rows, not a migration generator.
//
// The differential arm (spec §4: "each identity's own before as the baseline, coverage floor, negative
// controls"). In a throwaway Postgres it rebuilds the batch tables (every column, no constraints, plus
// arm_row as a key and arm_mark as a write target no policy reads), loads prod's policies as they are today,
// and records, for every identity × table × probe form × row, whether the identity may do it. Writes are
// attempted for real and undone with a private SQLSTATE (AU001). Two shapes per write: PostgREST's filtered
// shape (WHERE/RETURNING, so SELECT policies apply too) and a plain shape (no WHERE, no RETURNING, no column
// read: only the write policy applies), whose effect is read back through a SECURITY DEFINER reader before
// the undo. UPDATE_MOVE gives a row another row's policy-relevant values, so WITH CHECK is judged on CHANGED
// values; UPDATE_SET writes another row's values as constants with no WHERE, so WITH CHECK is judged on changed
// values even where the caller cannot SELECT the row (a supervisor on disciplinary_records). Passes:
//   before    — prod's policies, profiles as stored
//   injected  — prod's policies, 'admin' added to every super_admin / DM (what mergeAdminRoles does today)
//   after     — the batch's migration files applied, profiles as stored
// Context tables: tables the batch's policies READ but do not change (employees, sa_client_heads, …). They are built from the
// dump's columns with RLS OFF and SELECT granted to authenticated, seeded with LINK_ROWS + extraRows, and never probed. Why RLS
// off is sound: a B rewrite replaces only admin atoms, each with TIER, and for every identity TIER equals the injected atom, so
// a rewritten policy has the same value as the injected one for EVERY context state; the context only decides which untouched
// branches are live (pinned by the per-branch witnesses and negative controls, not by this harness). What RLS-off can weaken
// is witness power, never the equivalence. Stated limitation: the context tables' own policies are neither modelled nor compared.
// Context FUNCTIONS (the dump's functions outside FN_ORDER) are created after every table, callee first. Their bodies are the
// dump's, so the fixture uses what prod had when it was dumped; that they still match prod at apply time is pinned by
// `generate-batch.mjs --check-prod` (function definitions compared). On prod, the direct `employees` reads in B2 policies are made
// by active users (each such policy is `is_active_user()`-gated) and the other context reads go through SECURITY DEFINER helpers,
// which bypass RLS on prod exactly as RLS-off does in the fixture.
// Oracle for a batch: after == injected (today's effective access), minus the DECLARED per-identity deltas,
// each of which must happen and, for a loss, be complete. Oracle for a restore: after(restore) == before.
import { policyDdl } from '../rls-admin-tier/batch-lib.mjs'

export const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const EMP = (n) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`
// Detachment / client ids for context-table rows. Their own ranges (a000 / b000), disjoint from UUID_VALUES (8000 / 9000),
// so a batch table's generated rows never carry them: only an `extraRows` row can join on one.
export const DET = (n) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
export const CLI = (n) => `00000000-0000-4000-b000-${String(n).padStart(12, '0')}`

export const IDENTITIES = [
  { key: 'admin', n: 1, roles: ['admin'], status: 'active' },
  { key: 'super_only', n: 2, roles: ['super_admin'], status: 'active' },
  { key: 'dm_only', n: 3, roles: ['department_manager'], status: 'active' },
  { key: 'super_admin', n: 4, roles: ['super_admin', 'admin'], status: 'active' },
  { key: 'sa', n: 5, roles: ['sa'], status: 'active' },
  { key: 'supervisor', n: 6, roles: ['supervisor'], status: 'active' },
  { key: 'guard', n: 7, roles: ['guard'], status: 'active' },
  { key: 'discipline_officer', n: 8, roles: ['discipline_officer'], status: 'active' },
  { key: 'inactive_admin', n: 9, roles: ['admin'], status: 'inactive' },
  { key: 'inactive_super_admin', n: 14, roles: ['super_admin', 'admin'], status: 'inactive' },
  { key: 'inactive_supervisor', n: 10, roles: ['supervisor'], status: 'inactive' },
  { key: 'no_profile', n: 11, roles: null, status: null },
  { key: 'null_roles', n: 12, roles: null, status: 'active' },
  { key: 'empty_roles', n: 13, roles: [], status: 'active' },
]
export const FORMS = {
  SELECT: ['SELECT'],
  INSERT: ['INSERT'],
  UPDATE: ['UPDATE', 'UPDATE_PLAIN', 'UPDATE_MOVE', 'UPDATE_SET'],
  DELETE: ['DELETE', 'DELETE_PLAIN'],
}
export const formsOf = (cmd) => (cmd === 'ALL' ? Object.values(FORMS).flat() : FORMS[cmd])

// Row owners: every identity whose ownership can matter, two linked employees, and NULL.
const OWNER_N = [1, 2, 4, 5, 6, 7, 8, 9]
const UUID_VALUES = [...OWNER_N.map((n) => `'${uid(n)}'`), `'${EMP(7)}'`, `'${EMP(6)}'`, null]
const UUID_ARRAY_VALUES = [`ARRAY['${uid(7)}']::uuid[]`, `ARRAY['${uid(6)}']::uuid[]`, null]
// Employees the identities are linked to, both ways prod links them (user_id, linked_user_ids).
const LINK_ROWS = {
  employees: [
    { id: `'${EMP(7)}'`, user_id: `'${uid(7)}'` },
    { id: `'${EMP(6)}'`, linked_user_ids: `ARRAY['${uid(6)}']::uuid[]` },
  ],
}
const BUILTIN = /^(uuid|text|integer|bigint|smallint|boolean|date|numeric(\(.*\))?|jsonb|json|real|double precision|interval|inet|bytea|text\[\]|uuid\[\]|integer\[\]|character varying(\(\d+\))?|timestamp (with|without) time zone|time without time zone)$/
const colType = (t) => (BUILTIN.test(t) ? t : 'text')
const q = (s) => `"${s.replace(/"/g, '""')}"`
const lit = (s) => `'${s.replace(/'/g, "''")}'`
const word = (c) => new RegExp(`(^|[^a-z_])${c}([^a-z_]|$)`)

export function rowsFor(table, columns, policyTexts, extra = []) {
  const text = policyTexts.join(' ')
  const varying = columns.filter((c) => word(c.name).test(text))
  const valuesOf = (c) => {
    if (c.type === 'uuid') return UUID_VALUES
    if (c.type === 'uuid[]') return UUID_ARRAY_VALUES
    if (c.type === 'boolean') return ['true', 'false', null]
    if (/^(text|character varying)/.test(c.type)) {
      const lits = [...text.matchAll(new RegExp(`${c.name} = '([^']*)'::`, 'g'))].map((m) => lit(m[1]))
      return [...new Set([...lits, "'arm-other'"]), null]
    }
    return [null]
  }
  const base = [{}]
  for (const c of varying) for (const v of valuesOf(c)) base.push({ [c.name]: v })
  const names = new Set(columns.map((c) => c.name))
  return [
    ...base.map((r) => Object.fromEntries(varying.map((c) => [c.name, c.name in r ? r[c.name] : null]))),
    ...extra.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => names.has(k)))),
  ]
}

const UNDO = `RAISE EXCEPTION USING ERRCODE = 'AU001';`
const CATCH = (onDenied) => `EXCEPTION WHEN SQLSTATE 'AU001' THEN NULL; WHEN insufficient_privilege THEN ${onDenied}`
const CAPTURE_FN = `
-- Reads a table as its owner (RLS does not apply to the superuser that owns it): the plain write forms
-- observe their own effect through it, inside the subtransaction that is then undone.
CREATE FUNCTION public.arm_present(p_t text, p_marked boolean) RETURNS int[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
DECLARE got int[];
BEGIN
  EXECUTE format('SELECT coalesce(array_agg(arm_row ORDER BY arm_row), ''{}'') FROM public.%I WHERE %s', p_t,
                 CASE WHEN p_marked THEN 'arm_mark = 1' ELSE 'true' END) INTO got;
  RETURN got;
END $f$;
GRANT EXECUTE ON FUNCTION public.arm_present(text, boolean) TO anon, authenticated;

-- "c1 = '<row s value>', c2 = NULL" for the policy-relevant columns, read from the unprotected source copy.
CREATE FUNCTION public.arm_setlist(p_t text, p_row int, p_cols text[]) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE out text;
BEGIN
  EXECUTE format('SELECT %s FROM arm_src.%I WHERE arm_row = %s',
                 (SELECT string_agg(format('format(%L, quote_nullable(%I::text))', quote_ident(c) || ' = %s', c), ' || '', '' || ') FROM unnest(p_cols) c),
                 p_t, p_row) INTO out;
  RETURN out;
END $f$;
GRANT EXECUTE ON FUNCTION public.arm_setlist(text, int, text[]) TO anon, authenticated;

CREATE FUNCTION public.arm_capture(p_pass text, p_ident text, p_only text[]) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE t text; cols text[]; collist text; r int; s int; i int; n int; got int[]; src int[]; failed boolean;
BEGIN
  FOR t, cols IN SELECT a.tbl, a.cols FROM public.arm_tables a WHERE p_only IS NULL OR a.tbl = ANY (p_only) ORDER BY a.tbl LOOP
    EXECUTE format('SELECT coalesce(array_agg(arm_row ORDER BY arm_row), ''{}'') FROM arm_src.%I', t) INTO src;

    got := '{}';
    BEGIN
      EXECUTE format('SELECT coalesce(array_agg(arm_row), ''{}'') FROM public.%I', t) INTO got;
    EXCEPTION WHEN insufficient_privilege THEN got := '{}';
    END;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'SELECT', x FROM unnest(got) x;

    -- DELETE, PostgREST shape (WHERE + RETURNING: SELECT policies apply too)
    got := '{}';
    BEGIN
      EXECUTE format('WITH d AS (DELETE FROM public.%I WHERE arm_row IS NOT NULL RETURNING arm_row) SELECT coalesce(array_agg(arm_row), ''{}'') FROM d', t) INTO got;
      ${UNDO}
    ${CATCH("got := '{}';")}
    END;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'DELETE', x FROM unnest(got) x;

    -- DELETE, plain (only the DELETE policy applies); effect read back as the owner
    got := '{}';
    BEGIN
      EXECUTE format('DELETE FROM public.%I', t);
      got := ARRAY(SELECT x FROM unnest(src) x EXCEPT SELECT y FROM unnest(public.arm_present(t, false)) y);
      ${UNDO}
    ${CATCH("got := '{}';")}
    END;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'DELETE_PLAIN', x FROM unnest(got) x;

    -- UPDATE, PostgREST shape; a WITH CHECK refusal (42501) of the set falls back to one row at a time
    got := '{}'; failed := false;
    BEGIN
      EXECUTE format('WITH u AS (UPDATE public.%I SET arm_row = arm_row WHERE arm_row IS NOT NULL RETURNING arm_row) SELECT coalesce(array_agg(arm_row), ''{}'') FROM u', t) INTO got;
      ${UNDO}
    ${CATCH('failed := true;')}
    END;
    IF failed THEN
      got := '{}';
      FOREACH r IN ARRAY src LOOP
        BEGIN
          EXECUTE format('UPDATE public.%I SET arm_row = arm_row WHERE arm_row = %s', t, r);
          GET DIAGNOSTICS n = ROW_COUNT;
          IF n > 0 THEN got := got || r; END IF;
          ${UNDO}
        ${CATCH('NULL;')}
        END;
      END LOOP;
    END IF;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'UPDATE', x FROM unnest(got) x;

    -- UPDATE, plain: a constant into a column no policy reads, no WHERE (only the UPDATE policy applies)
    got := '{}';
    BEGIN
      EXECUTE format('UPDATE public.%I SET arm_mark = 1', t);
      got := public.arm_present(t, true);
      ${UNDO}
    ${CATCH("got := '{}';")}
    END;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'UPDATE_PLAIN', x FROM unnest(got) x;

    -- UPDATE_MOVE: row r takes row r+1's policy-relevant values (WITH CHECK on changed values)
    got := '{}';
    IF cardinality(cols) > 0 THEN
      collist := (SELECT string_agg(quote_ident(c), ', ') FROM unnest(cols) c);
      FOR i IN 1 .. cardinality(src) LOOP
        r := src[i];
        s := src[(i % cardinality(src)) + 1];
        BEGIN
          EXECUTE format('UPDATE public.%I SET (%s) = (SELECT %s FROM arm_src.%I WHERE arm_row = %s) WHERE arm_row = %s', t, collist, collist, t, s, r);
          GET DIAGNOSTICS n = ROW_COUNT;
          IF n > 0 THEN got := got || r; END IF;
          ${UNDO}
        ${CATCH('NULL;')}
        END;
      END LOOP;
    END IF;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'UPDATE_MOVE', x FROM unnest(got) x;

    -- UPDATE_SET: row s's policy-relevant values written as constants over every row the UPDATE policy admits,
    -- no WHERE / RETURNING / column read (no SELECT dependence). Allowed cell = s (the values could be written).
    got := '{}';
    IF cardinality(cols) > 0 THEN
      FOREACH s IN ARRAY src LOOP
        BEGIN
          EXECUTE format('UPDATE public.%I SET %s, arm_mark = 1', t, public.arm_setlist(t, s, cols));
          IF cardinality(public.arm_present(t, true)) > 0 THEN got := got || s; END IF;
          ${UNDO}
        ${CATCH('NULL;')}
        END;
      END LOOP;
    END IF;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'UPDATE_SET', x FROM unnest(got) x;

    -- INSERT: every generated row, one at a time (WITH CHECK)
    got := '{}';
    FOREACH r IN ARRAY src LOOP
      BEGIN
        EXECUTE format('INSERT INTO public.%I SELECT * FROM arm_src.%I WHERE arm_row = %s', t, t, r);
        got := got || r;
        ${UNDO}
      ${CATCH('NULL;')}
      END;
    END LOOP;
    INSERT INTO public.arm_matrix SELECT p_pass, p_ident, t, 'INSERT', x FROM unnest(got) x;
  END LOOP;
END $f$;
GRANT EXECUTE ON FUNCTION public.arm_capture(text, text, text[]) TO anon, authenticated;`

/**
 * The dump's functions in creation order: a function whose definition names another one in the list comes after it, the
 * name breaks ties, a cycle throws. (A "name" is a whole identifier: is_admin does not match is_admin_tier.) Dependency
 * detection is a whole-identifier mention anywhere in the definition; a false positive (a comment, a string) can only throw a
 * (loud) false cycle, never reorder silently.
 */
export function orderFunctions(fns) {
  const names = [...new Set(fns.map((f) => f.name))]
  const deps = new Map(fns.map((f) => [f, names.filter((n) => n !== f.name && new RegExp(`(?<![a-z0-9_])${n}(?![a-z0-9_])`, 'i').test(f.def))]))
  const out = []
  const emitted = new Set()
  let left = [...fns].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  while (left.length) {
    const next = left.find((f) => deps.get(f).every((d) => emitted.has(d)))
    if (!next) throw new Error(`differential fixture: function dependency cycle among ${[...new Set(left.map((f) => f.name))].join(', ')}`)
    out.push(next)
    left = left.filter((f) => f !== next)
    if (!left.some((f) => f.name === next.name)) emitted.add(next.name)
  }
  return out
}

const FN_ORDER = ['has_admin_tier_role', 'is_admin_tier', 'is_admin', 'is_admin_or_supervisor', 'is_active_user']
const rank = (n) => (FN_ORDER.includes(n) ? FN_ORDER.indexOf(n) : FN_ORDER.length)

/**
 * @param {{ dump: any, tables: string[], context?: string[], batchPolicyCmds: {table: string, cmd: string}[], extraRows?: Record<string, Record<string, string|null>[]>, mustAllow?: {table: string, cmd: string, ident: string}[] }} a
 */
export function fixtureSql({ dump, tables, context = [], batchPolicyCmds, extraRows = {}, mustAllow = [] }) {
  const policies = dump.policies.filter((p) => tables.includes(p.table))
  for (const p of policies) {
    const casts = [...`${p.using ?? ''} ${p.check ?? ''}`.matchAll(/::([a-z_][a-z0-9_]*)/g)].map((m) => m[1])
    const odd = casts.filter((c) => !BUILTIN.test(c) && !/^(text|uuid|boolean|integer|bigint|date|timestamptz|regclass|name)$/.test(c))
    if (odd.length) throw new Error(`policy public.${p.table}.${p.name} casts to ${odd.join(', ')}; the fixture maps that type to text — add the type to the fixture first`)
  }
  // A harness-owned LINK_ROWS row may name a column the dump lacks (it is filtered silently); an extraRows entry is the batch
  // author's and must not: a typo there would silently weaken a witness.
  for (const t of [...tables, ...context]) {
    const have = new Set(dump.columns[t]?.map((c) => c.name))
    for (const row of extraRows[t] ?? []) {
      for (const k of Object.keys(row)) if (dump.columns[t] && !have.has(k)) throw new Error(`extraRows for ${t} names column ${k}, which ${t} does not have in the dump`)
    }
  }
  for (const t of context) {
    if (tables.includes(t)) throw new Error(`context table ${t} is also a batch table: it would be both probed and unprotected`)
    if (!dump.columns[t]) throw new Error(`context table ${t} has no columns in the dump (regenerate it with the batch's context.tables)`)
  }
  // The FN_ORDER helpers read only profiles, so they come first; every other dump function (a context function) reads context
  // tables and check_function_bodies validates it at CREATE, so it comes after every table, callee first.
  const fns = dump.functions.filter((f) => FN_ORDER.includes(f.name)).sort((a, b) => rank(a.name) - rank(b.name))
  const ctxFns = orderFunctions(dump.functions.filter((f) => !FN_ORDER.includes(f.name)))
  const out = [`
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $f$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
-- Simplification (documented): prod lets a user read their own profile row; the literal policies only ever read that row.
CREATE POLICY arm_own_profile ON public.profiles FOR SELECT TO authenticated USING (id = (SELECT auth.uid()));
GRANT SELECT ON public.profiles TO authenticated;
INSERT INTO public.profiles (id, roles, status) VALUES
${IDENTITIES.filter((i) => i.status !== null).map((i) => `  ('${uid(i.n)}', ${i.roles === null ? 'NULL' : `ARRAY[${i.roles.map(lit).join(', ')}]::text[]`}, '${i.status}')`).join(',\n')};
`]
  for (const f of fns) out.push(`${f.def};`)
  out.push(`CREATE SCHEMA arm_src;
GRANT USAGE ON SCHEMA arm_src TO anon, authenticated;
CREATE TABLE public.arm_tables (tbl text PRIMARY KEY, nrows int NOT NULL, cols text[] NOT NULL);
CREATE TABLE public.arm_matrix (pass text, ident text, tbl text, cmd text, arm_row int);
CREATE TABLE public.arm_deltas (k text, ident text, tbl text, cmd text);
CREATE TABLE public.arm_policy_cmds (tbl text, cmd text);
CREATE TABLE public.arm_must_allow (tbl text, cmd text, ident text);
GRANT INSERT ON public.arm_matrix TO anon, authenticated;
GRANT SELECT ON public.arm_tables TO anon, authenticated;`)
  // 1. Every table first: a policy may reference a table that comes later in the list (edr_read → employees).
  for (const t of tables) {
    out.push(`CREATE TABLE public.${q(t)} (${dump.columns[t].map((c) => `${q(c.name)} ${colType(c.type)}`).join(', ')}, arm_row int, arm_mark int);`)
  }
  for (const t of context) out.push(`CREATE TABLE public.${q(t)} (${dump.columns[t].map((c) => `${q(c.name)} ${colType(c.type)}`).join(', ')}, arm_row int);`)
  for (const f of ctxFns) out.push(`${f.def};`)
  // 2. Rows, source copies, RLS, grants.
  const moveCols = {}
  for (const t of tables) {
    const cols = dump.columns[t]
    const texts = policies.filter((p) => p.table === t).map((p) => `${p.using ?? ''} ${p.check ?? ''}`)
    const rows = rowsFor(t, cols, texts, [...(LINK_ROWS[t] ?? []), ...(extraRows[t] ?? [])])
    moveCols[t] = [...new Set(rows.flatMap((r) => Object.keys(r)))]
    rows.forEach((r, i) => {
      const keys = Object.keys(r)
      out.push(`INSERT INTO public.${q(t)} (${[...keys.map(q), 'arm_row'].join(', ')}) VALUES (${[...keys.map((k) => r[k] ?? 'NULL'), i + 1].join(', ')});`)
    })
    out.push(`CREATE TABLE arm_src.${q(t)} AS SELECT * FROM public.${q(t)};
GRANT SELECT ON arm_src.${q(t)} TO anon, authenticated;
ALTER TABLE public.${q(t)} ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.${q(t)} TO authenticated;
INSERT INTO public.arm_tables VALUES (${lit(t)}, ${rows.length}, ARRAY[${moveCols[t].map(lit).join(', ')}]::text[]);`)
  }
  // 2b. Context tables: rows only (LINK_ROWS + extraRows), no RLS, readable, not probed.
  for (const t of context) {
    const names = new Set(dump.columns[t].map((c) => c.name))
    ;[...(LINK_ROWS[t] ?? []), ...(extraRows[t] ?? [])].forEach((row, i) => {
      const keys = Object.keys(row).filter((k) => names.has(k))
      out.push(`INSERT INTO public.${q(t)} (${[...keys.map(q), 'arm_row'].join(', ')}) VALUES (${[...keys.map((k) => row[k] ?? 'NULL'), i + 1].join(', ')});`)
    })
    out.push(`GRANT SELECT ON public.${q(t)} TO authenticated;`)
  }
  // 3. Prod's policies, once every table they may reference exists.
  for (const p of policies) out.push(policyDdl(p).replace(/^DROP POLICY IF EXISTS [^\n]*\n\s*/, ''))
  // 4. Bookkeeping for the oracle checks.
  for (const c of batchPolicyCmds) {
    for (const f of formsOf(c.cmd)) {
      if ((f === 'UPDATE_MOVE' || f === 'UPDATE_SET') && !moveCols[c.table]?.length) continue
      out.push(`INSERT INTO public.arm_policy_cmds VALUES (${lit(c.table)}, ${lit(f)});`)
    }
  }
  for (const m of mustAllow) out.push(`INSERT INTO public.arm_must_allow VALUES (${lit(m.table)}, ${lit(m.cmd)}, ${lit(m.ident)});`)
  out.push(CAPTURE_FN)
  return out.join('\n')
}

export function captureSql(pass, only) {
  const onlySql = only ? `ARRAY[${only.map(lit).join(', ')}]` : 'NULL'
  const who = [
    ...IDENTITIES.map((i) => ({ key: i.key, role: 'authenticated', claims: `{"sub":"${uid(i.n)}","role":"authenticated"}` })),
    { key: 'anon', role: 'anon', claims: '{"role":"anon"}' }, // never '': auth.uid() casts the setting to json
  ]
  return who.map((w) => `RESET ROLE;
SELECT set_config('request.jwt.claims', '${w.claims}', false);
SET ROLE ${w.role};
SELECT public.arm_capture('${pass}', '${w.key}', ${onlySql});`).join('\n') + '\nRESET ROLE;\n'
}

export const INJECT_ADMIN = `CREATE TABLE public.arm_roles_saved AS SELECT id, roles FROM public.profiles;
UPDATE public.profiles SET roles = roles || ARRAY['admin']::text[]
 WHERE roles && ARRAY['super_admin', 'department_manager']::text[] AND NOT roles @> ARRAY['admin']::text[];`
export const UNINJECT_ADMIN = `UPDATE public.profiles p SET roles = s.roles FROM public.arm_roles_saved s WHERE s.id = p.id;`

// Run after a full capture, as the superuser: every probe was undone, so the fixture must be exactly as built.
export const leakCheckSql = `DO $leak$
DECLARE t text; nr int; n int;
BEGIN
  FOR t, nr IN SELECT tbl, nrows FROM public.arm_tables ORDER BY tbl LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF n <> nr THEN RAISE EXCEPTION 'differential: capture leaked rows into %: % rows, the fixture built %', t, n, nr; END IF;
    EXECUTE format('SELECT count(*) FROM public.%I WHERE arm_mark IS NOT NULL', t) INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'differential: capture leaked arm_mark onto % row(s) of %', n, t; END IF;
  END LOOP;
END $leak$;`

export const deltasSql = (rows) => rows.length === 0 ? '' :
  `INSERT INTO public.arm_deltas (k, ident, tbl, cmd) VALUES\n${rows.map((r) => `  (${lit(r.k)}, ${lit(r.ident)}, ${lit(r.table)}, ${lit(r.cmd)})`).join(',\n')};`

export function compareSql({ from, to, coverage = false, floor = 0, tierFlip = false }) {
  const F = lit(from)
  const T = lit(to)
  return `CREATE TEMP TABLE arm_d AS
  WITH a AS (SELECT ident, tbl, cmd, arm_row FROM public.arm_matrix WHERE pass = ${F}),
       b AS (SELECT ident, tbl, cmd, arm_row FROM public.arm_matrix WHERE pass = ${T})
  SELECT 'lost'::text AS k, x.* FROM (SELECT * FROM a EXCEPT SELECT * FROM b) x
  UNION ALL
  SELECT 'gained'::text, y.* FROM (SELECT * FROM b EXCEPT SELECT * FROM a) y;
DO $cmp$
DECLARE diffs text[]; n int; missing text[]; partial text[]; never text[]; thin text[]; dead text[]; total int; cells int;
BEGIN
  -- An empty "from" pass would make every comparison below vacuously equal: refuse it whatever the options.
  SELECT count(*) INTO total FROM public.arm_matrix WHERE pass = ${F};
  IF total = 0 THEN RAISE EXCEPTION 'differential: % pass captured zero allowed cells (the capture or the fixture is broken)', ${F}; END IF;

  SELECT array_agg(format('%s %s %s %s row %s', k, tbl, cmd, ident, arm_row) ORDER BY tbl, cmd, ident, arm_row, k), count(*)
    INTO diffs, n
    FROM arm_d d WHERE NOT EXISTS (SELECT 1 FROM public.arm_deltas x WHERE (x.k, x.ident, x.tbl, x.cmd) = (d.k, d.ident, d.tbl, d.cmd));
  IF n > 0 THEN RAISE EXCEPTION 'differential: % unexpected cell(s): %', n, array_to_string(diffs[1:20], '; '); END IF;

  SELECT array_agg(format('%s %s %s %s', x.k, x.ident, x.tbl, x.cmd) ORDER BY x.tbl, x.cmd, x.ident) INTO missing
    FROM public.arm_deltas x WHERE NOT EXISTS (SELECT 1 FROM arm_d d WHERE (d.k, d.ident, d.tbl, d.cmd) = (x.k, x.ident, x.tbl, x.cmd));
  IF missing IS NOT NULL THEN RAISE EXCEPTION 'differential: declared delta did not happen: %', array_to_string(missing, ', '); END IF;

  SELECT array_agg(format('%s %s %s', x.ident, x.tbl, x.cmd) ORDER BY x.tbl, x.cmd, x.ident) INTO partial
    FROM public.arm_deltas x
   WHERE x.k = 'lost' AND EXISTS (SELECT 1 FROM public.arm_matrix m WHERE m.pass = ${T} AND (m.ident, m.tbl, m.cmd) = (x.ident, x.tbl, x.cmd));
  IF partial IS NOT NULL THEN RAISE EXCEPTION 'differential: declared loss incomplete (rows still allowed): %', array_to_string(partial, ', '); END IF;
${coverage ? `
  SELECT array_agg(format('%s %s %s', w.ident, w.tbl, w.cmd) ORDER BY w.tbl, w.cmd, w.ident) INTO never
    FROM public.arm_must_allow w
   WHERE NOT EXISTS (SELECT 1 FROM public.arm_matrix m WHERE m.pass = ${F} AND (m.ident, m.tbl, m.cmd) = (w.ident, w.tbl, w.cmd));
  IF never IS NOT NULL THEN RAISE EXCEPTION 'differential: ownership branch never exercised: %', array_to_string(never, ', '); END IF;

  -- Identity liveness: a broken JWT claim makes an identity read as anon and silently allow nothing.
  SELECT array_agg(i ORDER BY i) INTO dead FROM unnest(ARRAY['admin', 'super_only', 'dm_only', 'super_admin']) i
   WHERE NOT EXISTS (SELECT 1 FROM public.arm_matrix m WHERE m.pass = ${F} AND m.ident = i);
  IF dead IS NOT NULL THEN RAISE EXCEPTION 'differential: identity liveness: % allowed nothing in % (a broken claim reads as anon)', array_to_string(dead, ', '), ${F}; END IF;

  IF total < ${floor} THEN RAISE EXCEPTION 'differential: coverage floor: % allowed cells in %, expected at least ${floor}', total, ${F}; END IF;
  SELECT array_agg(c.tbl || ' ' || c.cmd ORDER BY c.tbl, c.cmd) INTO thin
    FROM (SELECT DISTINCT pc.tbl, pc.cmd, t.nrows FROM public.arm_policy_cmds pc JOIN public.arm_tables t ON t.tbl = pc.tbl) c
   WHERE (SELECT count(*) FROM public.arm_matrix m WHERE m.pass = ${F} AND m.tbl = c.tbl AND m.cmd = c.cmd)
         -- anon is a structural no-op by design (no table grant, matching prod's anon-zero ratchet): it can never be
         -- allowed, so "everybody" means every authenticated identity.
         IN (0, ${IDENTITIES.length} * c.nrows);
  IF thin IS NOT NULL THEN RAISE EXCEPTION 'differential: coverage: allowed for nobody (or everybody) on %', array_to_string(thin, ', '); END IF;` : ''}
${tierFlip ? `
  SELECT count(*) INTO cells FROM (SELECT tbl, cmd, arm_row FROM public.arm_matrix WHERE pass = ${T} AND ident IN ('super_only', 'dm_only')
                                   EXCEPT SELECT tbl, cmd, arm_row FROM public.arm_matrix WHERE pass = 'before' AND ident IN ('super_only', 'dm_only')) z;
  IF cells = 0 THEN RAISE EXCEPTION 'differential: tier-only identities never gained access (the oracle is vacuous)'; END IF;` : ''}
END $cmp$;`
}
