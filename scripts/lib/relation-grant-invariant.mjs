// The catalog-state invariant behind the anon/authenticated grant sweeps.
//
// WHY THIS EXISTS. `npm run lint:definer-grants` polices EXECUTE on functions
// and `npm run lint:table-grants` polices a CREATE TABLE that forgets its
// GRANTs. Neither has any arm over the RELATION grants themselves, and that gap
// is why eight objects survived two sweeps (20260908040000, then
// 20260909000000): both hunts derived their candidates from REPO INTENT — "a
// pair the repo REVOKEs and never re-grants" — which can only ever find objects
// the repo already has an opinion about. The residue class is the objects no
// migration mentions at all, where the pre-2026-09-07 default ACL did the
// granting. A text scan of migrations is structurally blind to it.
//
// So this guard asks the CATALOG, not the repo:
//
//     A relation whose RLS admits no session-role rows, or a sequence (RLS
//     cannot gate one at all), must not carry an anon/authenticated grant.
//
// 🔑 GENERALISED OVER POLICY **ROLES**, NOT POLICY **COUNT**. "has at least one
// policy" is the tempting cheap version and it is wrong in both directions: a
// table whose only policy names `anon` still admits nothing to `authenticated`,
// and a table whose only policy is RESTRICTIVE admits nothing to anybody
// (restrictive policies only ever subtract from a permissive grant; with no
// permissive policy the default deny stands). Both shapes are positive-
// controlled in the self-test — see SELF_TEST_CASES `policy-for-anon-only` and
// `restrictive-policy-only`, either of which a count-based reading passes.
//
// WHERE IT RUNS. It needs a live catalog, so it is NOT a static guard: it runs
// as a step of `.github/workflows/migration-replay.yml`, AFTER `supabase db
// reset` has replayed the whole migration history from zero. That placement is
// the point — a DO block inside a migration can only assert the state at ITS
// OWN position in the history, so migration N+1 can re-open what migration N
// asserted shut. This runs last, over the composed result, so a new table lands
// covered on the day it lands. `--print-sql` emits the same query self-contained
// for pasting at production.
//
// 🔒 THE ANON ZERO RATCHET (added 2026-09-11). The invariant above is a
// CONDITIONAL one — it asks whether a policy admits the role — and that
// conditional is exactly what eight tables hid behind. Each carried a PERMISSIVE
// policy written with no `TO` clause, i.e. TO PUBLIC, so `anon` IS named by a
// policy and the arm was **satisfied by construction and could never report
// them** (20260910200000's header, and the `anon-granted-despite-public-policy`
// self-test case, are the same fact from two directions).
//
// The tempting fix is to teach the query to READ the predicate — "does this
// policy actually admit an anon request". 🚨 That was considered and REJECTED in
// PR #1100, because it is a false-red generator in both directions: `USING
// (is_published)` admits anon while naming no auth function at all, and a
// legitimately public table is flagged for precisely the reason it is correct.
// The heuristic is defensible over eight hand-read tables and nowhere else.
//
// So it is strengthened by ARITHMETIC instead. After 20260910100000 and
// 20260910200000, production and a from-zero replay BOTH measure `anon` holding
// **zero privileges on zero relations in `public`** — every relkind, table ACL
// and column ACL and grants-to-PUBLIC alike. A number that is zero is a number
// you can ratchet, so the second invariant is simply:
//
//     `anon` must hold NOTHING on ANY relation in schema `public`.
//
// It needs no policy reasoning, no predicate analysis and nothing to keep in
// step, and it subsumes the conditional arm for anon rather than replacing it —
// both fire, deliberately, so a relkind filter or policy join that drifts in one
// cannot silence the class in the other.
//
// 🚨 IT IS ANON-ONLY, AND THAT ASYMMETRY IS THE WHOLE REASON IT WORKS.
// `authenticated` legitimately holds grants on ~221 relations (that is the
// signed-in app), so its correct answer is not zero and no ratchet exists for
// it — which is why it keeps the conditional arm plus the VIEW and TABLE VERB
// arms below, both of which judge the verb and never the count. Do not "generalise" the ZERO ratchet to SESSION_ROLES: it would
// red the entire repo.
//
// 🔒 THE VIEW READ-ONLY RATCHET (added 2026-09-22). The two arms above leave one
// shape unjudged, and it is the shape this guard was built because of. The
// conditional arms filter `relkind in ('r','p','S')`, so they never look at a
// view; the zero ratchet looks at every relkind but only for `anon`. An
// `authenticated` WRITE grant on a view therefore falls between them and is
// invisible — which is exactly how `v_overdue_movements` and
// `v_employee_effective_status` carried authenticated INSERT/UPDATE/DELETE/
// TRUNCATE from May to September (#1176), and why, on the morning the live-prod
// arm was finally switched on (#1185), it read production and reported ZERO
// FINDINGS over 27 more views in the same state.
//
// The correct privilege set for a session role on a view is SELECT — a view is
// the app's read surface, and every write in this codebase goes to a base table
// or an RPC. So the arm is an ALLOWLIST OF ONE: anything other than SELECT held
// on a relkind 'v'/'m' in `public` is a finding, whatever the verb.
//
// 🔑 WHY THIS ONE IS SAFE TO STATE FLATLY, where the zero ratchet was not.
// The objection to widening the zero ratchet is that `authenticated`'s correct
// answer is ~221, not 0 — a number that must be kept in step, i.e. a baseline.
// This arm does not touch that number: it judges only the VERB, and leaves
// SELECT alone on every relation. So it needs nothing kept in step, exactly like
// the zero ratchet, and it cannot red the legitimate signed-in surface — the 5
// views that already hold SELECT alone stay silent. It also needs no policy
// reasoning, and for the soundest possible reason: a view has no RLS to reason
// about. That absence is precisely why the conditional arms skipped views, and
// precisely why a flat rule is correct for them rather than a heuristic.
//
// UPDATABILITY IS REPORTED, NOT FILTERED ON. Of the 27 holders measured on prod
// 2026-09-22, exactly ONE (`detachment_areas`) is auto-updatable, so on the
// other 26 the grant can never do anything today. Filtering to the updatable set
// was considered and REJECTED: `pg_relation_is_updatable` is a function of the
// view's shape and its INSTEAD OF triggers, so a residue grant that is inert
// today goes live the day someone adds a trigger or simplifies the view, with no
// ACL change to notice. A relkind/updatability filter is the thing that drifts
// (the SCOPE note below makes the same argument). The detail column carries the
// distinction so a reader can triage; the ARM does not.
//
// 🔒 THE TABLE VERB RATCHET (added 2026-09-23). The view arm's argument, applied
// to the tables. On a table (r, p) or foreign table (f) a session role may hold
// SELECT / INSERT / UPDATE / DELETE — the four verbs PostgREST can issue and RLS
// can gate — and NOTHING ELSE. Measured on prod that day: 189 tables carried
// `authenticated` TRUNCATE + REFERENCES + TRIGGER + MAINTAIN, every one of them
// pre-2026-09-07 default-ACL residue (tables created after that date hold the
// four verbs exactly). No arm judged it — the conditional arms ask WHETHER a
// policy admits the role, never WHICH verbs it holds, and a permissive policy
// admitting authenticated is the normal, correct shape of ~190 tables — so the
// residue sat behind every one of them in plain sight. What each verb is:
//   TRUNCATE   the one table verb RLS does not gate — it empties the table
//              whatever the policies say.
//   TRIGGER    lets the holder attach a trigger to the table.
//   REFERENCES lets the holder point a foreign key at it, which can then block
//              the owner's deletes.
//   MAINTAIN   (PG17) VACUUM / ANALYZE / CLUSTER / REINDEX / LOCK TABLE.
// None is reachable through the Data API today (PostgREST issues none of them,
// and the only REFRESH / LOCK / TRUNCATE in any function body is the DEFINER-run
// refresh_consecutive_streaks). The point is that the day an invoker function or
// a new API surface can, nothing would notice — and a signed-in session holding a
// verb that ignores RLS is exactly the unintended-surface class #1176 was.
//
// 🔑 Same shape as the view arm, for the same reasons: it judges the VERB and
// never the COUNT, so the ~190 legitimate DML grants of the signed-in app cannot
// red and nothing has to be kept in step (a saved per-relation snapshot of
// authenticated's grants was the alternative, and it would have enshrined all 189
// residue sets as "expected"). It is an ALLOWLIST (`TABLE_ALLOWED_PRIVILEGES`),
// not the four residue verbs, for the reason the view note gives: MAINTAIN is
// younger than this app's first migration. Sequences are NOT in it — the sequence
// arm already reports ANY session-role grant on one, and the one legitimate
// holder is declared, verb for verb, in EXCEPTIONS. Views are not in it either —
// their allowlist is stricter (SELECT alone) and belongs to the arm above.
//
// SCOPE. The conditional arms judge tables (r, p) and sequences (S) in schema
// `public`; views and matviews are out of THOSE, because they have no RLS, so the
// RLS-shaped question does not apply to them and `security_invoker` — the one
// that does — is owned by `npm run lint:invoker`. What that left unowned was the
// ACL itself on a view, which is what the view read-only ratchet above now takes:
// lint:invoker asks whose rights a view runs with, this asks who may write
// through it, and #1176 was the second question, not the first.
// The anon ratchet judges **every relkind** with no filter at all —
// a view, a matview, a foreign table, a sequence a `serial` column drags in. That
// is deliberate: a relkind list is the thing that drifts (narrowing `relkind` to
// tables is one of the four sabotages this guard was driven through), and an
// index or TOAST relation can never carry an ACL, so scanning them costs nothing
// and forecloses the drift. Schemas `realtime` / `storage` carry
// anon/authenticated grants that are Supabase's, not ours. Function EXECUTE is
// judged here too since 20260923140000, but only as a CATALOG fact — no routine
// in public may grant PUBLIC or anon, and the born-closed event trigger must be
// live (the `function-*` / `born-closed-*` arms). It shares this query rather
// than getting its own script so it inherits the one self-test harness, the
// census floor and the weekly prod job. Whether a MIGRATION locks what it
// creates is still `npm run lint:definer-grants`. Schema and type ACLs are
// neither guard's, and `pg_default_acl` is out because 20260907140000 owns the
// default-privilege half.

