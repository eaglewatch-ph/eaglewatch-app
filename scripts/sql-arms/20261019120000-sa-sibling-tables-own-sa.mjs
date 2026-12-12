// scripts/sql-arms/20261019120000-sa-sibling-tables-own-sa.mjs
// SA payroll follow-up FU-10 — the FU-9 rule ("an SA login writes only into its OWN employee record") for the sibling SA report tables:
// sa_accessibility_reports, sa_critical_incidents and the four sa_inspections_* tables. Before: their INSERT policies were
// `is_active_user() AND submitted_by = auth.uid()` (no sa_id tie); sa_critical_incidents let the filer / assignee UPDATE sa_id; and the
// inspection trigger enforce_inspection_owner_columns() admitted a NULL-sa_id filing from ANY non-admin.
// The world is the live shape of the six tables (policies, grants, ci_guard_ownership, enforce_inspection_owner_columns exactly as the
// replay leaves them; live-prod-shapes 2026-10-19), plus profiles / employees / is_active_user() / is_admin_tier(). Simplifications: the
// SELECT policies drop the shared_audience / ci_viewer arms (irrelevant to FU-10); the sp tables omit trg_compute_inspection_score /
// trg_set_inspection_ref. In this DB every elevated role also carries 'admin' (validated constraint), so a super-admin is
// ARRAY['super_admin','admin'].
// Proves: (1) FIXTURE FAITHFUL — before the migration the holes are real; (2) after it: own + linked allowed on all six tables, service_role /
// postgres any record, cross-SA refused on all six (with the SPECIFIC layer's message: policy for policies, the trigger's own text where the
// trigger fires first), the admin tier may file inspections for another SA and (sp tables only) for none, a non-admin NULL-sa_id _sp filing is
// refused by the POLICY, CI sa_id moves are admin-only inside a user session but pass for service_role / postgres / SECURITY DEFINER code,
// an inspection owner UPDATE cannot leave the filer's record (trigger) and a removed link stops the edit (policy WITH CHECK only);
// (3) ISOLATED CONTROLS — policy-only world (trigger dropped), trigger-only world (old policies), each removed conjunct / arm turns the
// matching arm red, the CI trigger branching on the JWT claim instead of current_user breaks the SECURITY DEFINER arm; (4) the migration's
// own postcondition bites, with the problem COUNT in the error; (5) idempotent.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { slice, id, asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261019120000_sa_sibling_tables_own_sa.sql'
const payload = slice(MIG, '-- BEGIN SA SIBLING OWN', '-- END SA SIBLING OWN')
const iPost = payload.indexOf('DO $post$')
if (iPost < 0 || !payload.includes('END $post$;')) throw new Error('postcondition block not found in the payload')
const post = payload.slice(iPost, payload.lastIndexOf('-- END SA SIBLING OWN'))
const policyOnly = payload.slice(0, iPost)   // the controls skip the postcondition so the ARM (not the postcondition) is what goes red
const iInsp = policyOnly.indexOf('DO $insp$')
const iFn = policyOnly.indexOf('CREATE OR REPLACE FUNCTION public.ci_guard_sa_id()')
if (iInsp < 0 || iFn < 0) throw new Error('payload blocks not found')
const polBlock = policyOnly.slice(0, iInsp)       // CI + accessibility policies
const inspBlock = policyOnly.slice(iInsp, iFn)    // the four inspection tables
const fnBlock = policyOnly.slice(iFn)             // ci_guard_sa_id + its trigger

// A control is a text mutation that must change the payload (a silent no-op would make the control toothless by construction).
const mut = (src, from, to, label) => {
  const out = typeof from === 'string' ? src.split(from).join(to) : src.replace(from, () => to)
  if (out === src) throw new Error(`control ${label} did not change the payload`)
  return out
}

const TIE = ' OR (SELECT auth.uid()) = ANY (e.linked_user_ids)'
const noTieCiAcc = mut(polBlock, /\n\s+AND sa_id IN \([\s\S]*?linked_user_ids\)\)\n/g, "\n", "noTieCiAcc") + inspBlock + fnBlock
const noLinkedCiAcc = mut(polBlock, TIE, '', 'noLinkedCiAcc') + inspBlock + fnBlock
const noActiveCiAcc = mut(polBlock, '(SELECT is_active_user())\n      AND ', '', 'noActiveCiAcc') + inspBlock + fnBlock
const TIE_HEAD = `'(sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid())${TIE})'`
const noInspTie = polBlock + mut(inspBlock, TIE_HEAD, `'(true'`, 'noInspTie') + fnBlock
const noInspAdminArm = polBlock + mut(inspBlock, `' OR (SELECT public.is_admin_tier()))'`, `')'`, 'noInspAdminArm') + fnBlock
const noInspActive = polBlock + mut(inspBlock, `'(SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND %s)'`, `'submitted_by = (SELECT auth.uid()) AND %s)'`, 'noInspActive') + fnBlock
const noInspPolicies = polBlock + mut(inspBlock, /FOREACH v_t IN ARRAY ARRAY\[[^\]]*\] LOOP/, `FOREACH v_t IN ARRAY ARRAY[]::text[] LOOP`, 'noInspPolicies') + fnBlock
// every caller treated as admin (the guard can never raise) / the admin exemption gone (the guard raises for admins too)
const ciEveryoneAdmin = polBlock + inspBlock + mut(fnBlock, 'AND NOT coalesce((SELECT public.is_admin_tier()), false)', 'AND NOT true', 'ciEveryoneAdmin')
const noCiAdminCheck = polBlock + inspBlock + mut(fnBlock, '\n     AND NOT coalesce((SELECT public.is_admin_tier()), false)', '', 'noCiAdminCheck')
const ciAlwaysCheck = polBlock + inspBlock + mut(fnBlock, `current_user = 'authenticated'\n     AND NEW.sa_id`, 'NEW.sa_id', 'ciAlwaysCheck')
const ciJwtBranch = polBlock + inspBlock + mut(fnBlock, `current_user = 'authenticated'`,
  `coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '') = 'authenticated'`, 'ciJwtBranch')

// auth users / profiles
const SA = 1, SA_LINKED = 2, OTHER_SA = 3, ADMIN = 5, ADMIN_SA = 6, SUPER_ADMIN = 7, INACTIVE_LINKED = 8, STRANGER = 10, LINK_OF_OTHER = 11
// employees (SA records)
const EMP = 101, OTHER_EMP = 102, ADMIN_EMP = 103

