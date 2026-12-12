// scripts/sql-arms/20261029100100-sa-ci-accessibility-linked-read.mjs
// M2 of the SA payroll follow-ups: the SELECT policies of sa_critical_incidents and sa_accessibility_reports gain the linked-login arm
// used by sa_inspections_sp (20261002090000:72-82): sa_id IN (employees of the caller, primary user_id OR linked_user_ids). Every existing arm is kept;
// the literal-'admin' arm is spelled (SELECT is_admin_tier()) (lint:rls-admin-tier). World = the live policy texts (docs/rls/policies.snapshot.json).
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asAuth, asService, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261029100100_sa_ci_accessibility_linked_read.sql'
const payload = slice(MIG, '-- BEGIN LINKED READ', '-- END LINKED READ')
const POST = /DO \$post\$[\s\S]*END \$post\$;/
const noPost = (src) => src.replace(POST, '')
const mut = (src, from, to, label) => {
  const out = src.split(from).join(to)
  if (out === src) throw new Error(`control ${label} did not change the payload`)
  return out
}

const SA = 1, SA_LINKED = 2, OTHER_SA = 3, ADMIN = 5, SUPER = 6, SUP = 7, INACTIVE_LINKED = 8, STRANGER = 9
const EMP = 101, OTHER_EMP = 102
const CI_OWN = 201, CI_OTHER = 202, CI_TRASHED = 203, CI_SHARED = 204
const AC_OWN = 301, AC_OTHER = 302
// single-line fragments of the migration (each sits on ONE line, so indentation never matters to a control)
const LINK_ARM = 'sa_id IN (SELECT e.id FROM public.employees e'
const LINK_TEST = '(SELECT auth.uid()) = ANY (e.linked_user_ids)'
const ACTIVE_CI = '(SELECT public.is_active_user())'
const TIER = 'OR (SELECT public.is_admin_tier())'
const CI_SHAPE_ERR = '20261029100100: sa_critical_incidents SELECT policy is not in the expected shape'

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
CREATE FUNCTION public.ci_viewer_detachment_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $$ SELECT ARRAY[]::uuid[] $$;
-- profiles: every elevated role also carries 'admin' (profiles_elevated_implies_admin)
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['sa'], 'active'), ('${id(SA_LINKED)}', ARRAY['sa'], 'active'), ('${id(OTHER_SA)}', ARRAY['sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active'), ('${id(SUPER)}', ARRAY['super_admin','admin'], 'active'),
  ('${id(SUP)}', ARRAY['supervisor'], 'active'), ('${id(INACTIVE_LINKED)}', ARRAY['sa'], 'inactive'), ('${id(STRANGER)}', ARRAY['sa'], 'active');
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY['${id(SA_LINKED)}'::uuid, '${id(INACTIVE_LINKED)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY[]::uuid[]);

CREATE TABLE public.sa_critical_incidents (id uuid PRIMARY KEY, sa_id uuid NOT NULL REFERENCES public.employees(id), submitted_by uuid NOT NULL,
  assigned_to uuid, detachment_id uuid, shared_audience text, deleted_at timestamptz);
GRANT SELECT ON public.sa_critical_incidents TO authenticated; GRANT ALL ON public.sa_critical_incidents TO service_role;
ALTER TABLE public.sa_critical_incidents ENABLE ROW LEVEL SECURITY;
INSERT INTO public.sa_critical_incidents (id, sa_id, submitted_by, shared_audience, deleted_at) VALUES
  ('${id(CI_OWN)}', '${id(EMP)}', '${id(SA)}', NULL, NULL),
  ('${id(CI_OTHER)}', '${id(OTHER_EMP)}', '${id(OTHER_SA)}', NULL, NULL),
  ('${id(CI_TRASHED)}', '${id(EMP)}', '${id(SA)}', NULL, now()),
  ('${id(CI_SHARED)}', '${id(OTHER_EMP)}', '${id(OTHER_SA)}', 'admins_sa', NULL);
-- the live text (snapshot), literal-'admin' arm included
CREATE POLICY "sa_critical_incidents: read own or higher" ON public.sa_critical_incidents AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (
    submitted_by = (SELECT auth.uid()) OR assigned_to = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text]
    OR (shared_audience IS NOT NULL AND deleted_at IS NULL AND (
          (shared_audience = ANY (ARRAY['admins_sa','admins_sa_supervisors']) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['sa'::text])
       OR (shared_audience = 'admins_sa_supervisors' AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor'::text])))
    OR (detachment_id IS NOT NULL AND deleted_at IS NULL AND detachment_id = ANY ((SELECT public.ci_viewer_detachment_ids())::uuid[]))));

CREATE TABLE public.sa_accessibility_reports (id uuid PRIMARY KEY, sa_id uuid NOT NULL REFERENCES public.employees(id), submitted_by uuid NOT NULL);
GRANT SELECT ON public.sa_accessibility_reports TO authenticated; GRANT ALL ON public.sa_accessibility_reports TO service_role;
ALTER TABLE public.sa_accessibility_reports ENABLE ROW LEVEL SECURITY;
INSERT INTO public.sa_accessibility_reports VALUES
  ('${id(AC_OWN)}', '${id(EMP)}', '${id(SA)}'), ('${id(AC_OTHER)}', '${id(OTHER_EMP)}', '${id(OTHER_SA)}');
CREATE POLICY "accessibility: read own or higher" ON public.sa_accessibility_reports AS PERMISSIVE FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor'::text, 'admin'::text]));
`

const n = (t, where, want, label) => assert(`(SELECT count(*) FROM public.${t} WHERE ${where}) = ${want}`, `${label}: expected ${want}`)
const CI = 'sa_critical_incidents', AC = 'sa_accessibility_reports'
const OWN_CI = `sa_id = '${id(EMP)}'`, OTH_CI = `sa_id = '${id(OTHER_EMP)}' AND shared_audience IS NULL`
const ownRead = (u, who) => asAuth(u)
  + n(CI, OWN_CI + ` AND deleted_at IS NULL`, 1, `${who} CI own`) + n(CI, OTH_CI, 0, `${who} CI other SA`)
  + n(AC, OWN_CI, 1, `${who} acc own`) + n(AC, `sa_id = '${id(OTHER_EMP)}'`, 0, `${who} acc other SA`)

export default {
  fixture,
  payload,
  arms: [
    // fixture faithful: before the migration a linked login is blind to its SA's rows
    { name: 'pre-fix: a linked login cannot read its SA\'s incident', payload: 'SELECT 1;', check: asAuth(SA_LINKED) + n(CI, OWN_CI + ' AND deleted_at IS NULL', 1, 'linked CI'), expectError: 'linked CI: expected 1' },
    { name: 'pre-fix: a linked login cannot read its SA\'s accessibility report', payload: 'SELECT 1;', check: asAuth(SA_LINKED) + n(AC, OWN_CI, 1, 'linked acc'), expectError: 'linked acc: expected 1' },

    // allow
    { name: 'linked login reads its SA\'s incident and accessibility report, and nothing of another SA', check: ownRead(SA_LINKED, 'linked'), expect: 'pass' },
    { name: 'primary login still reads its own rows (unchanged)', check: ownRead(SA, 'primary'), expect: 'pass' },
    { name: 'a linked login also sees the SA\'s trashed incident (same as the filer: owner arms do not filter deleted_at)', check: asAuth(SA_LINKED) + n(CI, `id = '${id(CI_TRASHED)}'`, 1, 'linked trashed'), expect: 'pass' },
    // kept arms
    { name: 'admin sees every row of both tables', check: asAuth(ADMIN) + n(CI, 'true', 4, 'admin CI') + n(AC, 'true', 2, 'admin acc'), expect: 'pass' },
    { name: 'super_admin (tier) sees every row of both tables', check: asAuth(SUPER) + n(CI, 'true', 4, 'super CI') + n(AC, 'true', 2, 'super acc'), expect: 'pass' },
    { name: 'a supervisor keeps the accessibility arm and has no incident arm without a detachment link', check: asAuth(SUP) + n(AC, 'true', 2, 'sup acc') + n(CI, 'true', 0, 'sup CI'), expect: 'pass' },
    { name: 'the shared-audience arm is kept: an unrelated SA login sees the shared incident, not the unshared ones', check: asAuth(STRANGER) + n(CI, 'true', 1, 'stranger CI shared only') + n(AC, 'true', 0, 'stranger acc'), expect: 'pass' },
    // deny
    { name: 'an unrelated SA reads only its own incident and accessibility report', check: asAuth(OTHER_SA) + n(CI, `sa_id = '${id(EMP)}'`, 0, 'other SA sees EMP CI') + n(AC, `sa_id = '${id(EMP)}'`, 0, 'other SA sees EMP acc') + n(AC, `sa_id = '${id(OTHER_EMP)}'`, 1, 'other SA own acc'), expect: 'pass' },
    { name: 'an INACTIVE linked login reads nothing (is_active_user stays the outer gate)', check: asAuth(INACTIVE_LINKED) + n(CI, 'true', 0, 'inactive CI') + n(AC, 'true', 0, 'inactive acc'), expect: 'pass' },
    { name: 'anon is refused at the grant', check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims','{"role":"anon"}', false); SELECT 1 FROM public.sa_critical_incidents;`, expectError: 'permission denied for table sa_critical_incidents' },
    { name: 'service_role reads everything', check: asService + n(CI, 'true', 4, 'service CI') + n(AC, 'true', 2, 'service acc'), expect: 'pass' },

    // BEHAVIOUR controls (postcondition stripped, so only the semantics can fail): each broken arm must turn a behaviour arm red
    { name: 'control (behaviour): a literal-false linked arm is caught by the allow arm', payload: mut(noPost(payload), LINK_ARM, 'false AND ' + LINK_ARM, 'noLink'), check: ownRead(SA_LINKED, 'linked'), expectError: 'linked CI own: expected 1' },
    { name: 'control (behaviour): without the is_active_user gate the inactive-login arm goes red', payload: mut(noPost(payload), ACTIVE_CI, 'true', 'noActive'), check: asAuth(INACTIVE_LINKED) + n(CI, 'true', 0, 'inactive CI'), expectError: 'inactive CI: expected 0' },

    // POSTCONDITION controls (postcondition kept): the file's own DO $post$ must raise, and it must be THIS check that fails.
    // The postcondition is a structural tripwire over the deparsed policy text (pg_get_expr): it looks for the linked_user_ids lookup, the
    // is_admin_tier call, no literal 'admin', and no boolean literal false. It is NOT a behavioural proof; the behaviour controls above are.
    { name: 'postcondition bites: a linked arm neutered with a literal false (the \\mfalse\\M tripwire)', payload: mut(payload, LINK_ARM, 'false AND ' + LINK_ARM, 'postFalse'), expectError: CI_SHAPE_ERR },
    { name: 'postcondition bites: the linked_user_ids lookup removed (the %linked_user_ids% check)', payload: mut(payload, LINK_TEST, '(SELECT auth.uid()) = e.user_id', 'postNoLinkedCol'), expectError: CI_SHAPE_ERR },
    { name: 'postcondition bites: the admin-tier arm put back as the literal admin role (the is_admin_tier / literal checks)', payload: mut(payload, TIER, "OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text]", 'postLiteral'), expectError: CI_SHAPE_ERR },
    { name: 'idempotent: applying twice leaves the same policies', payload: payload + '\n' + payload, check: asAuth(SA_LINKED) + n(CI, OWN_CI + ' AND deleted_at IS NULL', 1, 'twice CI'), expect: 'pass' },
  ],
}