/** Session roles the Data API hands out. Both reach Postgres from a browser. */
export const SESSION_ROLES = ['anon', 'authenticated']

/**
 * Roles whose correct privilege count in `public` is ZERO, on every relation of
 * every relkind. See the ratchet note above: this is `anon` and, by argument
 * rather than by oversight, only `anon`.
 *
 * Must be a subset of the roles being judged — `buildInvariantSql` throws
 * otherwise, because a name here that is not in `roles` resolves to nothing and
 * silently disables the ratchet, which is this repo's signature failure mode.
 */
export const ZERO_GRANT_ROLES = ['anon']

/**
 * The ONLY privilege a session role may hold on a view or matview in `public`.
 * See the view read-only ratchet note above: a view is a read surface, and every
 * write in this codebase goes to a base table or an RPC.
 *
 * This is an allowlist, not a denylist, and that direction is deliberate. A list
 * of forbidden verbs (INSERT/UPDATE/DELETE/TRUNCATE) would have to be kept in
 * step with Postgres — MAINTAIN did not exist before 17, and the 27 relations
 * this arm was written against hold it. A list of PERMITTED verbs cannot rot
 * that way: a verb invented in Postgres 19 is a finding on the day it is
 * granted, with no edit here.
 */
export const VIEW_ALLOWED_PRIVILEGES = ['SELECT']

