// scripts/sql-arms/20261014140300-sa-soundoffs-insert-own-sa.mjs
// SA payroll PR 4b, folded follow-up FU-9 — the INSERT policy "sa_soundoffs: sa insert" must tie sa_id to the caller's own / linked
// employee record (before: `is_active_user() AND submitted_by = auth.uid()` only, so an SA login could file a Start / End / day-off
// into ANOTHER SA's record).
// The world is the live shape of sa_soundoffs RLS: the four policies (read own or admin / sa insert / submitter or admin update /
// submitter or admin delete) with the OLD insert policy exactly as the replay leaves it, plus profiles / employees / is_active_user().
// Proves: (1) FIXTURE FAITHFUL — before the migration the SA's insert into another SA's record is admitted (the hole);
// (2) after it: the SA files for its own record, a linked login for the record it is linked to, a service_role / postgres session for any
// record (4a apply, merge, imports); and is refused (42501, row-level security) for another SA's record — as the primary login and as a
// linked login (of a different record) — for a forged submitted_by, for an inactive login, for an admin-tier login with no employee record,
// and for a login with no employee record at all; an admin-tier login that is ALSO an SA files for its own record only;
// (3) CONTROLS: with the sa_id conjunct removed the cross-SA deny arm goes red; with the linked-login arm removed the linked allow arm goes red;
// with the is_active_user() conjunct removed the inactive deny arm goes red; (4) catalog: still exactly the four policies, the
// authenticated grants are unchanged, the migration's own postcondition bites (second permissive INSERT policy, old policy back, policy dropped /
// not FOR INSERT / not TO authenticated); (5) idempotent.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261014140300_sa_soundoffs_insert_own_sa.sql'
const payload = slice(MIG, '-- BEGIN SA INSERT OWN', '-- END SA INSERT OWN')
const POL = 'sa_soundoffs: sa insert'
const TBL = 'public.sa_soundoffs'
const iPost = payload.indexOf('DO $post$')
if (iPost < 0 || !payload.includes('END $post$;')) throw new Error('postcondition block not found in the payload')
const post = payload.slice(iPost, payload.lastIndexOf('-- END SA INSERT OWN'))
const policyOnly = payload.slice(0, iPost)      // the controls skip the postcondition so the ARM (not the postcondition) is what goes red

const noTie = policyOnly.replace(/\n\s+AND sa_id IN \([\s\S]*?linked_user_ids\)\)\n/, '\n')
if (noTie === policyOnly) throw new Error('control noTie did not change the payload')
const noLinked = policyOnly.replace(' OR (SELECT auth.uid()) = ANY (e.linked_user_ids)', '')
if (noLinked === policyOnly) throw new Error('control noLinked did not change the payload')
const noActive = policyOnly.replace('(SELECT is_active_user())\n      AND ', '')
if (noActive === policyOnly) throw new Error('control noActive did not change the payload')

// auth users / profiles
const SA = 1, SA_LINKED = 2, OTHER_SA = 3, ADMIN = 5, ADMIN_SA = 6, INACTIVE_LINKED = 8, STRANGER = 10, LINK_OF_OTHER = 11
// employees (SA records)
const EMP = 101, OTHER_EMP = 102, ADMIN_EMP = 103

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

INSERT INTO auth.users VALUES ('${id(SA)}'), ('${id(SA_LINKED)}'), ('${id(OTHER_SA)}'), ('${id(ADMIN)}'), ('${id(ADMIN_SA)}'),
  ('${id(INACTIVE_LINKED)}'), ('${id(STRANGER)}'), ('${id(LINK_OF_OTHER)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(SA_LINKED)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(OTHER_SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active'),
  ('${id(ADMIN_SA)}', ARRAY['admin','sa'], 'active'),
  ('${id(INACTIVE_LINKED)}', ARRAY['guard','supervisor','sa'], 'inactive'),
  ('${id(STRANGER)}', ARRAY['guard'], 'active'),
  ('${id(LINK_OF_OTHER)}', ARRAY['guard','supervisor','sa'], 'active');

-- employees: RLS is not modelled (the live SELECT policy admits every active user, so the policy subquery resolves under the caller's session).
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
GRANT SELECT ON public.employees TO authenticated;
GRANT ALL ON public.employees TO service_role;
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY['${id(SA_LINKED)}'::uuid, '${id(INACTIVE_LINKED)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY['${id(LINK_OF_OTHER)}'::uuid]),
  ('${id(ADMIN_EMP)}', '${id(ADMIN_SA)}', ARRAY[]::uuid[]);

CREATE TABLE public.sa_soundoffs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  status        text        NOT NULL CHECK (status IN ('on_duty', 'day_off')),
  shift         text        CHECK (shift IN ('DS', 'NS')),
  type          text        NOT NULL CHECK (type = ANY (ARRAY['start'::text, 'end'::text, 'day_off'::text])),
  submitted_at  timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${TBL} TO authenticated;
GRANT ALL ON ${TBL} TO service_role;
ALTER TABLE ${TBL} ENABLE ROW LEVEL SECURITY;
-- The four live policies; the INSERT one is the pre-FU-9 text (docs/rls/policies.snapshot.json before this migration).
CREATE POLICY "sa_soundoffs: read own or admin" ON ${TBL} FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))));
CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));
CREATE POLICY "sa_soundoffs: submitter or admin update" ON ${TBL} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()))
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()));
CREATE POLICY "sa_soundoffs: submitter or admin delete" ON ${TBL} FOR DELETE TO authenticated
  USING ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()));
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const insSql = (sa, by) => `INSERT INTO ${TBL} (sa_id, submitted_by, status, shift, type) VALUES ('${id(sa)}', '${id(by)}', 'on_duty', 'DS', 'start')`
// ALLOWED: the session inserts exactly one row (a silent 0-row result must not pass vacuously).
const allow = (who, sa, by = who) => `${asAuth(who)}
  DO $t$ DECLARE n int; BEGIN ${insSql(sa, by)}; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'expected exactly one row: %', n; END IF; END $t$;
  ${asPostgres}`