const CI = 'sa_critical_incidents'
const ACC = 'sa_accessibility_reports'
const INSP = ['sa_inspections_det', 'sa_inspections_sp', 'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp']
const SP_ONLY = INSP.filter((t) => t.endsWith('_sp'))     // sa_id NULLABLE here; NOT NULL on the det tables
const SIX = [ACC, CI, ...INSP]
const P = (t) => `public.${t}`
const TRG = (t) => `trg_${t}_owner_column_guard`

const POLMSG = 'new row violates row-level security policy'
const TRIG_INS = 'Only an admin can create an inspection that is already reviewed, trashed, numbered or filed for someone else.'
const TRIG_UPD = 'Only an admin can change the review, owner or status of an inspection.'
const CI_MSG = 'Only an admin can move a critical incident to another SA.'
const WANT_DENIED = 'the statement was not refused'

const inspFixture = (t) => {
  const sp = t.endsWith('_sp')
  return `
CREATE TABLE ${P(t)} (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id                uuid        ${sp ? '' : 'NOT NULL '}REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by         uuid        NOT NULL REFERENCES auth.users(id),
  review_status        text        NOT NULL DEFAULT 'pending',
  reviewer_notes       text,
  remarks              text,
  submitted_at         timestamptz NOT NULL DEFAULT now(),
  client_submission_id uuid,
  deleted_at           timestamptz,
  deleted_by           uuid${sp ? ',\n  inspection_ref       text' : ''}
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${P(t)} TO authenticated;
GRANT ALL ON ${P(t)} TO service_role;
ALTER TABLE ${P(t)} ENABLE ROW LEVEL SECURITY;
CREATE POLICY "${t}: read own or higher" ON ${P(t)} FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['admin','supervisor']));
-- the pre-FU-10 text, exactly as the replay leaves it
CREATE POLICY "${t}: sa insert" ON ${P(t)} FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()));
CREATE POLICY "${t}: admin update" ON ${P(t)} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'])
  WITH CHECK ((SELECT is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin']);
CREATE POLICY "${t}: owner update" ON ${P(t)} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND deleted_at IS NULL)
  WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND deleted_at IS NULL);
CREATE TRIGGER ${TRG(t)} BEFORE INSERT OR UPDATE ON ${P(t)}
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();
`
}

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;

-- profiles / employees: RLS is not modelled (the live SELECT policies admit every active user, so the policy subqueries resolve under the caller).
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
GRANT SELECT ON public.profiles TO authenticated;
GRANT ALL ON public.profiles TO service_role;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and status = 'active');
$$;
REVOKE EXECUTE ON FUNCTION public.is_active_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
-- 20261012200000_admin_tier_helpers.sql
CREATE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $fn$
  SELECT coalesce(p_roles && ARRAY['admin', 'super_admin', 'department_manager']::text[], false)
$fn$;
REVOKE ALL ON FUNCTION public.has_admin_tier_role(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_admin_tier_role(text[]) TO authenticated, service_role;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid())), false)
$fn$;
REVOKE ALL ON FUNCTION public.is_admin_tier() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO authenticated, service_role;

