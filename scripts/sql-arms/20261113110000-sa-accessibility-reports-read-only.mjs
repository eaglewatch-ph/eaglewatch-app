// scripts/sql-arms/20261113110000-sa-accessibility-reports-read-only.mjs
// #1855: public.sa_accessibility_reports becomes read-only for every session role: the "accessibility: sa insert" and "accessibility: admin
// update" policies are dropped and PUBLIC / anon / authenticated lose everything except authenticated SELECT. The SELECT policy is unchanged.
// World = the live state of the table (docs/rls/policies.snapshot.json + prod relacl): three policies, authenticated holds arwd, anon nothing.
// The prod-drift arms add what from-zero replay cannot show: the REVOKE only does work where a grant exists (PUBLIC / anon / column-level).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asAuth, asService, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261113110000_sa_accessibility_reports_read_only.sql'
const payload = slice(MIG, 'DO $ro$ BEGIN', 'END $ro$;')
const check = slice(MIG, 'DO $post$', 'END $post$;')
const mut = (src, from, to, label) => {
  const out = src.split(from).join(to)
  if (out === src) throw new Error(`control ${label} did not change the payload`)
  return out
}

const SA = 1, OTHER_SA = 3, ADMIN = 5, SUP = 7, INACTIVE = 8
const EMP = 101, OTHER_EMP = 102
const AC_OWN = 301, AC_OTHER = 302
const T = 'public.sa_accessibility_reports'

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
GRANT SELECT ON public.profiles, public.employees TO authenticated;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$ SELECT coalesce((SELECT p.status = 'active' FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $$;
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT coalesce(r && ARRAY['admin','super_admin','department_manager'], false) $$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$ SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false) $$;
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['sa'], 'active'), ('${id(OTHER_SA)}', ARRAY['sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['super_admin','admin'], 'active'), ('${id(SUP)}', ARRAY['supervisor'], 'active'),
  ('${id(INACTIVE)}', ARRAY['sa'], 'inactive');
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY[]::uuid[]), ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]);

CREATE TABLE ${T} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid NOT NULL REFERENCES public.employees(id), submitted_by uuid NOT NULL,
  store_id uuid, review_status text NOT NULL DEFAULT 'pending', observations text);
ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY;
-- live from-zero ACL: authenticated arwd, service_role everything, anon / PUBLIC nothing
GRANT SELECT, INSERT, UPDATE, DELETE ON ${T} TO authenticated; GRANT ALL ON ${T} TO service_role;
INSERT INTO ${T} (id, sa_id, submitted_by) VALUES
  ('${id(AC_OWN)}', '${id(EMP)}', '${id(SA)}'), ('${id(AC_OTHER)}', '${id(OTHER_EMP)}', '${id(OTHER_SA)}');
-- the three live policies (docs/rls/policies.snapshot.json)
CREATE POLICY "accessibility: sa insert" ON ${T} AS PERMISSIVE FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid())
    AND sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
CREATE POLICY "accessibility: read own or higher" ON ${T} AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor'::text]
    OR (SELECT public.is_admin_tier())));
CREATE POLICY "accessibility: admin update" ON ${T} AS PERMISSIVE FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text])
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text]);
`

const n = (where, want, label) => assert(`(SELECT count(*) FROM ${T} WHERE ${where}) = ${want}`, `${label}: expected ${want}`)
// A write must be refused AT THE GRANT: SQLSTATE 42501 with "permission denied for table", never an RLS refusal and never admitted.
const denied = (stmt, label) => `DO $t$ BEGIN
  BEGIN
    EXECUTE $q$${stmt}$q$;
    RAISE EXCEPTION '${label}: write was ADMITTED';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM NOT LIKE 'permission denied for table%' THEN RAISE EXCEPTION '${label}: refused by something other than the grant: %', SQLERRM; END IF;
  END;