/**
 * The ONLY privileges a session role may hold on a table, partitioned table or
 * foreign table in `public`: the four verbs PostgREST can issue and RLS can
 * gate. See the table verb ratchet note above. An allowlist, like
 * VIEW_ALLOWED_PRIVILEGES and for the same reason — a verb Postgres invents
 * later is a finding the day it is granted, with no edit here.
 */
export const TABLE_ALLOWED_PRIVILEGES = ['DELETE', 'INSERT', 'SELECT', 'UPDATE']

/**
 * The event trigger that makes new routines born closed (20260923140000), as
 * the invariant expects to find it. The migration spells the tag list twice
 * (WHEN TAG and its postcondition); relation-grant-invariant.test.ts pins both
 * against this. A trigger that exists and is enabled but has lost a tag is
 * reported as `born-closed-trigger-misconfigured`, not as healthy.
 */
export const BORN_CLOSED_TRIGGER = Object.freeze({
  name: 'functions_born_closed',
  fn: 'public.functions_born_closed()',
  tags: Object.freeze([
    'CREATE FUNCTION', 'CREATE PROCEDURE', 'CREATE AGGREGATE',
    'ALTER FUNCTION', 'ALTER PROCEDURE', 'ALTER ROUTINE', 'ALTER AGGREGATE',
  ]),
})

/**
 * DELIBERATE EXCEPTIONS — an allowlist that ASSERTS rather than skips.
 *
 * 🚨 Every entry is checked in BOTH directions: the listed privileges must
 * still be held (losing one is a shipping outage, reported as
 * `exception-privilege-lost`) and nothing beyond them may be held (reported as
 * `exception-privilege-extra`). An entry naming an object that no longer exists
 * is itself a finding (`exception-object-missing`), so the list cannot rot into
 * a silent suppression the way a bare skip-list does.
 *
 * An entry is keyed on (object, role), so it excuses ONLY that pairing —
 * `anon` on the same object still trips the invariant.
 */
