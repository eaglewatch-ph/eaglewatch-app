// scripts/sql-arms/000-rls-differential-selftest.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Proves the differential harness on a tiny synthetic batch before any real batch relies on it: a correct
// tier rewrite passes; a missing rewrite fails with the tier-only identity named; a lost supervisor arm, a
// widened policy, a declared delta that never happens and a partial loss each fail; a policy that references
// a later table installs; each anti-vacuity raise (unexercised ownership branch, coverage floor, allowed-for-nobody,
// tier flip) fires; the write forms (INSERT, DELETE, a WITH CHECK that differs from USING) are exercised, and a probe
// that leaked into the fixture is caught; a policy that reads a context table through two definer functions (declared in
// the dump in the wrong order) is captured and loses its cell when the context row goes; a declared `gained` delta
// passes when the policy grants it and fails when nothing does; a restore pin catches a definition that does not round-trip, and passes one that does.
import { fixtureSql, uid, CLI, captureSql, compareSql, deltasSql, leakCheckSql, INJECT_ADMIN, UNINJECT_ADMIN } from '../lib/rls-differential.mjs'
import { unitSql, restoreSection, TIER } from '../rls-admin-tier/batch-lib.mjs'

const UID = '( SELECT auth.uid() AS uid)'
const MY = `( SELECT profiles.roles FROM profiles WHERE (profiles.id = ${UID}))`
const pol = (table, name, cmd, using, check = null) => ({ schema: 'public', table, name, cmd, permissive: 'PERMISSIVE', roles: ['authenticated'], using, check })
// st_c: the write forms. INSERT and DELETE are owner-or-admin; UPDATE USING is owner-or-admin on a row that is not frozen,
// and its WITH CHECK differs: it also refuses a new value of 'locked'. 'frozen' rows are not updatable at all, so only a
// change that writes 'frozen' (UPDATE_MOVE / UPDATE_SET) can tell a dropped 'frozen' conjunct in the WITH CHECK.
const OA = `((owner = ${UID}) OR (${MY} @> ARRAY['admin'::text]))`
const NOT_FROZEN = "(kind IS DISTINCT FROM 'frozen'::text)"
const NOT_LOCKED = "(kind IS DISTINCT FROM 'locked'::text)"
const dump = {
  columns: { st_ctx: [{ name: 'client_id', type: 'uuid' }, { name: 'user_id', type: 'uuid' }], st_d: [{ name: 'id', type: 'uuid' }, { name: 'client_id', type: 'uuid' }], st_a: [{ name: 'id', type: 'uuid' }, { name: 'submitted_by', type: 'uuid' }], st_b: [{ name: 'id', type: 'uuid' }], st_c: [{ name: 'id', type: 'uuid' }, { name: 'owner', type: 'uuid' }, { name: 'kind', type: 'text' }] },
  functions: [
    { name: 'has_admin_tier_role', def: `CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT coalesce(p_roles && ARRAY['admin','super_admin','department_manager']::text[], false) $f$` },
    { name: 'is_admin_tier', def: `CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $f$ SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $f$` },
    // Context functions: st_a_scope sorts before st_ctx_ids but calls it, and both read the context table st_ctx.
    { name: 'st_a_scope', def: `CREATE FUNCTION public.st_a_scope() RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$ SELECT public.st_ctx_ids() $f$` },
    { name: 'st_ctx_ids', def: `CREATE FUNCTION public.st_ctx_ids() RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$ SELECT coalesce(array_agg(client_id), '{}'::uuid[]) FROM public.st_ctx WHERE user_id = (SELECT auth.uid()) $f$` },
    { name: 'is_active_user', def: `CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$ select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active') $f$` },
  ],
  policies: [
    pol('st_a', 'st_a read own or higher', 'SELECT', `(( SELECT is_active_user() AS is_active_user) AND ((submitted_by = ${UID}) OR (${MY} && ARRAY['supervisor'::text, 'admin'::text])))`),
    pol('st_a', 'st_a admin update', 'UPDATE', `(( SELECT is_active_user() AS is_active_user) AND (${MY} @> ARRAY['admin'::text]))`),
    pol('st_a', 'st_a forward ref', 'SELECT', '(EXISTS ( SELECT 1 FROM st_b WHERE false))'), // st_b is created after st_a
    pol('st_b', 'st_b admin read', 'SELECT', `(${MY} @> ARRAY['admin'::text])`),
    pol('st_c', 'st_c read', 'SELECT', `((owner = ${UID}) OR (${MY} && ARRAY['supervisor'::text, 'admin'::text]))`),
    // st_d: a client row is visible to whoever the context table (via the definer helpers) links to that client, or to an admin
    pol('st_d', 'st_d read', 'SELECT', `((client_id = ANY (public.st_a_scope())) OR (${MY} @> ARRAY['admin'::text]))`),
    pol('st_c', 'st_c insert', 'INSERT', null, OA),
    pol('st_c', 'st_c delete', 'DELETE', OA),
    pol('st_c', 'st_c update', 'UPDATE', `(${NOT_FROZEN} AND ${OA})`, `(${NOT_FROZEN} AND ${NOT_LOCKED} AND ${OA})`),
  ],
}
const fixture = fixtureSql({
  dump, tables: ['st_a', 'st_b', 'st_c', 'st_d'], context: ['st_ctx'],
  batchPolicyCmds: [
    { table: 'st_a', cmd: 'SELECT' }, { table: 'st_a', cmd: 'UPDATE' }, { table: 'st_b', cmd: 'SELECT' },
    { table: 'st_c', cmd: 'SELECT' }, { table: 'st_c', cmd: 'INSERT' }, { table: 'st_c', cmd: 'DELETE' }, { table: 'st_c', cmd: 'UPDATE' },
    { table: 'st_d', cmd: 'SELECT' },
  ],
  // The write forms must show real allowed cells in the oracle pass, or the arm could not see them lost.
  mustAllow: [
    { table: 'st_a', cmd: 'SELECT', ident: 'guard' }, { table: 'st_a', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'st_c', cmd: 'INSERT', ident: 'guard' }, { table: 'st_c', cmd: 'INSERT', ident: 'admin' },
    { table: 'st_c', cmd: 'DELETE', ident: 'guard' }, { table: 'st_c', cmd: 'DELETE_PLAIN', ident: 'guard' },
    { table: 'st_c', cmd: 'DELETE', ident: 'dm_only' }, { table: 'st_c', cmd: 'DELETE_PLAIN', ident: 'dm_only' },
    // reachable only through the context table (the supervisor is linked to CLI(1) there)
    { table: 'st_d', cmd: 'SELECT', ident: 'supervisor' },
  ],
  extraRows: {
    st_c: [{ kind: "'frozen'" }, { kind: "'locked'" }],
    st_d: [{ client_id: `'${CLI(1)}'` }, { client_id: `'${CLI(2)}'` }], // CLI(2) is linked to nobody
    st_ctx: [{ client_id: `'${CLI(1)}'`, user_id: `'${uid(6)}'` }],
  },
})
const ACT = '(SELECT public.is_active_user())'
const OA_GOOD = `((owner = (SELECT auth.uid())) OR ${TIER})`
const good = [
  pol('st_a', 'st_a read own or higher', 'SELECT', `(${ACT} AND ((submitted_by = (SELECT auth.uid())) OR (${TIER} OR (${MY} && ARRAY['supervisor'::text]))))`),
  pol('st_a', 'st_a admin update', 'UPDATE', `(${ACT} AND ${TIER})`),
  pol('st_b', 'st_b admin read', 'SELECT', TIER),
  pol('st_c', 'st_c read', 'SELECT', `((owner = (SELECT auth.uid())) OR (${TIER} OR (${MY} && ARRAY['supervisor'::text])))`),
  pol('st_d', 'st_d read', 'SELECT', `((client_id = ANY (public.st_a_scope())) OR ${TIER})`),
  pol('st_c', 'st_c insert', 'INSERT', null, OA_GOOD),
  pol('st_c', 'st_c delete', 'DELETE', OA_GOOD),
  pol('st_c', 'st_c update', 'UPDATE', `(${NOT_FROZEN} AND ${OA_GOOD})`, `(${NOT_FROZEN} AND ${NOT_LOCKED} AND ${OA_GOOD})`),
]
const expected = dump.policies.map((p) => ({ table: p.table, name: p.name, cmd: p.cmd }))
const PAYLOAD = unitSql({ label: 'ST', header: '-- self-test', ddl: good, expected, rewritten: good })
const recreateB = (using) => `DROP POLICY "st_b admin read" ON public.st_b; CREATE POLICY "st_b admin read" ON public.st_b FOR SELECT TO authenticated USING (${using});`
const SETUP = `${captureSql('before')}${INJECT_ADMIN}\n${captureSql('injected')}${UNINJECT_ADMIN}`
const CMP = { from: 'injected', to: 'after', coverage: true, floor: 10, tierFlip: true }
// `pre` runs before the capture, `mid` between the capture and the leak check (as the superuser)
const CHECK = (deltas = [], cmp = CMP, { pre = '', mid = '' } = {}) => `${deltasSql(deltas)}\n${pre}${captureSql('after')}${mid}\n${leakCheckSql}\n${compareSql(cmp)}`
const ST_B_DELTA = ['inactive_admin', 'inactive_super_admin'].map((ident) => ({ k: 'lost', ident, table: 'st_b', cmd: 'SELECT' }))
const stB = expected.filter((e) => e.table === 'st_b')