END $t$;`
const INS = (by) => `INSERT INTO ${T} (sa_id, submitted_by) VALUES ('${id(EMP)}', '${id(by)}')`
const UPD = `UPDATE ${T} SET review_status = 'approved' WHERE id = '${id(AC_OWN)}'`
const DEL = `DELETE FROM ${T} WHERE id = '${id(AC_OWN)}'`
const writesDenied = (u, who) => asAuth(u) + denied(INS(u), `${who} INSERT`) + denied(UPD, `${who} UPDATE`) + denied(DEL, `${who} DELETE`)

// what a production database may carry that a from-zero replay does not: default-privilege drift on PUBLIC / anon / columns
const PROD_DRIFT = `
GRANT ALL ON ${T} TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON ${T} TO PUBLIC;
GRANT INSERT (store_id, observations), UPDATE (review_status), REFERENCES (id) ON ${T} TO authenticated;
GRANT TRUNCATE, REFERENCES, TRIGGER ON ${T} TO authenticated;`

const SHAPE_ERR = 'SELECT policy "accessibility: read own or higher" is not in the expected shape'

export default {
  fixture,
  payload,
  check,
  arms: [
    // fixture faithful: before the migration an SA files into its own record and the admin updates
    { name: 'pre-fix: an SA can insert its own report', payload: 'SELECT 1;', check: asAuth(SA) + denied(INS(SA), 'pre-fix SA INSERT'), expectError: 'pre-fix SA INSERT: write was ADMITTED' },
    { name: 'pre-fix: the admin can update a report', payload: 'SELECT 1;', check: asAuth(ADMIN) + denied(UPD, 'pre-fix admin UPDATE'), expectError: 'pre-fix admin UPDATE: write was ADMITTED' },

    // postcondition passes on both worlds
    { name: 'passes from zero (the policies drop, the REVOKE is a near no-op)', expect: 'pass' },
    { name: 'passes on the prod-drift ACL state (PUBLIC / anon / column grants) and the REVOKE does the work', setup: PROD_DRIFT, expect: 'pass' },
    { name: 'idempotent: applying the payload twice is a no-op', payload: payload + '\n' + payload, expect: 'pass' },

    // deny: every session role, at the grant
    { name: 'an SA (primary login) is refused INSERT / UPDATE / DELETE at the grant', check: writesDenied(SA, 'SA'), expect: 'pass' },
    { name: 'the admin tier (held the UPDATE policy) is refused INSERT / UPDATE / DELETE at the grant', check: writesDenied(ADMIN, 'admin'), expect: 'pass' },
    { name: 'a supervisor is refused INSERT / UPDATE / DELETE at the grant', check: writesDenied(SUP, 'supervisor'), expect: 'pass' },
    { name: 'on the prod-drift state authenticated is still refused everywhere (PUBLIC and column grants were cleared)', setup: PROD_DRIFT, check: writesDenied(SA, 'drift SA'), expect: 'pass' },
    { name: 'anon is refused at the grant: SELECT and INSERT, including on the prod-drift state', setup: PROD_DRIFT,
      check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims','{"role":"anon"}', false);` + denied(`SELECT 1 FROM ${T}`, 'anon SELECT') + denied(INS(SA), 'anon INSERT'), expect: 'pass' },
    // allow: reads keep working through the unchanged SELECT policy; service_role still writes
    { name: 'the filer reads its own report and not another SA\'s', check: asAuth(SA) + n('true', 1, 'SA reads') + n(`id = '${id(AC_OWN)}'`, 1, 'SA own'), expect: 'pass' },
    { name: 'a supervisor and the admin tier read every report', check: asAuth(SUP) + n('true', 2, 'supervisor reads') + asAuth(ADMIN) + n('true', 2, 'admin reads'), expect: 'pass' },
    { name: 'an unrelated SA reads only its own report; an inactive login reads nothing',
      check: asAuth(OTHER_SA) + n('true', 1, 'other SA reads') + n(`id = '${id(AC_OWN)}'`, 0, 'other SA cannot see R1') + asAuth(INACTIVE) + n('true', 0, 'inactive reads'), expect: 'pass' },
    { name: 'service_role still writes (INSERT / UPDATE / DELETE)',
      check: asService + `INSERT INTO ${T} (id, sa_id, submitted_by) VALUES ('${id(399)}', '${id(EMP)}', '${id(SA)}');`
        + `UPDATE ${T} SET observations = 'svc' WHERE id = '${id(399)}';` + `DELETE FROM ${T} WHERE id = '${id(399)}';` + n('true', 2, 'service rows after'), expect: 'pass' },

    // BEHAVIOUR controls (postcondition stripped, so only the semantics can fail)
    { name: 'control (behaviour): without the REVOKE an SA INSERT is refused by RLS, not by the grant (the denied() helper sees the difference)',
      payload: mut(payload, 'REVOKE ALL ON TABLE', '-- REVOKE ALL ON TABLE', 'noRevoke'),
      check: asAuth(SA) + denied(INS(SA), 'no-revoke SA INSERT'), expectError: 'no-revoke SA INSERT: refused by something other than the grant' },
    { name: 'control (behaviour): without the REVOKE the admin UPDATE is still admitted when the admin-update policy is kept',
      payload: mut(mut(payload, 'REVOKE ALL ON TABLE', '-- REVOKE ALL ON TABLE', 'noRevoke2'), 'DROP POLICY IF EXISTS "accessibility: admin update" ON public.sa_accessibility_reports;', 'NULL;', 'keepAdminUpdate'),
      check: asAuth(ADMIN) + denied(UPD, 'kept-policy admin UPDATE'), expectError: 'kept-policy admin UPDATE: write was ADMITTED' },
    { name: 'control (behaviour): a payload that forgets to GRANT SELECT back breaks the read arm (the archive would go dark)',
      payload: mut(payload, 'GRANT SELECT ON TABLE public.sa_accessibility_reports TO authenticated;', 'NULL;', 'noGrantSelect'),
      check: asAuth(ADMIN) + n('true', 2, 'admin reads'), expectError: 'permission denied for table sa_accessibility_reports' },

    // POSTCONDITION controls: sabotage AFTER the DDL (inject), before the migration's own DO $post$; the right message must come out
    { name: 'postcondition bites: a surviving INSERT grant for authenticated', inject: `GRANT INSERT ON ${T} TO authenticated;`, expectError: 'unexpected table privileges on sa_accessibility_reports: authenticated=INSERT' },
    { name: 'postcondition bites: a surviving DELETE grant for authenticated', inject: `GRANT DELETE ON ${T} TO authenticated;`, expectError: 'authenticated=DELETE' },
    { name: 'postcondition bites: a TRUNCATE-only grant for authenticated (RLS does not gate TRUNCATE)', inject: `GRANT TRUNCATE ON ${T} TO authenticated;`, expectError: 'authenticated=TRUNCATE' },
    { name: 'postcondition bites: a SELECT grant for anon', inject: `GRANT SELECT ON ${T} TO anon;`, expectError: 'unexpected table privileges on sa_accessibility_reports' },
    { name: 'postcondition bites: a grant to PUBLIC', inject: `GRANT SELECT ON ${T} TO PUBLIC;`, expectError: 'PUBLIC=SELECT' },
    { name: 'postcondition bites: a column-level UPDATE grant for authenticated', inject: `GRANT UPDATE (review_status) ON ${T} TO authenticated;`, expectError: 'unexpected column privileges on sa_accessibility_reports' },
    { name: 'postcondition bites: authenticated losing SELECT', inject: `REVOKE SELECT ON ${T} FROM authenticated;`, expectError: 'authenticated LOST SELECT' },
    { name: 'postcondition bites: service_role losing its privileges', inject: `REVOKE ALL ON ${T} FROM service_role;`, expectError: 'service_role lost its privileges' },
    { name: 'postcondition bites: service_role losing only SELECT (a partial loss, not ALL)', inject: `REVOKE SELECT ON ${T} FROM service_role;`, expectError: 'service_role lost its privileges on sa_accessibility_reports: SELECT' },
    { name: 'postcondition bites: service_role losing only DELETE (a partial loss, not ALL)', inject: `REVOKE DELETE ON ${T} FROM service_role;`, expectError: 'service_role lost its privileges on sa_accessibility_reports: DELETE' },
    { name: 'postcondition bites: a retired write policy re-created', inject: `CREATE POLICY "accessibility: sa insert" ON ${T} FOR INSERT TO authenticated WITH CHECK (true);`, expectError: 'a retired write policy is still on sa_accessibility_reports' },
    { name: 'postcondition bites: the SELECT policy replaced by USING (true)',
      inject: `DROP POLICY "accessibility: read own or higher" ON ${T}; CREATE POLICY "accessibility: read own or higher" ON ${T} FOR SELECT TO authenticated USING (true);`, expectError: SHAPE_ERR },
    { name: 'postcondition bites: row level security switched off', inject: `ALTER TABLE ${T} DISABLE ROW LEVEL SECURITY;`, expectError: 'row level security is off on sa_accessibility_reports' },
    // the accumulator: one extra write policy is TWO independent defects (count <> 1 and a non-SELECT policy), reported in ONE failure
    { name: 'ACCUMULATOR: two independent defects are reported in one failure',
      inject: `CREATE POLICY "extra write" ON ${T} FOR UPDATE TO authenticated USING (true);`, expectError: '2 postcondition(s) failed' },
  ],
}