INSERT INTO auth.users VALUES ('${id(SA)}'), ('${id(SA_LINKED)}'), ('${id(OTHER_SA)}'), ('${id(ADMIN)}'), ('${id(ADMIN_SA)}'), ('${id(SUPER_ADMIN)}'),
  ('${id(INACTIVE_LINKED)}'), ('${id(STRANGER)}'), ('${id(LINK_OF_OTHER)}');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${id(SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(SA_LINKED)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(OTHER_SA)}', ARRAY['guard','supervisor','sa'], 'active'),
  ('${id(ADMIN)}', ARRAY['admin'], 'active'),
  ('${id(ADMIN_SA)}', ARRAY['admin','sa'], 'active'),
  ('${id(SUPER_ADMIN)}', ARRAY['super_admin','admin'], 'active'),
  ('${id(INACTIVE_LINKED)}', ARRAY['guard','supervisor','sa'], 'inactive'),
  ('${id(STRANGER)}', ARRAY['guard'], 'active'),
  ('${id(LINK_OF_OTHER)}', ARRAY['guard','supervisor','sa'], 'active');

CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
GRANT SELECT ON public.employees TO authenticated;
GRANT ALL ON public.employees TO service_role;
INSERT INTO public.employees VALUES
  ('${id(EMP)}', '${id(SA)}', ARRAY['${id(SA_LINKED)}'::uuid, '${id(INACTIVE_LINKED)}'::uuid]),
  ('${id(OTHER_EMP)}', '${id(OTHER_SA)}', ARRAY['${id(LINK_OF_OTHER)}'::uuid]),
  ('${id(ADMIN_EMP)}', '${id(ADMIN_SA)}', ARRAY[]::uuid[]);

-- ===== sa_accessibility_reports (3 live policies, pre-FU-10 INSERT text) =====
CREATE TABLE ${P(ACC)} (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  report_type   text        NOT NULL DEFAULT 'single_post',
  review_status text        NOT NULL DEFAULT 'pending'
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${P(ACC)} TO authenticated;
GRANT ALL ON ${P(ACC)} TO service_role;
ALTER TABLE ${P(ACC)} ENABLE ROW LEVEL SECURITY;
CREATE POLICY "accessibility: read own or higher" ON ${P(ACC)} FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['supervisor','admin']));
CREATE POLICY "accessibility: sa insert" ON ${P(ACC)} FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));
CREATE POLICY "accessibility: admin update" ON ${P(ACC)} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'])
  WITH CHECK ((SELECT is_active_user()) AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin']);

-- ===== sa_critical_incidents (3 live policies + ci_guard_ownership; the shared_audience / ci_viewer SELECT arms are omitted) =====
CREATE TABLE ${P(CI)} (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id         uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by  uuid        NOT NULL REFERENCES auth.users(id),
  risk_category text        NOT NULL DEFAULT 'x',
  incident_date timestamptz NOT NULL DEFAULT now(),
  what_text     text,
  assigned_to   uuid,
  assigned_at   timestamptz,
  assigned_by   uuid,
  deleted_at    timestamptz
);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${P(CI)} TO authenticated;
GRANT ALL ON ${P(CI)} TO service_role;
ALTER TABLE ${P(CI)} ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sa_critical_incidents: read own or higher" ON ${P(CI)} FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR assigned_to = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin']));
CREATE POLICY "sa_critical_incidents: sa insert" ON ${P(CI)} FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));
CREATE POLICY "sa_critical_incidents: own or admin update" ON ${P(CI)} FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR assigned_to = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin']))
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid()) OR assigned_to = (SELECT auth.uid())
    OR (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin']));

CREATE FUNCTION public.ci_guard_ownership() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
begin
  if v_uid is null then
    return new;
  end if;
  select coalesce(p.roles @> array['admin'::text], false) into v_is_admin from public.profiles p where p.id = v_uid;
  v_is_admin := coalesce(v_is_admin, false);
  if tg_op = 'INSERT' then
    if not v_is_admin then
      new.assigned_to := new.submitted_by;
      new.assigned_by := null;
      new.assigned_at := coalesce(new.assigned_at, now());
    end if;
    return new;
  end if;
  if new.submitted_by is distinct from old.submitted_by then
    raise exception 'submitted_by is immutable on sa_critical_incidents (incident %)', old.id using errcode = 'check_violation';
  end if;
  if not v_is_admin and new.assigned_to is distinct from old.assigned_to and new.assigned_to is distinct from v_uid then
    raise exception 'Only an admin can assign a case to someone else' using errcode = 'insufficient_privilege';
  end if;
  if not v_is_admin then
    if new.assigned_to is distinct from old.assigned_to then
      new.assigned_by := v_uid; new.assigned_at := now();
    else
      new.assigned_by := old.assigned_by; new.assigned_at := old.assigned_at;
    end if;
  end if;
  return new;
end;
$$;
CREATE TRIGGER trg_ci_guard_ownership BEFORE INSERT OR UPDATE OF submitted_by, assigned_to, assigned_by, assigned_at ON ${P(CI)}
  FOR EACH ROW EXECUTE FUNCTION public.ci_guard_ownership();

-- Trusted server code: a SECURITY DEFINER function (owner = the superuser running this fixture) that moves an incident. Inside it
-- current_user is the OWNER, while the JWT claim still says 'authenticated' (the session that called it).
CREATE FUNCTION public.fx_move_ci(p_id uuid, p_sa uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.sa_critical_incidents SET sa_id = p_sa WHERE id = p_id
$$;
REVOKE EXECUTE ON FUNCTION public.fx_move_ci(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fx_move_ci(uuid, uuid) TO authenticated;

-- ===== enforce_inspection_owner_columns (verbatim from 20261006100200_inspection_owner_insert_guard.sql) =====
CREATE FUNCTION public.enforce_inspection_owner_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text] THEN
      RETURN NEW;
    END IF;
    NEW.submitted_at := now();
    IF NEW.review_status = 'pending'
    AND NEW.reviewer_notes IS NULL
    AND NEW.deleted_at IS NULL
    AND NEW.deleted_by IS NULL
    AND (to_jsonb(NEW) ->> 'inspection_ref') IS NULL
    AND (NEW.sa_id IS NULL OR EXISTS (
          SELECT 1 FROM public.employees e
           WHERE e.id = NEW.sa_id
             AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        )) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Only an admin can create an inspection that is already reviewed, trashed, numbered or filed for someone else.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.id                    IS NOT DISTINCT FROM OLD.id
  AND NEW.review_status        IS NOT DISTINCT FROM OLD.review_status
  AND NEW.reviewer_notes       IS NOT DISTINCT FROM OLD.reviewer_notes
  AND NEW.sa_id                IS NOT DISTINCT FROM OLD.sa_id
  AND NEW.submitted_by         IS NOT DISTINCT FROM OLD.submitted_by
  AND NEW.submitted_at         IS NOT DISTINCT FROM OLD.submitted_at
  AND NEW.deleted_at           IS NOT DISTINCT FROM OLD.deleted_at
  AND NEW.deleted_by           IS NOT DISTINCT FROM OLD.deleted_by
  AND NEW.client_submission_id IS NOT DISTINCT FROM OLD.client_submission_id
  AND to_jsonb(NEW) -> 'inspection_ref' IS NOT DISTINCT FROM to_jsonb(OLD) -> 'inspection_ref' THEN
    RETURN NEW;
  END IF;

  IF (SELECT public.is_active_user())
  AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Only an admin can change the review, owner or status of an inspection.'
    USING ERRCODE = '42501';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.enforce_inspection_owner_columns() FROM PUBLIC, anon, authenticated;
${INSP.map(inspFixture).join('\n')}
`

// ---- SQL helpers ---------------------------------------------------------------------------------
const lit = (n) => (n === null ? 'NULL' : `'${id(n)}'`)
const insSql = (t, sa, by) => `INSERT INTO ${P(t)} (sa_id, submitted_by) VALUES (${lit(sa)}, '${id(by)}')`
// ALLOWED: the session writes exactly one row (a silent 0-row result must not pass vacuously).
const allowDml = (who, dml) => `${asAuth(who)}
  DO $t$ DECLARE n int; BEGIN ${dml}; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'expected exactly one row: %', n; END IF; END $t$;
  ${asPostgres}`
// REFUSED: 42501 AND the named layer's message (a grant failure, another layer's text or any other error is not it).
const denyDml = (who, dml, msg) => `${asAuth(who)}
  DO $x$ BEGIN ${dml}; RAISE EXCEPTION '${WANT_DENIED}';
  EXCEPTION WHEN insufficient_privilege THEN IF SQLERRM NOT LIKE '%${msg}%' THEN RAISE; END IF; END $x$;
  ${asPostgres}`
const allow = (t, who, sa, by = who) => allowDml(who, insSql(t, sa, by))
const deny = (t, who, sa, by = who, msg = POLMSG) => denyDml(who, insSql(t, sa, by), msg)
const rows = (t, sa) => `(SELECT count(*) FROM ${P(t)} WHERE sa_id ${sa === null ? 'IS NULL' : `= '${id(sa)}'`})`

const CI_ROW = id(900)
const seedCi = `INSERT INTO ${P(CI)} (id, sa_id, submitted_by, what_text) VALUES ('${CI_ROW}', '${id(EMP)}', '${id(SA)}', 'x');`
const ciSaId = `(SELECT sa_id FROM ${P(CI)} WHERE id = '${CI_ROW}')`
const moveCi = (sa) => `UPDATE ${P(CI)} SET sa_id = '${id(sa)}' WHERE id = '${CI_ROW}'`
const inspRow = (i) => id(910 + i)
const seedInsp = INSP.map((t, i) => `INSERT INTO ${P(t)} (id, sa_id, submitted_by) VALUES ('${inspRow(i)}', '${id(EMP)}', '${id(SA)}');`).join('\n')
const editRemarks = (t, i) => `UPDATE ${P(t)} SET remarks = 'edited' WHERE id = '${inspRow(i)}'`
const repointInsp = (t, i, sa) => `UPDATE ${P(t)} SET sa_id = '${id(sa)}' WHERE id = '${inspRow(i)}'`
const dropInspTriggers = INSP.map((t) => `DROP TRIGGER ${TRG(t)} ON ${P(t)};`).join('\n')

// every table gets the same set of allowed own/linked inserts and cross-SA refusals; the refusing LAYER differs for inspections
const perTable = (fn) => SIX.map(fn).join('\n')
// cross-SA refusals on a CI / accessibility table: always the policy
const ciAccDenies = (t) => [
  deny(t, SA, OTHER_EMP), deny(t, SA_LINKED, OTHER_EMP), deny(t, LINK_OF_OTHER, EMP), deny(t, OTHER_SA, EMP),
  deny(t, SA, EMP, OTHER_SA),                    // forged submitted_by on its own record
  deny(t, SA, OTHER_EMP, OTHER_SA),              // forged submitted_by on another record
  deny(t, INACTIVE_LINKED, EMP),                 // is_active_user still bites
  deny(t, ADMIN, EMP), deny(t, ADMIN, EMP, SA),  // admin-tier login with NO employee record: no admin arm
  deny(t, SUPER_ADMIN, EMP),
  deny(t, ADMIN_SA, EMP),                        // admin + SA files into another SA's record
  deny(t, STRANGER, EMP),
].join('\n')
// an inspection: the trigger fires first (its text) for a cross-SA INSERT by a non-admin, the policy bites where the trigger passes
const inspDenies = (t, msgFor = { cross: TRIG_INS }) => [
  deny(t, SA, OTHER_EMP, SA, msgFor.cross), deny(t, SA_LINKED, OTHER_EMP, SA_LINKED, msgFor.cross),
  deny(t, LINK_OF_OTHER, EMP, LINK_OF_OTHER, msgFor.cross), deny(t, OTHER_SA, EMP, OTHER_SA, msgFor.cross),
  deny(t, STRANGER, EMP, STRANGER, msgFor.cross),
  deny(t, SA, EMP, OTHER_SA),                    // forged submitted_by: the trigger passes, the policy bites
  deny(t, SA, OTHER_EMP, OTHER_SA, msgFor.cross),
  deny(t, INACTIVE_LINKED, EMP),                 // linked, so the trigger passes; is_active_user in the policy bites
].join('\n')

export default {
  fixture,
  payload,
  arms: [
    // ===== fixture faithful ====================================================================================
    {
      name: 'fixture faithful: BEFORE the migration an SA files a CI and an accessibility report into ANOTHER SA\'s record, a non-admin files an _sp inspection with sa_id NULL, and the CI filer re-points sa_id',
      payload: '',
      check: `${allow(CI, SA, OTHER_EMP)} ${allow(ACC, SA, OTHER_EMP)}
        ${assert(`${rows(CI, OTHER_EMP)} = 1 AND ${rows(ACC, OTHER_EMP)} = 1`, 'the cross-SA rows were not written')}
        ${SP_ONLY.map((t) => `${allow(t, SA, null)} ${assert(`${rows(t, null)} = 1`, 'the NULL-sa_id row was not written')}`).join('\n')}
        ${seedCi} ${allowDml(SA, moveCi(OTHER_EMP))}
        ${assert(`${ciSaId} = '${id(OTHER_EMP)}'`, 'the CI filer could not re-point sa_id')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('${CI}', '${ACC}') AND policyname LIKE '%sa insert' AND with_check LIKE '%linked_user_ids%') = 0`, 'the fixture policies already tie sa_id')}
        ${assert(`NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_ci_guard_sa_id')`, 'the fixture already has the sa_id freeze trigger')}`,
      expect: 'pass',
    },

    // ===== allowed ==============================================================================================
    ...SIX.map((t) => ({
      name: `${t}: the SA (primary), a LINKED login, the other record's linked login and an admin-tier SA each file for their OWN record -> admitted`,
      check: `${allow(t, SA, EMP)} ${allow(t, SA_LINKED, EMP)} ${allow(t, LINK_OF_OTHER, OTHER_EMP)} ${allow(t, ADMIN_SA, ADMIN_EMP)}
        ${assert(`${rows(t, EMP)} = 2 AND ${rows(t, OTHER_EMP)} = 1 AND ${rows(t, ADMIN_EMP)} = 1`, 'rows missing')}`,
      expect: 'pass',
    })),
    {
      name: 'service_role and postgres insert for ANY record on all six tables, whoever submitted it (imports, merge, server code bypass the policies)',
      check: `${asService}
        ${SIX.map((t) => `${insSql(t, OTHER_EMP, SA)}; ${insSql(t, EMP, OTHER_SA)};`).join('\n')}
        ${asPostgres}
        ${SIX.map((t) => `${insSql(t, EMP, ADMIN)};`).join('\n')}
        ${SP_ONLY.map((t) => `${insSql(t, null, ADMIN)};`).join('\n')}
        ${SIX.map((t) => assert(`${rows(t, OTHER_EMP)} = 1 AND ${rows(t, EMP)} = 2`, `${t}: service_role / postgres rows missing`)).join('\n')}`,
      expect: 'pass',
    },
    ...INSP.map((t) => ({
      name: `${t}: the admin tier may file for ANOTHER SA (admin with no record, super-admin, admin who is also an SA) -> admitted`,
      check: `${allow(t, ADMIN, EMP)} ${allow(t, SUPER_ADMIN, OTHER_EMP)} ${allow(t, ADMIN_SA, EMP)}
        ${assert(`${rows(t, EMP)} = 2 AND ${rows(t, OTHER_EMP)} = 1`, 'rows missing')}`,
      expect: 'pass',
    })),
    ...SP_ONLY.map((t) => ({
      name: `${t}: the admin tier may file with sa_id NULL (sa_id is nullable on the _sp tables; the super-admin path) -> admitted`,
      check: `${allow(t, ADMIN, null)} ${allow(t, SUPER_ADMIN, null)} ${allow(t, ADMIN_SA, null)}
        ${assert(`${rows(t, null)} = 3`, 'NULL-sa_id rows missing')}`,
      expect: 'pass',
    })),

    // ===== refused ==============================================================================================
    ...[ACC, CI].map((t) => ({
      name: `${t}: cross-SA (primary, linked, other's linked, forged submitted_by, inactive, admin without a record, super-admin, admin-SA, stranger) -> 42501 row-level security, nothing written`,
      check: `${ciAccDenies(t)} ${assert(`(SELECT count(*) FROM ${P(t)}) = 0`, 'a row was written')}`,
      expect: 'pass',
    })),
    ...INSP.map((t) => ({
      name: `${t}: cross-SA INSERT by a non-admin -> 42501 from the TRIGGER (it fires first); forged submitted_by / inactive linked -> 42501 from the POLICY; nothing written`,
      check: `${inspDenies(t)} ${assert(`(SELECT count(*) FROM ${P(t)}) = 0`, 'a row was written')}`,
      expect: 'pass',
    })),
    ...SP_ONLY.map((t) => ({
      name: `${t}: a NON-admin files with sa_id NULL -> 42501 from the POLICY (the trigger admits it: the old hole), also for an SA with a record and an inactive login`,
      check: `${deny(t, SA, null)} ${deny(t, SA_LINKED, null)} ${deny(t, STRANGER, null)} ${deny(t, INACTIVE_LINKED, null)}
        ${assert(`(SELECT count(*) FROM ${P(t)}) = 0`, 'a row was written')}`,
      expect: 'pass',
    })),

    // ===== sa_critical_incidents UPDATE: the sa_id freeze trigger ================================================
    {
      name: 'CI UPDATE: the FILER (and a linked-login filer of the same record is not the filer) re-points sa_id -> 42501 with the trigger\'s own text, row unchanged',
      check: `${seedCi} ${denyDml(SA, moveCi(OTHER_EMP), CI_MSG)}
        ${assert(`${ciSaId} = '${id(EMP)}'`, 'sa_id moved')}`,
      expect: 'pass',
    },
    {
      name: 'CI UPDATE: a non-admin ASSIGNEE (assigned_to set as postgres) re-points sa_id -> 42501 with the trigger\'s own text; the assignee still edits what_text (1 row)',
      check: `${seedCi} UPDATE ${P(CI)} SET assigned_to = '${id(STRANGER)}' WHERE id = '${CI_ROW}';
        ${denyDml(STRANGER, moveCi(OTHER_EMP), CI_MSG)}
        ${allowDml(STRANGER, `UPDATE ${P(CI)} SET what_text = 'by assignee' WHERE id = '${CI_ROW}'`)}
        ${assert(`${ciSaId} = '${id(EMP)}' AND (SELECT what_text FROM ${P(CI)} WHERE id = '${CI_ROW}') = 'by assignee'`, 'assignee state wrong')}`,
      expect: 'pass',
    },
    {
      name: 'CI UPDATE: an admin-tier caller reassigns sa_id (admin, then super-admin) -> admitted',
      check: `${seedCi} ${allowDml(ADMIN, moveCi(OTHER_EMP))}
        ${assert(`${ciSaId} = '${id(OTHER_EMP)}'`, 'admin reassign did not stick')}
        ${allowDml(SUPER_ADMIN, moveCi(ADMIN_EMP))}
        ${assert(`${ciSaId} = '${id(ADMIN_EMP)}'`, 'super-admin reassign did not stick')}`,
      expect: 'pass',
    },
    {
      name: 'CI UPDATE: the filer sets sa_id to its SAME value (an unchanged resend) -> admitted (the guard only objects to a change)',
      check: `${seedCi} ${allowDml(SA, moveCi(EMP))} ${assert(`${ciSaId} = '${id(EMP)}'`, 'sa_id changed')}`,
      expect: 'pass',
    },
    {
      name: 'CI UPDATE: service_role and postgres re-point sa_id -> admitted (current_user is not authenticated)',
      check: `${seedCi}
        ${asService} ${moveCi(OTHER_EMP)}; ${assert(`${ciSaId} = '${id(OTHER_EMP)}'`, 'service_role move did not stick')}
        ${asPostgres} ${moveCi(ADMIN_EMP)}; ${assert(`${ciSaId} = '${id(ADMIN_EMP)}'`, 'postgres move did not stick')}`,
      expect: 'pass',
    },
    {
      name: 'CI UPDATE: a SECURITY DEFINER function owned by postgres moves sa_id while the caller\'s JWT says an SA -> ADMITTED (current_user = the owner); the direct UPDATE by the same SA is refused',
      check: `${seedCi} ${denyDml(SA, moveCi(OTHER_EMP), CI_MSG)}
        ${asAuth(SA)} SELECT public.fx_move_ci('${CI_ROW}', '${id(OTHER_EMP)}'); ${asPostgres}
        ${assert(`${ciSaId} = '${id(OTHER_EMP)}'`, 'the DEFINER move did not stick')}`,
      expect: 'pass',
    },

    // ===== inspection owner UPDATE ================================================================================
    {
      name: 'inspection owner UPDATE: the filer edits remarks on its own record -> admitted on all four tables (1 row each)',
      check: `${seedInsp}
        ${INSP.map((t, i) => allowDml(SA, editRemarks(t, i))).join('\n')}
        ${INSP.map((t, i) => assert(`(SELECT remarks FROM ${P(t)} WHERE id = '${inspRow(i)}') = 'edited'`, `${t}: edit did not stick`)).join('\n')}`,
      expect: 'pass',
    },
    {
      name: 'inspection owner UPDATE: the filer re-points sa_id to another SA -> 42501 from the TRIGGER on all four tables, row unchanged',
      check: `${seedInsp}
        ${INSP.map((t, i) => denyDml(SA, repointInsp(t, i, OTHER_EMP), TRIG_UPD)).join('\n')}
        ${INSP.map((t, i) => assert(`(SELECT sa_id FROM ${P(t)} WHERE id = '${inspRow(i)}') = '${id(EMP)}'`, `${t}: sa_id moved`)).join('\n')}`,
      expect: 'pass',
    },
    {
      name: 'inspection owner UPDATE: LINK REMOVED (as postgres) then the filer edits remarks -> 42501 from the POLICY WITH CHECK on all four tables (the trigger passes: no protected column changed)',
      check: `${seedInsp}
        UPDATE public.employees SET user_id = NULL, linked_user_ids = ARRAY[]::uuid[] WHERE id = '${id(EMP)}';
        ${INSP.map((t, i) => denyDml(SA, editRemarks(t, i), POLMSG)).join('\n')}
        ${INSP.map((t, i) => assert(`(SELECT remarks FROM ${P(t)} WHERE id = '${inspRow(i)}') IS NULL`, `${t}: the edit stuck`)).join('\n')}`,
      expect: 'pass',
    },
    {
      name: 'inspection UPDATE: an admin-tier caller re-points sa_id (admin update policy + trigger admin arm) -> admitted',
      check: `${seedInsp}
        ${INSP.map((t, i) => allowDml(ADMIN, repointInsp(t, i, OTHER_EMP))).join('\n')}
        ${INSP.map((t, i) => assert(`(SELECT sa_id FROM ${P(t)} WHERE id = '${inspRow(i)}') = '${id(OTHER_EMP)}'`, `${t}: admin move did not stick`)).join('\n')}`,
      expect: 'pass',
    },

    // ===== ISOLATED CONTROLS: which layer bites ===================================================================
    // (a) policy-only world: the trigger is dropped in `setup`, so only the new policies can refuse.
    {
      name: 'ISOLATED policy-only (enforce trigger dropped): cross-SA inspection INSERT is still refused, by the POLICY message',
      setup: dropInspTriggers, payload: policyOnly,
      check: INSP.map((t) => `${deny(t, SA, OTHER_EMP)} ${deny(t, LINK_OF_OTHER, EMP)} ${deny(t, STRANGER, EMP)}`).join('\n'),
      expect: 'pass',
    },
    {
      name: 'ISOLATED policy-only (enforce trigger dropped): a non-admin NULL-sa_id _sp filing is refused by the POLICY; the admin tier is still admitted',
      setup: dropInspTriggers, payload: policyOnly,
      check: SP_ONLY.map((t) => `${deny(t, SA, null)} ${allow(t, ADMIN, null)} ${allow(t, SUPER_ADMIN, null)}`).join('\n'),
      expect: 'pass',
    },
    {
      name: 'CONTROL: policy-only world + the inspection tie removed -> the cross-SA inspection deny arm goes red',
      setup: dropInspTriggers, payload: noInspTie,
      check: INSP.map((t) => deny(t, SA, OTHER_EMP)).join('\n'),
      expectError: WANT_DENIED,
    },
    {
      name: 'CONTROL: policy-only world + the inspection tie removed -> the non-admin NULL _sp deny arm goes red',
      setup: dropInspTriggers, payload: noInspTie,
      check: SP_ONLY.map((t) => deny(t, SA, null)).join('\n'),
      expectError: WANT_DENIED,
    },
    // (b) trigger-only world: the inspection policies are NOT rewritten (old text), so only the trigger can refuse.
    {
      name: 'ISOLATED trigger-only (old inspection policies): cross-SA INSERT is still refused, by the TRIGGER message',
      payload: noInspPolicies,
      check: INSP.map((t) => `${deny(t, SA, OTHER_EMP, SA, TRIG_INS)} ${deny(t, LINK_OF_OTHER, EMP, LINK_OF_OTHER, TRIG_INS)}`).join('\n'),
      expect: 'pass',
    },
    {
      name: 'ISOLATED trigger-only (old inspection policies): a non-admin NULL-sa_id _sp filing is ADMITTED (documents the old hole), and the old policy text has no tie',
      payload: noInspPolicies,
      check: `${SP_ONLY.map((t) => `${allow(t, SA, null)} ${assert(`${rows(t, null)} = 1`, 'NULL row missing')}`).join('\n')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE tablename LIKE 'sa_inspections%' AND policyname LIKE '%sa insert' AND with_check LIKE '%linked_user_ids%') = 0`, 'an inspection policy already ties sa_id')}`,
      expect: 'pass',
    },
    {
      name: 'CONTROL: trigger-only world + the trigger dropped too -> the cross-SA inspection deny arm goes red (the trigger is the layer that bit)',
      setup: dropInspTriggers, payload: noInspPolicies,
      check: INSP.map((t) => deny(t, SA, OTHER_EMP, SA, TRIG_INS)).join('\n'),
      expectError: WANT_DENIED,
    },
    // (c) CI / accessibility policies
    ...[ACC, CI].flatMap((t) => [
      { name: `CONTROL: the sa_id conjunct removed from the ${t} policy -> the cross-SA deny arm goes red`, payload: noTieCiAcc, check: deny(t, SA, OTHER_EMP), expectError: WANT_DENIED },
      { name: `CONTROL: the linked-login arm removed from the ${t} policy -> the linked allow arm goes red`, payload: noLinkedCiAcc, check: allow(t, SA_LINKED, EMP), expectError: POLMSG },
      { name: `CONTROL: the is_active_user() conjunct removed from the ${t} policy -> the inactive deny arm goes red`, payload: noActiveCiAcc, check: deny(t, INACTIVE_LINKED, EMP), expectError: WANT_DENIED },
    ]),
    // (d) inspection policies, trigger present (so these prove the POLICY's own conjuncts)
    {
      name: 'CONTROL: the inspection tie removed (trigger present) -> the "link removed then edit" owner-UPDATE arm goes red (the policy is the only layer there)',
      payload: noInspTie,
      check: `${seedInsp}
        UPDATE public.employees SET user_id = NULL, linked_user_ids = ARRAY[]::uuid[] WHERE id = '${id(EMP)}';
        ${INSP.map((t, i) => denyDml(SA, editRemarks(t, i), POLMSG)).join('\n')}`,
      expectError: WANT_DENIED,
    },
    {
      name: 'CONTROL: the inspection admin-tier arm removed -> the admin-for-another-SA allow arm goes red',
      payload: noInspAdminArm,
      check: allow(INSP[0], ADMIN, EMP),
      expectError: POLMSG,
    },
    {
      name: 'CONTROL: the inspection admin-tier arm removed -> the admin NULL-sa_id _sp allow arm goes red',
      payload: noInspAdminArm,
      check: allow(SP_ONLY[0], SUPER_ADMIN, null),
      expectError: POLMSG,
    },
    {
      name: 'CONTROL: the inspection is_active_user() conjunct removed -> the inactive-linked deny arm goes red',
      payload: noInspActive,
      check: deny(INSP[1], INACTIVE_LINKED, EMP),
      expectError: WANT_DENIED,
    },
    // (e) the CI trigger
    {
      name: 'CONTROL: the CI trigger treats every caller as admin (admin check forced true) -> the filer re-point deny arm goes red',
      payload: ciEveryoneAdmin,
      check: `${seedCi} ${denyDml(SA, moveCi(OTHER_EMP), CI_MSG)}`,
      expectError: WANT_DENIED,
    },
    {
      name: 'CONTROL: the CI trigger\'s admin exemption removed (it refuses admins too) -> the admin reassign allow arm goes red',
      payload: noCiAdminCheck,
      check: `${seedCi} ${allowDml(ADMIN, moveCi(OTHER_EMP))}`,
      expectError: CI_MSG,
    },
    {
      name: 'CONTROL: the CI trigger always checks (current_user branch removed) -> the service_role re-point arm goes red',
      payload: ciAlwaysCheck,
      check: `${seedCi} ${asService} ${moveCi(OTHER_EMP)}; ${asPostgres}`,
      expectError: CI_MSG,
    },
    {
      name: 'CONTROL: the CI trigger always checks (current_user branch removed) -> the SECURITY DEFINER arm goes red',
      payload: ciAlwaysCheck,
      check: `${seedCi} ${asAuth(SA)} SELECT public.fx_move_ci('${CI_ROW}', '${id(OTHER_EMP)}'); ${asPostgres}`,
      expectError: CI_MSG,
    },
    {
      name: 'CONTROL: the CI trigger branches on the JWT role claim instead of current_user -> the SECURITY DEFINER arm goes red (Codex P3)',
      payload: ciJwtBranch,
      check: `${seedCi} ${asAuth(SA)} SELECT public.fx_move_ci('${CI_ROW}', '${id(OTHER_EMP)}'); ${asPostgres}`,
      expectError: CI_MSG,
    },
    {
      name: 'the JWT-claim branch still refuses the direct UPDATE (so the DEFINER control above differs only in the branch)',
      payload: ciJwtBranch,
      check: `${seedCi} ${denyDml(SA, moveCi(OTHER_EMP), CI_MSG)}`,
      expect: 'pass',
    },

    // ===== catalog ==============================================================================================
    {
      name: 'catalog: exactly one INSERT policy per table, each FOR INSERT TO authenticated with a comment; four "owner update" policies; the sa_id freeze trigger; authenticated grants unchanged; the guard function is closed',
      check: `${SIX.map((t) => `${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = '${t}' AND cmd IN ('INSERT', 'ALL')) = 1`, `${t}: INSERT policy count`)}
          ${assert(`(SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = '${t}' AND cmd = 'INSERT' AND roles = '{authenticated}' AND permissive = 'PERMISSIVE' AND with_check LIKE '%linked_user_ids%') = 1`, `${t}: sa insert policy wrong`)}
          ${assert(`(SELECT array_agg(DISTINCT x.privilege_type::text ORDER BY x.privilege_type::text) FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                    WHERE c.oid = '${P(t)}'::regclass AND x.grantee = 'authenticated'::regrole::oid) = ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE']`, `${t}: authenticated grants changed`)}`).join('\n')}
        ${INSP.map((t) => assert(`obj_description((SELECT p.oid FROM pg_policy p WHERE p.polrelid = '${P(t)}'::regclass AND p.polname = '${t}: sa insert'), 'pg_policy') IS NOT NULL
          AND obj_description((SELECT p.oid FROM pg_policy p WHERE p.polrelid = '${P(t)}'::regclass AND p.polname = '${t}: owner update'), 'pg_policy') IS NOT NULL
          AND (SELECT count(*) FROM pg_policies WHERE tablename = '${t}') = 4`, `${t}: comments or policy count`)).join('\n')}
        ${assert(`(SELECT count(*) FROM pg_policies WHERE tablename = '${CI}') = 3 AND (SELECT count(*) FROM pg_policies WHERE tablename = '${ACC}') = 3`, 'CI / accessibility policy count changed')}
        ${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_ci_guard_sa_id' AND tgrelid = '${P(CI)}'::regclass AND tgenabled = 'O') AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_ci_guard_ownership' AND tgrelid = '${P(CI)}'::regclass)`, 'CI triggers')}
        ${assert(`NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.ci_guard_sa_id()'::regprocedure) AND NOT has_function_privilege('authenticated', 'public.ci_guard_sa_id()', 'EXECUTE')`, 'guard function not closed')}`,
      expect: 'pass',
    },
    // ===== postcondition bites ===================================================================================
    ...[
      ['a second permissive INSERT policy exists on sa_critical_incidents', `CREATE POLICY "extra" ON ${P(CI)} FOR INSERT TO authenticated WITH CHECK (true);`, 1, `expected exactly one INSERT policy on ${CI}, found 2`],
      ['an ALL policy exists next to the CI one', `CREATE POLICY "extra" ON ${P(CI)} FOR ALL TO authenticated USING (true) WITH CHECK (true);`, 1, `expected exactly one INSERT policy on ${CI}, found 2`],
      ['a second permissive INSERT policy exists on sa_accessibility_reports', `CREATE POLICY "extra" ON ${P(ACC)} FOR INSERT TO authenticated WITH CHECK (true);`, 1, `expected exactly one INSERT policy on ${ACC}, found 2`],
      ['a second permissive INSERT policy exists on sa_inspections_planet_sports_sp', `CREATE POLICY "extra" ON ${P(INSP[3])} FOR INSERT TO authenticated WITH CHECK (true);`, 1, `expected exactly one INSERT policy on ${INSP[3]}, found 2`],
      ['the CI policy text is the OLD one', `DROP POLICY "${CI}: sa insert" ON ${P(CI)}; CREATE POLICY "${CI}: sa insert" ON ${P(CI)} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));`, 3, `"${CI}: sa insert" does not tie sa_id to the caller's own / linked employee record`],
      ['the accessibility policy text is the OLD one', `DROP POLICY "accessibility: sa insert" ON ${P(ACC)}; CREATE POLICY "accessibility: sa insert" ON ${P(ACC)} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));`, 3, `"accessibility: sa insert" does not tie sa_id to the caller's own / linked employee record`],
      ['the CI policy is dropped', `DROP POLICY "${CI}: sa insert" ON ${P(CI)};`, 2, `expected exactly one INSERT policy on ${CI}, found 0`],
      ['the CI policy is not TO authenticated', `ALTER POLICY "${CI}: sa insert" ON ${P(CI)} TO public;`, 1, `policy "${CI}: sa insert" missing, not FOR INSERT, or not TO authenticated`],
      ['an inspection INSERT policy ties sa_id with an UNCORRELATED EXISTS (keeps every keyword)',
        `DROP POLICY "${INSP[0]}: sa insert" ON ${P(INSP[0])}; CREATE POLICY "${INSP[0]}: sa insert" ON ${P(INSP[0])} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND (EXISTS (SELECT 1 FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)) OR (SELECT public.is_admin_tier())));`,
        1, `"${INSP[0]}: sa insert" does not tie sa_id to the caller's own / linked record with the admin-tier arm`],
      ['an inspection INSERT policy lost its admin-tier arm',
        `DROP POLICY "${INSP[2]}: sa insert" ON ${P(INSP[2])}; CREATE POLICY "${INSP[2]}: sa insert" ON ${P(INSP[2])} FOR INSERT TO authenticated WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND sa_id IN (SELECT e.id FROM public.employees e WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));`,
        1, `"${INSP[2]}: sa insert" does not tie sa_id to the caller's own / linked record with the admin-tier arm`],
      ['an inspection "owner update" WITH CHECK lost its tie',
        `ALTER POLICY "${INSP[1]}: owner update" ON ${P(INSP[1])} WITH CHECK ((SELECT is_active_user()) AND submitted_by = (SELECT auth.uid()) AND deleted_at IS NULL);`,
        1, `"${INSP[1]}: owner update" does not tie sa_id to the caller's own / linked record with the admin-tier arm`],
      ['an inspection "owner update" policy is dropped', `DROP POLICY "${INSP[3]}: owner update" ON ${P(INSP[3])};`, 1, `${INSP[3]}: expected the "sa insert" and "owner update" policies TO authenticated, found 1`],
      ['trg_ci_guard_sa_id is dropped', `DROP TRIGGER trg_ci_guard_sa_id ON ${P(CI)};`, 1, 'trigger trg_ci_guard_sa_id missing, not firing for ordinary sessions'],
      ['trg_ci_guard_sa_id is replica-only (never fires for a PostgREST session)', `ALTER TABLE ${P(CI)} ENABLE REPLICA TRIGGER trg_ci_guard_sa_id;`, 1, 'trigger trg_ci_guard_sa_id missing, not firing for ordinary sessions'],
      ['trg_ci_guard_sa_id is disabled', `ALTER TABLE ${P(CI)} DISABLE TRIGGER trg_ci_guard_sa_id;`, 1, 'trigger trg_ci_guard_sa_id missing, not firing for ordinary sessions'],
      ['trg_ci_guard_sa_id fires on any UPDATE (no OF sa_id)', `DROP TRIGGER trg_ci_guard_sa_id ON ${P(CI)}; CREATE TRIGGER trg_ci_guard_sa_id BEFORE UPDATE ON ${P(CI)} FOR EACH ROW EXECUTE FUNCTION public.ci_guard_sa_id();`, 1, 'trigger trg_ci_guard_sa_id missing, not firing for ordinary sessions'],
      ['an inspection enforce trigger is dropped', `DROP TRIGGER ${TRG(INSP[0])} ON ${P(INSP[0])};`, 1, `${INSP[0]}: the enforce_inspection_owner_columns trigger is missing`],
      ['an inspection enforce trigger is replica-only', `ALTER TABLE ${P(INSP[1])} ENABLE REPLICA TRIGGER ${TRG(INSP[1])};`, 1, `${INSP[1]}: the enforce_inspection_owner_columns trigger is missing`],
      ['an inspection enforce trigger is rebound as BEFORE INSERT only (no UPDATE)',
        `DROP TRIGGER ${TRG(INSP[2])} ON ${P(INSP[2])}; CREATE TRIGGER ${TRG(INSP[2])} BEFORE INSERT ON ${P(INSP[2])} FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();`,
        1, `${INSP[2]}: the enforce_inspection_owner_columns trigger is missing`],
      ['an inspection enforce trigger is rebound as AFTER INSERT OR UPDATE',
        `DROP TRIGGER ${TRG(INSP[3])} ON ${P(INSP[3])}; CREATE TRIGGER ${TRG(INSP[3])} AFTER INSERT OR UPDATE ON ${P(INSP[3])} FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();`,
        1, `${INSP[3]}: the enforce_inspection_owner_columns trigger is missing`],
      ['ci_guard_sa_id is SECURITY DEFINER', 'ALTER FUNCTION public.ci_guard_sa_id() SECURITY DEFINER;', 1, 'ci_guard_sa_id() must be SECURITY INVOKER'],
      ['ci_guard_sa_id is executable by authenticated', 'GRANT EXECUTE ON FUNCTION public.ci_guard_sa_id() TO authenticated;', 1, 'ci_guard_sa_id() is executable by anon / authenticated'],
    ].map(([what, perturb, n, want]) => ({
      name: `postcondition bites: ${what} -> re-running the migration's final DO block fails`,
      inject: perturb,
      check: post,
      expectError: `postcondition failed (${n} problem(s)): ${want}`,
    })),
    { name: 'the migration\'s postcondition passes on the shipped state', check: post, expect: 'pass' },

    // ===== idempotent ===========================================================================================
    {
      name: 'idempotent: the payload run twice leaves ONE insert policy per table, ONE freeze trigger, and the refusals / admissions still work',
      payload: `${payload}\n${payload}`,
      check: `${SIX.map((t) => assert(`(SELECT count(*) FROM pg_policies WHERE tablename = '${t}' AND cmd = 'INSERT') = 1`, `${t}: one insert policy expected after two runs`)).join('\n')}
        ${INSP.map((t) => assert(`(SELECT count(*) FROM pg_policies WHERE tablename = '${t}' AND cmd = 'UPDATE' AND policyname = '${t}: owner update') = 1`, `${t}: one owner update policy expected`)).join('\n')}
        ${assert(`(SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_ci_guard_sa_id') = 1`, 'one freeze trigger expected')}
        ${deny(CI, SA, OTHER_EMP)} ${allow(CI, SA, EMP)} ${deny(ACC, SA, OTHER_EMP)} ${allow(ACC, SA, EMP)}
        ${deny(INSP[1], SA, null)} ${allow(INSP[1], ADMIN, null)} ${deny(INSP[0], SA, OTHER_EMP, SA, TRIG_INS)}
        ${seedCi} ${denyDml(SA, moveCi(OTHER_EMP), CI_MSG)}`,
      expect: 'pass',
    },
  ],
}