export default {
  fixture,
  payload: PAYLOAD,
  arms: [
    // diffs are listed by table, form, identity: st_a SELECT dm_only is the first one
    { name: 'pre-fix: without the rewrite the tier-only identities differ from the injected baseline', setup: SETUP, payload: 'SELECT 1;', check: CHECK(), expectError: 'unexpected cell(s): lost st_a SELECT dm_only' },
    { name: 'a correct tier rewrite passes (and a forward-referencing policy installed)', setup: SETUP, check: CHECK(), expect: 'pass' },
    { name: 'a declared A-delta that happens completely passes', setup: SETUP, inject: recreateB(`${ACT} AND ${TIER}`), check: CHECK(ST_B_DELTA), expect: 'pass' },
    { name: 'a declared A-delta that never happens fails', setup: SETUP, check: CHECK(ST_B_DELTA), expectError: 'declared delta did not happen: lost inactive_admin st_b SELECT' },
    { name: 'a partial loss fails', setup: SETUP, inject: recreateB(`(${ACT} AND ${TIER}) OR (arm_row = 1 AND ${TIER})`), check: CHECK(ST_B_DELTA), expectError: 'declared loss incomplete (rows still allowed): inactive_admin st_b SELECT' },
    {
      name: 'losing the supervisor arm fails, naming it',
      setup: SETUP,
      inject: `DROP POLICY "st_a read own or higher" ON public.st_a; CREATE POLICY "st_a read own or higher" ON public.st_a FOR SELECT TO authenticated USING (${ACT} AND ((submitted_by = (SELECT auth.uid())) OR ${TIER}));`,
      check: CHECK(),
      expectError: 'lost st_a SELECT supervisor',
    },
    { name: 'a widened policy fails', setup: SETUP, inject: 'CREATE POLICY arm_widen ON public.st_b FOR SELECT TO authenticated USING (true);', check: CHECK(), expectError: 'gained st_b SELECT' },
    // The write forms: st_c carries INSERT, DELETE and an UPDATE whose WITH CHECK differs from its USING. Only a change that
    // WRITES 'frozen' tells the WITH CHECK apart (a frozen row is never updatable, so the plain UPDATE form cannot).
    {
      name: 'a WITH CHECK that stops refusing a changed value fails on the move/set forms',
      setup: SETUP,
      inject: `DROP POLICY "st_c update" ON public.st_c; CREATE POLICY "st_c update" ON public.st_c FOR UPDATE TO authenticated USING (${NOT_FROZEN} AND ${OA_GOOD}) WITH CHECK (${NOT_LOCKED} AND ${OA_GOOD});`,
      check: CHECK(),
      expectError: 'gained st_c UPDATE_MOVE',
    },
    // Context tables: st_d's only non-admin branch is reached through st_a_scope() -> st_ctx_ids() -> st_ctx.
    {
      name: 'a policy that joins a context table through a definer helper is captured and differs when the helper\'s table row is removed',
      setup: SETUP,
      check: CHECK([], CMP, { pre: 'DELETE FROM public.st_ctx;' }),
      expectError: 'lost st_d SELECT supervisor',
    },
    // Declared `gained` delta (the mirror of the declared loss): arm_gain admits the guard identity to st_b.
    {
      name: 'a declared gained delta that happens passes',
      setup: SETUP,
      inject: `CREATE POLICY arm_gain ON public.st_b FOR SELECT TO authenticated USING ((SELECT auth.uid()) = '${uid(7)}'::uuid);`,
      check: CHECK([{ k: 'gained', ident: 'guard', table: 'st_b', cmd: 'SELECT' }]),
      expect: 'pass',
    },
    { name: 'a declared gained delta that never happens fails', setup: SETUP, check: CHECK([{ k: 'gained', ident: 'guard', table: 'st_b', cmd: 'SELECT' }]), expectError: 'declared delta did not happen: gained guard st_b SELECT' },
    // The anti-vacuity raises must be able to fire. Each is the passing arm plus ONE thing that makes its guard true.
    {
      name: 'guard: a must-allow cell nobody holds is reported as an unexercised ownership branch',
      setup: SETUP,
      check: CHECK([], CMP, { pre: "INSERT INTO public.arm_must_allow VALUES ('st_a', 'SELECT', 'empty_roles');" }),
      expectError: 'ownership branch never exercised: empty_roles st_a SELECT',
    },
    {
      name: 'guard: a coverage floor above the allowed-cell count fails',
      setup: SETUP,
      check: CHECK([], { ...CMP, floor: 100000 }),
      expectError: 'coverage floor:',
    },
    {
      name: 'guard: a listed policy that allows nobody (USING false) fails the thin-coverage check',
      setup: `CREATE POLICY arm_never ON public.st_b FOR UPDATE TO authenticated USING (false);
INSERT INTO public.arm_policy_cmds VALUES ('st_b', 'UPDATE');
${SETUP}`,
      // no unit here (it would refuse the extra policy): compare the oracle pass with itself, so only the coverage guards can speak
      payload: 'SELECT 1;',
      check: compareSql({ ...CMP, to: 'injected', tierFlip: false }),
      expectError: 'allowed for nobody (or everybody) on st_b UPDATE',
    },
    {
      name: 'guard: a tier-flip compare whose "to" pass is "before" finds the tier-only identities never gained',
      setup: SETUP,
      payload: 'SELECT 1;',
      check: compareSql({ from: 'before', to: 'before', tierFlip: true }),
      expectError: 'tier-only identities never gained access',
    },
    {
      name: 'guard: a probe that leaves a mark on a fixture row is caught after the capture',
      setup: SETUP,
      check: CHECK([], CMP, { mid: 'UPDATE public.st_c SET arm_mark = 1 WHERE arm_row = 1;' }),
      expectError: 'capture leaked arm_mark onto 1 row(s) of st_c',
    },
    {
      name: 'guard: a probe that leaves an extra row in a fixture table is caught after the capture',
      setup: SETUP,
      check: CHECK([], CMP, { mid: 'INSERT INTO public.st_c (owner) VALUES (NULL);' }),
      expectError: 'capture leaked rows into st_c',
    },
    {
      name: 'guard: an empty "from" pass is refused whatever the options',
      payload: 'SELECT 1;',
      check: compareSql({ from: 'injected', to: 'after' }),
      expectError: 'injected pass captured zero allowed cells',
    },
    {
      name: 'a restore pin catches a definition that does not round-trip verbatim',
      payload: restoreSection({ label: 'PIN', before: [pol('st_b', 'st_b admin read', 'SELECT', 'true AND true')], expected: stB }),
      check: 'SELECT 1;',
      expectError: 'rls batch restore PIN: not restored verbatim: public.st_b.st_b admin read',
    },
    {
      name: 'a restore pin passes a definition that round-trips',
      payload: restoreSection({ label: 'PIN', before: [pol('st_b', 'st_b admin read', 'SELECT', '(true AND true)')], expected: stB }),
      check: 'SELECT 1;',
      expect: 'pass',
    },
  ],
}