export const EXCEPTIONS = [
  {
    object: 'biometric_scans_id_seq',
    role: 'authenticated',
    // USAGE is nextval. SELECT is currval. UPDATE (setval) is deliberately NOT
    // here — 20260909000000 dropped it on the way through, and re-acquiring it
    // must be a finding.
    privileges: ['SELECT', 'USAGE'],
    reason:
      'app/dashboard/admin/manhour/biometrics/upload/actions.ts inserts CrossChex scan rows through the caller OWN session (createClient(), i.e. authenticated) and biometric_scans.id is `serial`, which Postgres permission-checks. Revoking this breaks the import with 42501. Granted explicitly by 20260909000000 rather than inherited from a default ACL. Remove this entry only together with moving that insert to createAdminClient().',
  },
]

const IDENT = /^[a-z_][a-z0-9_]*$/
const PRIV = /^[A-Z]+$/

function sqlIdentLiteral(name, what) {
  if (typeof name !== 'string' || !IDENT.test(name)) {
    throw new Error(`relation-grant-invariant: unsafe ${what} name ${JSON.stringify(name)} — expected /^[a-z_][a-z0-9_]*$/`)
  }
  return `'${name}'`
}

function sqlPrivArray(privileges, object) {
  if (!Array.isArray(privileges) || privileges.length === 0) {
    throw new Error(`relation-grant-invariant: exception ${object} lists no privileges — an empty list means "revoke everything", which is not an exception`)
  }
  for (const p of privileges) {
    if (typeof p !== 'string' || !PRIV.test(p)) {
      throw new Error(`relation-grant-invariant: unsafe privilege ${JSON.stringify(p)} on ${object} — expected an upper-case ACL verb`)
    }
  }
  // Sorted so the "extra"/"lost" diffs read stably.
  return `array[${[...privileges].sort().map((p) => `'${p}'`).join(',')}]::text[]`
}

/**
 * Build the invariant as ONE self-contained query returning
 * (kind, object, role, detail).
 *
 * Zero rows of kind <> 'census' == the invariant holds. Exactly one 'census'
 * row is always returned: a query that has gone blind and scans nothing reports
 * a clean run, so the populations it measured are part of its output rather
 * than something the reader has to take on trust.
 *
 * @param {object} [opts]
 * @param {string[]} [opts.roles]           session roles to judge (self-test override)
 * @param {object[]} [opts.exceptions]      deliberate exceptions (self-test override)
 * @param {string[]} [opts.zeroGrantRoles]  roles held to zero privileges everywhere
 *   in `public` (self-test override). Must be a subset of `roles`. `[]` disables
 *   the ratchet arm and exists for exactly one caller: the `missing-session-role`
 *   self-test case, which judges a role set that does not contain `anon` at all.
 * @param {string[]} [opts.viewAllowedPrivileges]  the privileges a session role
 *   may hold on a view/matview (self-test override). Unlike `zeroGrantRoles`,
 *   `[]` is REFUSED rather than treated as "disable the arm": an empty allowlist
 *   asserts a view may hold NOTHING, which is the anon zero ratchet applied to
 *   every session role — a different (and stricter) invariant, not a disabled one.
 * @param {string[]} [opts.tableAllowedPrivileges]  the privileges a session role
 *   may hold on a table / foreign table (self-test override). `[]` is refused for
 *   the same reason as the view list: it would assert that no signed-in user may
 *   touch any table, which reds the whole app rather than disabling the arm.
 */