// REFUSED: 42501 with the row-level-security text (a grant failure or any other error is not the policy).
const deny = (who, sa, by = who) => `${asAuth(who)}
  DO $x$ BEGIN ${insSql(sa, by)}; RAISE EXCEPTION 'the insert was not refused';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM NOT LIKE '%new row violates row-level security policy%' THEN RAISE; END IF; END $x$;
  ${asPostgres}`
const rows = (sa) => `(SELECT count(*) FROM ${TBL} WHERE sa_id = '${id(sa)}')`

const WANT_DENIED = 'the insert was not refused'

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful ====================================================================================
    {
      name: 'fixture faithful: BEFORE the migration an SA login files a Start into ANOTHER SA\'s record (the hole), and the old policy text is in place',
      payload: '',
      check: `${allow(SA, OTHER_EMP)}
        ${assert(`${rows(OTHER_EMP)} = 1`, 'the cross-SA row was not written')}
        ${assert(`(SELECT with_check FROM pg_policies WHERE tablename = 'sa_soundoffs' AND policyname = '${POL}') NOT LIKE '%linked_user_ids%'`, 'the fixture policy already ties sa_id')}`,
      expect: 'pass',
    },

    // ===== allowed ==============================================================================================
    { name: 'the SA (primary login) files for its OWN record -> admitted', check: `${allow(SA, EMP)} ${assert(`${rows(EMP)} = 1`, 'row missing')}`, expect: 'pass' },
    { name: 'a LINKED login files for the record it is linked to -> admitted', check: `${allow(SA_LINKED, EMP)} ${assert(`${rows(EMP)} = 1`, 'row missing')}`, expect: 'pass' },
    { name: 'a second linked login (of ANOTHER record) files for ITS record -> admitted', check: `${allow(LINK_OF_OTHER, OTHER_EMP)} ${assert(`${rows(OTHER_EMP)} = 1`, 'row missing')}`, expect: 'pass' },
    { name: 'an admin-tier login that is ALSO an SA files for its OWN record -> admitted (the policy has no admin arm; it files like any SA)', check: allow(ADMIN_SA, ADMIN_EMP), expect: 'pass' },
    {
      name: 'service_role and postgres insert for ANY record, whoever submitted it (4a apply, merge, imports bypass the policy)',
      check: `${asService} ${insSql(OTHER_EMP, SA)}; ${insSql(EMP, OTHER_SA)}; ${asPostgres} ${insSql(EMP, ADMIN)};
        ${assert(`${rows(OTHER_EMP)} = 1 AND ${rows(EMP)} = 2`, 'service_role / postgres rows missing')}`,
      expect: 'pass',
    },

    // ===== refused ==============================================================================================
    { name: 'the SA files into ANOTHER SA\'s record -> 42501 row-level security, nothing written', check: `${deny(SA, OTHER_EMP)} ${assert(`${rows(OTHER_EMP)} = 0`, 'a row was written')}`, expect: 'pass' },
    { name: 'a LINKED login files into a record it is NOT linked to -> 42501', check: `${deny(SA_LINKED, OTHER_EMP)} ${deny(LINK_OF_OTHER, EMP)}`, expect: 'pass' },
    { name: 'forged submitted_by (own record, someone else as the submitter) -> 42501 (the existing conjunct still bites)', check: deny(SA, EMP, OTHER_SA), expect: 'pass' },
    { name: 'forged submitted_by on ANOTHER record (the submitter is that record\'s owner) -> 42501', check: deny(SA, OTHER_EMP, OTHER_SA), expect: 'pass' },
    { name: 'an INACTIVE linked login files for its own linked record -> 42501 (is_active_user still bites)', check: deny(INACTIVE_LINKED, EMP), expect: 'pass' },
    { name: 'an admin-tier login with NO employee record files for an SA\'s record -> 42501 (no admin arm)', check: `${deny(ADMIN, EMP)} ${deny(ADMIN, EMP, SA)}`, expect: 'pass' },
    { name: 'a login with no employee record at all files for an SA\'s record -> 42501', check: deny(STRANGER, EMP), expect: 'pass' },
    { name: 'an admin-tier login that is also an SA files into ANOTHER SA\'s record -> 42501', check: deny(ADMIN_SA, EMP), expect: 'pass' },
    {
      name: 'anon cannot insert (no grant)',
      check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);
        DO $x$ BEGIN ${insSql(EMP, SA)}; RAISE EXCEPTION 'the insert was not refused';
        EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM NOT LIKE 'permission denied for table sa_soundoffs' THEN RAISE; END IF; END $x$; ${asPostgres}`,
      expect: 'pass',
    },

    // ===== controls: each deny/allow arm must be able to go red =================================================
    {
      name: 'CONTROL: the sa_id conjunct removed (= the old policy) -> the cross-SA deny arm goes red',
      payload: noTie,
      check: deny(SA, OTHER_EMP),
      expectError: WANT_DENIED,
    },
    {
      name: 'CONTROL: the linked-login arm removed -> the linked-login allow arm goes red',
      payload: noLinked,
      check: allow(SA_LINKED, EMP),
      expectError: 'new row violates row-level security policy',
    },
    {
      name: 'CONTROL: the is_active_user() conjunct removed -> the inactive-login deny arm goes red',
      payload: noActive,
      check: deny(INACTIVE_LINKED, EMP),
      expectError: WANT_DENIED,
    },

    // ===== catalog ==============================================================================================
    {
      name: 'still exactly the four policies (select / insert / update / delete), the new one FOR INSERT TO authenticated with a comment; grants for authenticated unchanged',
      check: `${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs') = 4`, 'policy count changed')}
        ${assert(`EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND policyname = '${POL}' AND cmd = 'INSERT' AND roles = '{authenticated}' AND permissive = 'PERMISSIVE')`, 'insert policy wrong')}
        ${assert(`obj_description((SELECT p.oid FROM pg_policy p WHERE p.polrelid = '${TBL}'::regclass AND p.polname = '${POL}'), 'pg_policy') IS NOT NULL`, 'policy has no comment')}
        ${assert(`(SELECT array_agg(DISTINCT x.privilege_type::text ORDER BY x.privilege_type::text) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                  WHERE c.oid = '${TBL}'::regclass AND x.grantee = 'authenticated'::regrole::oid) = ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE']`, 'authenticated grants changed')}`,
      expect: 'pass',
    },
    ...[
      ['a second permissive INSERT policy exists', `CREATE POLICY "extra" ON ${TBL} FOR INSERT TO authenticated WITH CHECK (true);`, 'expected exactly one INSERT policy on sa_soundoffs, found 2'],
      ['an ALL policy exists next to it', `CREATE POLICY "extra" ON ${TBL} FOR ALL TO authenticated USING (true) WITH CHECK (true);`, 'expected exactly one INSERT policy on sa_soundoffs, found 2'],
      ['the old policy text is back', `DROP POLICY "${POL}" ON ${TBL}; CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));`, 'the INSERT policy does not tie sa_id to the caller'],
      ['the policy no longer ties submitted_by', `DROP POLICY "${POL}" ON ${TBL}; CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated WITH CHECK (sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));`, 'the INSERT policy no longer ties submitted_by to the caller'],
      ['the active-user conjunct is gone', `DROP POLICY "${POL}" ON ${TBL}; CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated WITH CHECK (submitted_by = (SELECT auth.uid()) AND sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));`, 'the INSERT policy no longer requires an active user'],
      ['the primary-login arm is gone', `DROP POLICY "${POL}" ON ${TBL}; CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND sa_id IN (SELECT e.id FROM public.employees e WHERE (SELECT auth.uid()) = ANY (e.linked_user_ids)));`, 'the INSERT policy no longer admits the SA\'s primary login'],
      ['the linked-login arm is gone (only a loose "linked_user_ids" mention remains)', `DROP POLICY "${POL}" ON ${TBL}; CREATE POLICY "${POL}" ON ${TBL} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) AND e.linked_user_ids IS NOT NULL));`, 'the INSERT policy no longer admits a linked login'],
      ['the policy is dropped', `DROP POLICY "${POL}" ON ${TBL};`, 'expected exactly one INSERT policy on sa_soundoffs, found 0'],
      ['the policy is not TO authenticated', `ALTER POLICY "${POL}" ON ${TBL} TO public;`, 'policy "sa_soundoffs: sa insert" missing, not FOR INSERT, or not TO authenticated'],
    ].map(([what, perturb, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
      inject: perturb,
      check: post,
      expectError: want,
    })),
    { name: 'the migration\'s postcondition passes on the shipped state', check: post, expect: 'pass' },

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload run twice leaves ONE insert policy, and the refusal still works',
      payload: `${payload}\n${payload}`,
      check: `${assert(`(SELECT count(*) FROM pg_policies WHERE tablename = 'sa_soundoffs' AND cmd = 'INSERT') = 1`, 'one insert policy expected after two runs')}
        ${deny(SA, OTHER_EMP)} ${allow(SA, EMP)}`,
      expect: 'pass',
    },
  ],
}