export function buildInvariantSql({
  roles = SESSION_ROLES,
  exceptions = EXCEPTIONS,
  zeroGrantRoles = ZERO_GRANT_ROLES,
  viewAllowedPrivileges = VIEW_ALLOWED_PRIVILEGES,
  tableAllowedPrivileges = TABLE_ALLOWED_PRIVILEGES,
} = {}) {
  if (!roles.length) throw new Error('relation-grant-invariant: no session roles to check')
  // 🚨 An empty allowlist would mean "every view grant is a finding" — a
  // DIFFERENT invariant, not a disabled one, and one that reds the 5 views
  // legitimately holding SELECT. Refuse it rather than let a caller stumble in.
  if (!Array.isArray(viewAllowedPrivileges) || viewAllowedPrivileges.length === 0) {
    throw new Error(
      'relation-grant-invariant: viewAllowedPrivileges is empty — that asserts a view may hold NOTHING, which is the anon zero ratchet, not the view read-only ratchet. Pass the verbs a session role may hold.',
    )
  }
  // 🚨 Same refusal for the tables: `[]` asserts no signed-in user may hold ANY
  // verb on ANY table — ~190 findings, not an arm switched off.
  if (!Array.isArray(tableAllowedPrivileges) || tableAllowedPrivileges.length === 0) {
    throw new Error(
      'relation-grant-invariant: tableAllowedPrivileges is empty — that asserts no session role may hold anything on any table, which reds the whole signed-in app rather than disabling the table verb ratchet. Pass the verbs a session role may hold.',
    )
  }
  // Identifier safety first, so a garbage role name is reported as what it is
  // rather than as a knock-on subset failure below.
  const wantRows = roles.map((r) => `(${sqlIdentLiteral(r, 'role')})`).join(', ')
  const zeroRoleList = zeroGrantRoles.map((r) => sqlIdentLiteral(r, 'zero-grant role')).join(', ')
  // 🚨 A zero-grant role that is not being judged resolves to no role_oid, so the
  // ratchet arm measures an empty population and reports a clean run — a typo
  // ('annon') would disable it in total silence. Refuse instead.
  for (const r of zeroGrantRoles) {
    if (!roles.includes(r)) {
      throw new Error(
        `relation-grant-invariant: zero-grant role ${JSON.stringify(r)} is not among the roles being judged (${roles.join(', ')}) — it would resolve to nothing and the anon zero ratchet would silently measure an empty population`,
      )
    }
  }
  const viewAllowList = sqlPrivArray(viewAllowedPrivileges, 'view allowlist')
  const tableAllowList = sqlPrivArray(tableAllowedPrivileges, 'table allowlist')
  const excRows = exceptions.length
    ? exceptions
        .map(
          (e) =>
            `(${sqlIdentLiteral(e.object, 'exception object')}::text, ${sqlIdentLiteral(e.role, 'exception role')}::text, ${sqlPrivArray(e.privileges, e.object)})`,
        )
        .join(', ')
    : `(null::text, null::text, null::text[])`
  const excWhere = exceptions.length ? '' : ' where false'
  const bc = BORN_CLOSED_TRIGGER
  if (!IDENT.test(bc.name)) throw new Error(`relation-grant-invariant: bad trigger name ${JSON.stringify(bc.name)}`)
  if (!/^public\.[a-z_][a-z0-9_]*\(\)$/.test(bc.fn)) throw new Error(`relation-grant-invariant: bad trigger function ${JSON.stringify(bc.fn)}`)
  for (const t of bc.tags) {
    if (!/^(CREATE|ALTER) [A-Z]+$/.test(t)) throw new Error(`relation-grant-invariant: bad command tag ${JSON.stringify(t)}`)
  }
  const bcTags = `array[${bc.tags.map((t) => `'${t}'`).join(', ')}]::text[]`

  return `with want(role_name) as (
  values ${wantRows}
),
roles as (
  select w.role_name, r.oid as role_oid
  from want w
  left join pg_roles r on r.rolname = w.role_name
),
exceptions(object_name, role_name, expected) as (
  select * from (values ${excRows}) v(object_name, role_name, expected)${excWhere}
),
-- 🚨 NO relkind FILTER, deliberately. Until the anon zero ratchet landed this
-- read 'relkind in ('r','p','S')' and the arms below inherited the narrowing for
-- free; now each arm states its own relkind, and the SCAN SET is everything in
-- 'public' so the ratchet cannot be defeated by a relation type nobody thought
-- of (a view, a matview, a foreign table). Indexes and TOAST relations can never
-- carry an ACL, so including them adds rows to the census and can never add a
-- finding. The three conditional arms filter relkind themselves and are
-- byte-for-byte unchanged in behaviour — the census keeps reporting
-- 'session-granted-pairs' over ('r','p','S') alone for exactly that reason.
rel as (
  select c.oid, c.relname, c.relkind, c.relrowsecurity
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
),
-- Every privilege a session role holds on a public RELATION of any kind, whether
-- granted to the role by name, to PUBLIC (which reaches both roles), or on a
-- single COLUMN. A table-level-only test would miss the employees-style column
-- grants entirely; a SELECT-only test would pass a table on which anon still
-- holds TRUNCATE, which is the one verb RLS does not gate.
-- 🔑 ONE lateral, not one per arm. The anon ratchet needs every relkind and the
-- conditional arms need three of them; duplicating this 20-line read so the two
-- could differ is how they come to differ. It also means 'exc_actual' below reads
-- a grant on a VIEW — without that, an EXCEPTIONS entry naming a non-table would
-- measure 'actual = {}' and report a permanent, bogus 'exception-privilege-lost'
-- (case 'anon-exception-privilege-extra-on-view' is what pins it).
grants as (
  select r.oid, r.relname, r.relkind, r.relrowsecurity, ro.role_name,
         array_agg(distinct g.priv order by g.priv) as privs
  from rel r
  cross join roles ro
  cross join lateral (
    select a.privilege_type as priv
    from pg_class c2, aclexplode(c2.relacl) a
    where c2.oid = r.oid
      and ro.role_oid is not null
      and (a.grantee = 0 or a.grantee = ro.role_oid)
    union all
    select a.privilege_type
    from pg_attribute att, aclexplode(att.attacl) a
    where att.attrelid = r.oid
      and att.attnum > 0
      and not att.attisdropped
      and ro.role_oid is not null
      and (a.grantee = 0 or a.grantee = ro.role_oid)
  ) g
  group by 1, 2, 3, 4, 5
),
-- The ROLES half of the invariant. Only PERMISSIVE policies can admit a row;
-- a RESTRICTIVE-only table admits nothing. Membership is resolved with
-- pg_has_role so a policy naming a group role still counts, and oid 0 (PUBLIC)
-- is branched around rather than passed to pg_has_role, which would error.
policy_roles as (
  select distinct p.polrelid, ro.role_name
  from pg_policy p
  cross join roles ro
  where p.polpermissive
    and ro.role_oid is not null
    and exists (
      select 1 from unnest(p.polroles) pr
      where case when pr = 0 then true else pg_has_role(ro.role_oid, pr, 'USAGE') end
    )
),
-- The ratchet's own role set, narrowed out of 'roles' so it inherits the
-- pg_roles resolution (and the 'missing-session-role' arm) rather than repeating
-- it. 'where false' when the caller passed an empty list.
zero_roles as (
  select ro.role_name from roles ro${zeroGrantRoles.length ? `\n  where ro.role_name in (${zeroRoleList})` : '\n  where false'}
),
exc_actual as (
  select e.object_name, e.role_name, e.expected,
         to_regclass('public.' || quote_ident(e.object_name)) as rel_oid,
         coalesce(
           (select g.privs from grants g
             where g.oid = to_regclass('public.' || quote_ident(e.object_name))
               and g.role_name = e.role_name),
           '{}'::text[]
         ) as actual
  from exceptions e
),
-- ROUTINES — the born-closed arms' population. Every routine in 'public'
-- (function, procedure, aggregate), with its EFFECTIVE ACL: a NULL proacl means
-- acldefault(), i.e. {owner=X, =X}, the most open state a function can be in.
-- Extension members (pg_trgm, unaccent: supabase_admin-owned, PUBLIC by their
-- own install script) are flagged, not dropped, so the census can count them.
routines as (
  select p.oid,
         p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig,
         coalesce(p.proacl, acldefault('f', p.proowner)) as acl,
         exists (
           select 1 from pg_depend d
           where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
         ) as is_extension_member
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
),
born_closed as (
  select e.evtname, e.evtevent, e.evtenabled, e.evttags, e.evtfoid
  from pg_event_trigger e
  where e.evtname = '${bc.name}'
),
findings as (
  -- The guard cannot measure a role that is not there; say so instead of
  -- reporting a clean run over a population of zero.
  select 'missing-session-role' as kind, ro.role_name as object, ro.role_name as role,
         'no such role in pg_roles — every arm below silently measured nothing for it' as detail
  from roles ro
  where ro.role_oid is null

  union all
  -- THE INVARIANT, table half.
  select 'deny-all-table-granted', g.relname, g.role_name, array_to_string(g.privs, ', ')
  from grants g
  where g.relkind in ('r', 'p')
    and g.relrowsecurity
    and not exists (
      select 1 from policy_roles pr where pr.polrelid = g.oid and pr.role_name = g.role_name
    )
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  -- Neighbouring shape, strictly worse: granted with RLS switched off there is
  -- no compensating control at all, so every row is readable.
  select 'rls-off-table-granted', g.relname, g.role_name, array_to_string(g.privs, ', ')
  from grants g
  where g.relkind in ('r', 'p')
    and not g.relrowsecurity
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  -- THE INVARIANT, sequence half. RLS cannot gate a sequence, so a grant here
  -- has nothing behind it; UPDATE on a sequence is setval.
  select 'sequence-granted', g.relname, g.role_name, array_to_string(g.privs, ', ')
  from grants g
  where g.relkind = 'S'
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  -- 🔒 THE ANON ZERO RATCHET. Unconditional: no policy reasoning, no relkind
  -- filter, no predicate analysis. 'anon' holding ANY privilege on ANY relation
  -- in 'public' is a finding, because production and a from-zero replay both
  -- measure zero and a number that is zero is a number you can ratchet.
  --
  -- 🔑 It deliberately OVERLAPS the three arms above rather than deducting them.
  -- An anon grant on an RLS-off table is reported twice, by two independent
  -- readings, which is the point: this guard's failure mode is an arm going blind,
  -- and the whole class stays covered if either one does. What it adds beyond them
  -- is the shape they cannot see — an anon grant on a table whose PERMISSIVE
  -- policy names anon or PUBLIC (the eight tables of 20260910200000), and an anon
  -- grant on any relkind the conditional arms never look at.
  --
  -- EXCEPTIONS is the escape hatch, keyed on (object, role) and asserted in both
  -- directions like every other entry, so an anon grant that turns out to be
  -- load-bearing is declared and measured rather than quietly tolerated. There is
  -- no anon entry today and the correct number of them is zero.
  select 'anon-granted-relation', g.relname, g.role_name,
         array_to_string(g.privs, ', ') || ' on ' || case g.relkind
           when 'r' then 'table' when 'p' then 'partitioned table'
           when 'v' then 'view' when 'm' then 'materialized view'
           when 'S' then 'sequence' when 'f' then 'foreign table'
           else 'relkind ' || g.relkind::text end
  from grants g
  where exists (select 1 from zero_roles z where z.role_name = g.role_name)
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  -- 🔒 THE VIEW READ-ONLY RATCHET. An ALLOWLIST of verbs, not a denylist, so a
  -- privilege Postgres invents later is a finding on the day it is granted
  -- rather than the day someone remembers to extend a list here.
  --
  -- 🔑 It judges the VERB and never the COUNT, which is what makes it safe to
  -- state flatly for authenticated when the zero ratchet is not: SELECT is
  -- untouched on every relation, so the ~221 legitimate grants of the signed-in
  -- app cannot red, and nothing has to be kept in step. Views have no RLS, so
  -- unlike the table arms there is no policy to consult and no predicate to
  -- guess at — the absence that pushed views out of those arms is the same
  -- absence that makes a flat rule right here.
  --
  -- Updatability is REPORTED, not filtered on: a grant that is inert today goes
  -- live the day the view gains an INSTEAD OF trigger, with no ACL change to
  -- notice. 26 of the 27 holders on prod 2026-09-22 were inert in exactly that
  -- way, and they are findings anyway.
  select 'view-nonselect-granted', g.relname, g.role_name,
         array_to_string(w.extra, ', ') || ' on ' ||
           case g.relkind when 'v' then 'view' else 'materialized view' end ||
           case when pg_relation_is_updatable(g.oid, true) <> 0
                then ' (AUTO-UPDATABLE — the write reaches the base table)'
                else ' (inert today — not updatable, one INSTEAD OF trigger from live)' end
  from grants g
  cross join lateral (
    select array_agg(p order by p) as extra
    from unnest(g.privs) p
    where not (p = any (${viewAllowList}))
  ) w
  where g.relkind in ('v', 'm')
    and w.extra is not null
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  -- 🔒 THE TABLE VERB RATCHET. The view arm's allowlist, widened to the four
  -- verbs RLS can gate and applied to tables and foreign tables. It does NOT
  -- consult policies: a permissive policy admitting authenticated is the normal
  -- shape of ~190 tables and says nothing about TRUNCATE, which no policy gates.
  -- It deliberately OVERLAPS the conditional arms (a TRUNCATE on a deny-all table
  -- is reported by both), for the reason the anon ratchet gives: either arm can
  -- go blind and the class stays covered.
  select 'table-verb-not-allowed', g.relname, g.role_name,
         array_to_string(t.extra, ', ') || ' on ' || case g.relkind
           when 'r' then 'table' when 'p' then 'partitioned table'
           else 'foreign table' end
  from grants g
  cross join lateral (
    select array_agg(p order by p) as extra
    from unnest(g.privs) p
    where not (p = any (${tableAllowList}))
  ) t
  where g.relkind in ('r', 'p', 'f')
    and t.extra is not null
    and not exists (
      select 1 from exceptions e where e.object_name = g.relname and e.role_name = g.role_name
    )

  union all
  select 'exception-object-missing', e.object_name, e.role_name,
         'the deliberate exception names an object that is not in public — the allowlist has rotted'
  from exc_actual e
  where e.rel_oid is null

  union all
  -- 🚨 ASSERTED IN THE POSITIVE DIRECTION. This is the grant a future
  -- "revoke everything" sweep would take, and losing it breaks a live import
  -- with 42501 rather than failing any test.
  select 'exception-privilege-lost', e.object_name, e.role_name, 'missing: ' || p
  from exc_actual e, unnest(e.expected) p
  where e.rel_oid is not null and not (p = any (e.actual))

  union all
  -- ...and it must stay NARROW: an exception that quietly widens is an exception
  -- nobody reviewed.
  select 'exception-privilege-extra', e.object_name, e.role_name, 'unexpected: ' || p
  from exc_actual e, unnest(e.actual) p
  where e.rel_oid is not null and not (p = any (e.expected))

  union all
  -- 🔒 ROUTINES, PUBLIC. The trigger strips PUBLIC at birth; this is what
  -- catches a PUBLIC grant added by hand afterwards, a routine created while the
  -- trigger was off, and a from-zero replay that diverges from prod.
  select 'function-public-execute', r.sig, 'PUBLIC',
         'EXECUTE granted to PUBLIC — reaches anon and every signed-in account'
  from routines r
  where not r.is_extension_member
    and exists (select 1 from aclexplode(r.acl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE')

  union all
  -- 🔒 ROUTINES, the anon zero ratchet extended from relations to routines.
  select 'function-anon-execute', r.sig, ro.role_name, 'EXECUTE granted by name'
  from routines r
  join roles ro on ro.role_oid is not null
  join zero_roles z on z.role_name = ro.role_name
  where not r.is_extension_member
    and exists (select 1 from aclexplode(r.acl) a where a.grantee = ro.role_oid and a.privilege_type = 'EXECUTE')

  union all
  select 'born-closed-trigger-missing', '${bc.name}', '-',
         'no such event trigger — new routines in public are born with EXECUTE for PUBLIC again'
  where not exists (select 1 from born_closed)

  union all
  select 'born-closed-trigger-misconfigured', b.evtname, '-',
         format('enabled=%s event=%s function=%s body-revokes-public=%s tags=%s',
                b.evtenabled, b.evtevent, b.evtfoid::regprocedure,
                coalesce((select position('revoke execute on routine %s from public' in fp.prosrc) > 0
                          from pg_proc fp where fp.oid = b.evtfoid), false),
                coalesce(array_to_string(b.evttags, ', '), '<every command>'))
  from born_closed b
  where not (b.evtenabled in ('O', 'A')
             and b.evtevent = 'ddl_command_end'
             and b.evtfoid = to_regprocedure('${bc.fn}')
             -- A hollowed-out body keeps the trigger present, enabled and on every
             -- tag while it closes nothing; the self-test would catch it on replay,
             -- but the weekly PROD arm runs without DDL, so it reads the source.
             -- position(), not LIKE: the %s in the text is itself a LIKE wildcard.
             and exists (select 1 from pg_proc fp
                         where fp.oid = b.evtfoid
                           and position('revoke execute on routine %s from public' in fp.prosrc) > 0)
             and (b.evttags is null or b.evttags @> ${bcTags}))
)
select kind, object, role, detail from (
  -- 🚨 THE POPULATIONS ARE PART OF THE OUTPUT, not something the reader takes on
  -- trust. 'views' and 'all-granted-pairs' were added with the anon zero ratchet:
  -- they are the only numbers that move if the widened scan set silently narrows
  -- again, and 'session-granted-pairs' stays pinned to ('r','p','S') so it remains
  -- comparable with the 190 recorded when 20260910200000 was applied. The runner
  -- reds on any of them being 0, and on all-granted-pairs < session-granted-pairs.
  select 'census' as kind, 'public' as object, '-' as role,
       format('tables=%s sequences=%s views=%s policies=%s session-granted-pairs=%s view-granted-pairs=%s table-granted-pairs=%s all-granted-pairs=%s exceptions=%s routines=%s extension-routines=%s',
              (select count(*) from rel where relkind in ('r','p')),
              (select count(*) from rel where relkind = 'S'),
              (select count(*) from rel where relkind in ('v','m')),
              (select count(*) from pg_policy p join rel r on r.oid = p.polrelid),
              (select count(*) from grants where relkind in ('r','p','S')),
              -- The view read-only ratchet's OWN population. 'views' above counts
              -- relations and would stay at 40 if this arm's relkind filter drifted
              -- to nothing; only this number goes to zero with it.
              (select count(*) from grants where relkind in ('v','m')),
              -- The table verb ratchet's OWN population, for the same reason:
              -- 'tables' counts relations, and 'session-granted-pairs' also counts
              -- sequences, so neither goes to zero if this arm's relkind filter does.
              (select count(*) from grants where relkind in ('r','p','f')),
              (select count(*) from grants),
              (select count(*) from exceptions),
              (select count(*) from routines where not is_extension_member),
              (select count(*) from routines where is_extension_member)) as detail
union all
select kind, object, role, detail from findings
) all_rows
order by (kind = 'census') desc, kind, object, role, detail`
}
