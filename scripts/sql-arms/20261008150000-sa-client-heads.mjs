// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the head-SA migration. Spec: docs/superpowers/specs/2026-10-08-head-sa-design.md
//
// The fixture is the PRE-migration world. The policies and functions it restates are pasted
// VERBATIM from the LATEST migration that defines each (so a later change is caught by re-pasting):
//   sa_supervised_client_ids ........ 20260604145000_rls_fix_detachments_sa_update_recursion.sql
//   branch_guard_slots_* / guard_slot_history_* ... 20260910000000_capture_prod_rls_six_tables.sql (lines 265-422)
//   sa_save_duty_shift .............. 20260604140001_rls_p0_is_active_user_and_rpc_guards.sql (lines 135-184)
//   sa_soundoffs SELECT + the four inspection SELECT policies .... 20261002090000_sa_payroll_own_or_admin_rls.sql (lines 58-115)
//   sa_soundoffs UPDATE + DELETE .... 20260427030000_sa_soundoffs_update_delete_policies.sql (lines 9-25)
//   inspection "owner update" x4 .... 20261005100100_inspection_owner_update.sql (lines 9-31)
// These prove the policies AS CAPTURED; they do not watch the source migrations.
import fs from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const I = {
  PS: id(1), MC: id(2),
  ADMIN: id(101), HEAD_USER: id(102), PEER_USER: id(103), HEAD_LINKED: id(104), NOBODY_SA: id(105),
  HEAD: id(201), PEER: id(202), NOBODY: id(203), GUARD_EMP: id(204),
  P1: id(301), P2: id(302), M1: id(401),
}
const asUser = (uid) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${uid}"}', false);`
const asAnon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '', false);`
const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`
const grantHead = (emp = I.HEAD, client = I.PS) =>
  asPostgres + `INSERT INTO public.sa_client_heads (employee_id, client_id) VALUES ('${emp}', '${client}');`

// PRE-migration world.
const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users (id) VALUES ('${I.ADMIN}'), ('${I.HEAD_USER}'), ('${I.PEER_USER}'), ('${I.HEAD_LINKED}'), ('${I.NOBODY_SA}');
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
CREATE TABLE public.clients (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.employees (id uuid PRIMARY KEY, full_name text, user_id uuid,
  linked_user_ids uuid[] NOT NULL DEFAULT '{}', employee_type text, status text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid REFERENCES public.clients(id),
  duty_ds_start time, duty_ds_end time, duty_ns_start time, duty_ns_end time);
CREATE TABLE public.detachment_supervisors (detachment_id uuid NOT NULL REFERENCES public.detachments(id),
  employee_id uuid NOT NULL REFERENCES public.employees(id), position text, UNIQUE (detachment_id, employee_id));
CREATE TABLE public.branch_guard_slots (detachment_id uuid NOT NULL, slot_number int NOT NULL, guard_name text,
  employee_id uuid, PRIMARY KEY (detachment_id, slot_number));
CREATE TABLE public.guard_slot_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), detachment_id uuid NOT NULL,
  slot_number int, action text);
CREATE TABLE public.sa_soundoffs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sa_id uuid, submitted_by uuid, status text);

CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active') $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;

-- verbatim: 20260604145000
create or replace function public.sa_supervised_client_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select distinct asg_d.client_id
  from detachment_supervisors ds
  join employees e      on e.id = ds.employee_id
  join detachments asg_d on asg_d.id = ds.detachment_id
  where ds.position = 'Security Assistant'
    and ((select auth.uid()) = e.user_id or (select auth.uid()) = any(e.linked_user_ids))
    and asg_d.client_id is not null;
$$;

revoke execute on function public.sa_supervised_client_ids() from public, anon;
grant  execute on function public.sa_supervised_client_ids() to authenticated;

ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "detachments: read" ON public.detachments FOR SELECT TO authenticated USING ((SELECT public.is_active_user()));
-- as altered by 20260604145000
CREATE POLICY "detachments: sa_update" ON public.detachments FOR UPDATE TO authenticated
  USING ((select public.is_active_user()) and detachments.client_id in (select public.sa_supervised_client_ids()))
  WITH CHECK ((select public.is_active_user()) and detachments.client_id in (select public.sa_supervised_client_ids()));

-- verbatim: 20260910000000 lines 265-422
alter table public.branch_guard_slots enable row level security;

drop policy if exists branch_guard_slots_read on public.branch_guard_slots;
create policy branch_guard_slots_read on public.branch_guard_slots
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists branch_guard_slots_admin_insert on public.branch_guard_slots;
create policy branch_guard_slots_admin_insert on public.branch_guard_slots
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_admin_update on public.branch_guard_slots;
create policy branch_guard_slots_admin_update on public.branch_guard_slots
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_admin_delete on public.branch_guard_slots;
create policy branch_guard_slots_admin_delete on public.branch_guard_slots
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists branch_guard_slots_sa_insert on public.branch_guard_slots;
create policy branch_guard_slots_sa_insert on public.branch_guard_slots
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

drop policy if exists branch_guard_slots_sa_update on public.branch_guard_slots;
create policy branch_guard_slots_sa_update on public.branch_guard_slots
  for update to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  )
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

drop policy if exists branch_guard_slots_sa_delete on public.branch_guard_slots;
create policy branch_guard_slots_sa_delete on public.branch_guard_slots
  for delete to authenticated
  using (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = branch_guard_slots.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

-- ---------------------------------------------------------------------------
-- guard_slot_history — append-only audit trail: read for any active user,
-- insert for admin OR the same-client Security Assistant.
-- 🚨 Production has NO update and NO delete policy here. That is reproduced
-- exactly: an authenticated UPDATE or DELETE affects zero rows and raises
-- nothing. Do not "fix" it in this migration.
-- ---------------------------------------------------------------------------
alter table public.guard_slot_history enable row level security;

drop policy if exists "Authenticated users can read guard slot history" on public.guard_slot_history;
create policy "Authenticated users can read guard slot history" on public.guard_slot_history
  for select to authenticated
  using ((select is_active_user()) and true);

drop policy if exists "Admins can insert guard slot history" on public.guard_slot_history;
create policy "Admins can insert guard slot history" on public.guard_slot_history
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1 from public.profiles
      where profiles.id = (select auth.uid())
        and 'admin' = any (profiles.roles)
    )
  );

drop policy if exists guard_slot_history_sa_insert on public.guard_slot_history;
create policy guard_slot_history_sa_insert on public.guard_slot_history
  for insert to authenticated
  with check (
    (select is_active_user())
    and exists (
      select 1
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      join public.detachments asg_d on asg_d.id = ds.detachment_id
      join public.detachments tgt_d on tgt_d.id = guard_slot_history.detachment_id
      where ds."position" = 'Security Assistant'
        and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
        and asg_d.client_id = tgt_d.client_id
    )
  );

-- verbatim: 20260604140001 lines 135-184
create or replace function public.sa_save_duty_shift(p_detachment_id uuid, p_shift text, p_start time without time zone, p_end time without time zone)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  is_admin boolean;
  in_scope boolean;
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;

  IF p_shift NOT IN ('ds', 'ns') THEN
    RAISE EXCEPTION 'shift must be ds or ns';
  END IF;

  SELECT 'admin' = ANY(COALESCE(roles, ARRAY[]::text[]))
    INTO is_admin
  FROM public.profiles WHERE id = auth.uid();

  IF NOT COALESCE(is_admin, false) THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = p_detachment_id
      WHERE ds.position = 'Security Assistant'
        AND ( e.user_id = auth.uid()
              OR auth.uid() = ANY(e.linked_user_ids) )
        AND asg_d.client_id = tgt_d.client_id
    ) INTO in_scope;
    IF NOT in_scope THEN
      RAISE EXCEPTION 'Forbidden: this detachment is not in your scope.';
    END IF;
  END IF;

  IF p_shift = 'ds' THEN
    UPDATE public.detachments
       SET duty_ds_start = p_start, duty_ds_end = p_end
     WHERE id = p_detachment_id;
  ELSE
    UPDATE public.detachments
       SET duty_ns_start = p_start, duty_ns_end = p_end
     WHERE id = p_detachment_id;
  END IF;
end;
$function$;
GRANT EXECUTE ON FUNCTION public.sa_save_duty_shift(uuid, text, time, time) TO authenticated;

-- Peer submissions: the REAL policies, pasted verbatim, so a future change to them is caught here.
CREATE TABLE public.sa_inspections_sp  (id uuid PRIMARY KEY, store_id uuid, sa_id uuid, submitted_by uuid, note text, deleted_at timestamptz);
CREATE TABLE public.sa_inspections_det (id uuid PRIMARY KEY, detachment_id uuid, sa_id uuid, submitted_by uuid, note text, deleted_at timestamptz);
CREATE TABLE public.sa_inspections_planet_sports_sp  (LIKE public.sa_inspections_sp);
CREATE TABLE public.sa_inspections_planet_sports_det (LIKE public.sa_inspections_det);
ALTER TABLE public.sa_inspections_planet_sports_sp ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_inspections_planet_sports_det ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_soundoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_inspections_sp ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sa_inspections_det ENABLE ROW LEVEL SECURITY;
-- verbatim: 20261002090000 lines 58-115 (sa_soundoffs SELECT + the four inspection SELECT policies)
DROP POLICY IF EXISTS "sa_soundoffs: read own or admin" ON public.sa_soundoffs;
CREATE POLICY "sa_soundoffs: read own or admin" ON public.sa_soundoffs
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_sp: read own or higher" ON public.sa_inspections_sp;
CREATE POLICY "sa_inspections_sp: read own or higher" ON public.sa_inspections_sp
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_det: read own or higher" ON public.sa_inspections_det;
CREATE POLICY "sa_inspections_det: read own or higher" ON public.sa_inspections_det
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp;
CREATE POLICY "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp
  FOR SELECT TO public
  USING (
    submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e
                 WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det;
CREATE POLICY "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det
  FOR SELECT TO public
  USING (
    submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e
                 WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
  );
-- verbatim: 20260427030000 lines 9-25 (sa_soundoffs UPDATE + DELETE)
CREATE POLICY "sa_soundoffs: submitter or admin update"
  ON public.sa_soundoffs FOR UPDATE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  )
  WITH CHECK (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );

CREATE POLICY "sa_soundoffs: submitter or admin delete"
  ON public.sa_soundoffs FOR DELETE TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );
-- verbatim: 20261005100100 lines 9-31 (the four inspection "owner update" policies).
-- No DELETE policy exists on any of the four inspection tables on this base (grep'd).
drop policy if exists "sa_inspections_sp: owner update" on public.sa_inspections_sp;
create policy "sa_inspections_sp: owner update" on public.sa_inspections_sp
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_det: owner update" on public.sa_inspections_det;
create policy "sa_inspections_det: owner update" on public.sa_inspections_det
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_planet_sports_sp: owner update" on public.sa_inspections_planet_sports_sp;
create policy "sa_inspections_planet_sports_sp: owner update" on public.sa_inspections_planet_sports_sp
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_planet_sports_det: owner update" on public.sa_inspections_planet_sports_det;
create policy "sa_inspections_planet_sports_det: owner update" on public.sa_inspections_planet_sports_det
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

GRANT SELECT, UPDATE ON public.detachments TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.branch_guard_slots TO authenticated;
GRANT SELECT, INSERT ON public.guard_slot_history TO authenticated;
GRANT SELECT, UPDATE, DELETE ON public.sa_soundoffs, public.sa_inspections_sp, public.sa_inspections_det,
  public.sa_inspections_planet_sports_sp, public.sa_inspections_planet_sports_det TO authenticated;
GRANT SELECT ON public.profiles, public.clients, public.employees, public.detachment_supervisors TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

INSERT INTO public.clients VALUES ('${I.PS}', 'Planet Sports'), ('${I.MC}', 'McDonalds');
INSERT INTO public.profiles (id, roles, status) VALUES
  ('${I.ADMIN}', '{admin}', 'active'), ('${I.HEAD_USER}', '{guard,supervisor,sa}', 'active'),
  ('${I.PEER_USER}', '{guard,supervisor,sa}', 'active'), ('${I.HEAD_LINKED}', '{guard,supervisor,sa}', 'active'),
  ('${I.NOBODY_SA}', '{guard,supervisor,sa}', 'active');
INSERT INTO public.employees (id, full_name, user_id, linked_user_ids, employee_type, status) VALUES
  ('${I.HEAD}',   'Head SA',   '${I.HEAD_USER}', ARRAY['${I.HEAD_LINKED}']::uuid[], 'sa', 'on_duty'),
  ('${I.PEER}',   'Peer SA',   '${I.PEER_USER}', '{}', 'sa', 'on_duty'),
  ('${I.NOBODY}', 'Nobody SA', '${I.NOBODY_SA}', '{}', 'sa', 'on_duty'),
  ('${I.GUARD_EMP}', 'A Guard', NULL, '{}', 'guard', 'on_duty');
INSERT INTO public.detachments (id, name, client_id) VALUES
  ('${I.P1}', 'PS One (peer)', '${I.PS}'), ('${I.P2}', 'PS Two (peer)', '${I.PS}'), ('${I.M1}', 'MC One', '${I.MC}');
-- HEAD has NO ordinary assignment anywhere; PEER owns P1, P2.
INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
  ('${I.P1}', '${I.PEER}', 'Security Assistant'), ('${I.P2}', '${I.PEER}', 'Security Assistant');
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status) VALUES ('${id(901)}', '${I.PEER}', '${I.PEER_USER}', 'on_duty');
INSERT INTO public.sa_inspections_sp  (id, store_id, sa_id, submitted_by, note) VALUES ('${id(902)}', '${I.P1}', '${I.PEER}', '${I.PEER_USER}', 'x');
INSERT INTO public.sa_inspections_det (id, detachment_id, sa_id, submitted_by, note) VALUES ('${id(903)}', '${I.P1}', '${I.PEER}', '${I.PEER_USER}', 'x');
INSERT INTO public.sa_inspections_planet_sports_sp  (id, store_id, sa_id, submitted_by, note) VALUES ('${id(904)}', '${I.P1}', '${I.PEER}', '${I.PEER_USER}', 'x');
INSERT INTO public.sa_inspections_planet_sports_det (id, detachment_id, sa_id, submitted_by, note) VALUES ('${id(905)}', '${I.P1}', '${I.PEER}', '${I.PEER_USER}', 'x');
`
const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '', false);`
// UPDATE/DELETE of a row → assert the affected-row count (RLS denies silently, with 0 rows).
const rows = (sql, n, label) => `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> ${n} THEN RAISE EXCEPTION '${label}: % rows, expected ${n}', c; END IF; END $t$;`

// s1 holds the advisory lock (inside the RPC's transaction) until s2 is seen
// BLOCKED on it; only then commits. If s2 never blocks, the race did not happen.
// (Copied from scripts/sql-arms/20261003100000-sa-payroll-submit-fingerprint.mjs.)
const WAIT_FOR_S2 = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`

// Admin-tier profiles WITHOUT the injected 'admin' bit, plus a guard-only one (ids 152-154).
const tierProfiles = `INSERT INTO auth.users (id) VALUES ('${id(152)}'), ('${id(153)}'), ('${id(154)}');
  INSERT INTO public.profiles (id, roles, status) VALUES
    ('${id(152)}', '{super_admin}', 'active'), ('${id(153)}', '{department_manager}', 'active'), ('${id(154)}', '{guard}', 'active');`

const payload = fs.readFileSync('supabase/migrations/20261008150000_sa_client_heads.sql', 'utf8')

const slotInsert = (det) => `INSERT INTO public.branch_guard_slots (detachment_id, slot_number, guard_name) VALUES ('${det}', 1, 'X');`
const histInsert = (det) => `INSERT INTO public.guard_slot_history (detachment_id, slot_number, action) VALUES ('${det}', 1, 'assign');`
const updateDet = (det) => `DO $t$ DECLARE n int; BEGIN
  UPDATE public.detachments SET name = name WHERE id = '${det}'; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'detachment update hit % rows', n; END IF; END $t$;`

export default {
  fixture,
  payload,
  arms: [
    // ── table + helper ──
    { name: 'inert: empty table → head user gets no clients', check: asUser(I.HEAD_USER) + `DO $t$ BEGIN
        IF EXISTS (SELECT 1 FROM public.sa_head_client_ids()) THEN RAISE EXCEPTION 'expected none'; END IF; END $t$;`, expect: 'pass' },
    { name: 'grant → helper returns PS for primary and linked login', check: grantHead() + asUser(I.HEAD_USER) + `DO $t$ BEGIN
        IF NOT ('${I.PS}' IN (SELECT public.sa_head_client_ids())) THEN RAISE EXCEPTION 'primary'; END IF; END $t$;`
        + asUser(I.HEAD_LINKED) + `DO $t$ BEGIN
        IF NOT ('${I.PS}' IN (SELECT public.sa_head_client_ids())) THEN RAISE EXCEPTION 'linked'; END IF; END $t$;`, expect: 'pass' },
    { name: 'ineffective: employee resigned → nothing', check: grantHead() + `UPDATE public.employees SET status = 'resigned' WHERE id = '${I.HEAD}';`
        + asUser(I.HEAD_USER) + `DO $t$ BEGIN IF EXISTS (SELECT 1 FROM public.sa_head_client_ids()) THEN RAISE EXCEPTION 'resigned head kept scope'; END IF; END $t$;`, expect: 'pass' },
    { name: 'ineffective: employee_type no longer sa → nothing', check: grantHead() + `UPDATE public.employees SET employee_type = 'guard' WHERE id = '${I.HEAD}';`
        + asUser(I.HEAD_USER) + `DO $t$ BEGIN IF EXISTS (SELECT 1 FROM public.sa_head_client_ids()) THEN RAISE EXCEPTION 'non-sa kept scope'; END IF; END $t$;`, expect: 'pass' },
    { name: 'ineffective: profile inactive → nothing', check: grantHead() + `UPDATE public.profiles SET status = 'inactive' WHERE id = '${I.HEAD_USER}';`
        + asUser(I.HEAD_USER) + `DO $t$ BEGIN IF EXISTS (SELECT 1 FROM public.sa_head_client_ids()) THEN RAISE EXCEPTION 'inactive kept scope'; END IF; END $t$;`, expect: 'pass' },
    { name: 'ineffective: profile lacks sa role → nothing', check: grantHead() + `UPDATE public.profiles SET roles = '{guard,supervisor}' WHERE id = '${I.HEAD_USER}';`
        + asUser(I.HEAD_USER) + `DO $t$ BEGIN IF EXISTS (SELECT 1 FROM public.sa_head_client_ids()) THEN RAISE EXCEPTION 'no-sa-role kept scope'; END IF; END $t$;`, expect: 'pass' },
    { name: 'anon cannot execute the helper', check: asAnon + `SELECT public.sa_head_client_ids();`, expectError: 'permission denied for function sa_head_client_ids' },
    { name: 'authenticated cannot write the table directly', check: asUser(I.ADMIN) + `INSERT INTO public.sa_client_heads (employee_id, client_id) VALUES ('${I.HEAD}', '${I.PS}');`,
      expectError: 'permission denied for table sa_client_heads' },
    { name: 'a guard-only profile reads no head rows', check: grantHead() + asPostgres
        + `INSERT INTO public.profiles (id, roles) VALUES ('${id(150)}', '{guard}');` + asUser(id(150)) + `DO $t$ BEGIN
        IF (SELECT count(*) FROM public.sa_client_heads) <> 0 THEN RAISE EXCEPTION 'guard read heads'; END IF; END $t$;`, expect: 'pass' },

    // ── widened predicates (head has ZERO ordinary assignments) ──
    { name: 'head: sa_supervised_client_ids includes PS (store groups + detachment edit follow)', check: grantHead() + asUser(I.HEAD_USER)
        + `DO $t$ BEGIN IF NOT ('${I.PS}' IN (SELECT public.sa_supervised_client_ids())) THEN RAISE EXCEPTION 'missing PS'; END IF;
           IF '${I.MC}' IN (SELECT public.sa_supervised_client_ids()) THEN RAISE EXCEPTION 'leaked MC'; END IF; END $t$;`
        + updateDet(I.P1), expect: 'pass' },
    { name: 'head: cannot update a McDonalds detachment', check: grantHead() + asUser(I.HEAD_USER) + updateDet(I.M1),
      expectError: 'detachment update hit 0 rows' },
    { name: 'head: branch_guard_slots insert/update/delete + history insert on a PS store', check: grantHead() + asUser(I.HEAD_USER)
        + slotInsert(I.P1)
        + rows(`UPDATE public.branch_guard_slots SET guard_name = 'Y' WHERE detachment_id = '${I.P1}'`, 1, 'slot update')
        + `DO $t$ BEGIN IF (SELECT guard_name FROM public.branch_guard_slots WHERE detachment_id = '${I.P1}') <> 'Y' THEN RAISE EXCEPTION 'update lost'; END IF; END $t$;`
        + rows(`DELETE FROM public.branch_guard_slots WHERE detachment_id = '${I.P1}'`, 1, 'slot delete')
        + histInsert(I.P1), expect: 'pass' },
    { name: 'non-head SA: slot update/delete on a PS row affects 0 rows', check: asPostgres + slotInsert(I.P1) + asUser(I.NOBODY_SA)
        + rows(`UPDATE public.branch_guard_slots SET guard_name = 'Z' WHERE detachment_id = '${I.P1}'`, 0, 'non-head update')
        + rows(`DELETE FROM public.branch_guard_slots WHERE detachment_id = '${I.P1}'`, 0, 'non-head delete'), expect: 'pass' },
    { name: 'head: slot insert on McDonalds refused', check: grantHead() + asUser(I.HEAD_USER) + slotInsert(I.M1),
      expectError: 'new row violates row-level security policy for table "branch_guard_slots"' },
    { name: 'non-head SA with no PS assignment: slot insert refused (unchanged)', check: asUser(I.NOBODY_SA) + slotInsert(I.P1),
      expectError: 'new row violates row-level security policy for table "branch_guard_slots"' },
    { name: 'revoked grant → refused again', check: grantHead() + asPostgres + `DELETE FROM public.sa_client_heads;` + asUser(I.HEAD_USER) + slotInsert(I.P1),
      expectError: 'new row violates row-level security policy for table "branch_guard_slots"' },
    { name: 'head: sa_save_duty_shift on a PS store succeeds and persists', check: grantHead() + asUser(I.HEAD_USER)
        + `SELECT public.sa_save_duty_shift('${I.P1}', 'ds', '07:00', '19:00');` + asPostgres
        + `DO $t$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = '${I.P1}') THEN RAISE EXCEPTION 'row gone'; END IF;
            IF (SELECT duty_ds_start FROM public.detachments WHERE id = '${I.P1}') IS DISTINCT FROM '07:00'::time
               OR (SELECT duty_ds_end FROM public.detachments WHERE id = '${I.P1}') IS DISTINCT FROM '19:00'::time THEN RAISE EXCEPTION 'not persisted'; END IF;
          END $t$;`,
      expect: 'pass' },
    { name: 'head: sa_save_duty_shift on McDonalds refused', check: grantHead() + asUser(I.HEAD_USER)
        + `SELECT public.sa_save_duty_shift('${I.M1}', 'ds', '07:00', '19:00');`,
      expectError: 'Forbidden: this detachment is not in your scope.' },
    { name: 'non-head SA: sa_save_duty_shift on PS refused (unchanged)', check: asUser(I.NOBODY_SA)
        + `SELECT public.sa_save_duty_shift('${I.P1}', 'ds', '07:00', '19:00');`,
      expectError: 'Forbidden: this detachment is not in your scope.' },
    { name: 'peer (ordinary SA) keeps sa_save_duty_shift on own client', check: asUser(I.PEER_USER)
        + `SELECT public.sa_save_duty_shift('${I.P2}', 'ns', '19:00', '07:00');`, expect: 'pass' },
    { name: 'peer submissions stay read-only for the head: sound-off + SP/DET inspections, update AND delete', check: grantHead() + asUser(I.HEAD_USER)
        + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_soundoffs) <> 1 THEN RAISE EXCEPTION 'head (supervisor role) should READ the peer soundoff'; END IF; END $t$;`
        + rows(`UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(901)}'`, 0, 'peer soundoff update')
        + rows(`DELETE FROM public.sa_soundoffs WHERE id = '${id(901)}'`, 0, 'peer soundoff delete')
        + rows(`UPDATE public.sa_inspections_sp SET note = 'h' WHERE id = '${id(902)}'`, 0, 'peer SP update')
        + rows(`UPDATE public.sa_inspections_det SET note = 'h' WHERE id = '${id(903)}'`, 0, 'peer DET update')
        + rows(`DELETE FROM public.sa_inspections_sp WHERE id = '${id(902)}'`, 0, 'peer SP delete')
        + rows(`DELETE FROM public.sa_inspections_det WHERE id = '${id(903)}'`, 0, 'peer DET delete')
        + rows(`UPDATE public.sa_inspections_planet_sports_sp SET note = 'h' WHERE id = '${id(904)}'`, 0, 'peer PS-SP update')
        + rows(`UPDATE public.sa_inspections_planet_sports_det SET note = 'h' WHERE id = '${id(905)}'`, 0, 'peer PS-DET update')
        + rows(`DELETE FROM public.sa_inspections_planet_sports_sp WHERE id = '${id(904)}'`, 0, 'peer PS-SP delete')
        + rows(`DELETE FROM public.sa_inspections_planet_sports_det WHERE id = '${id(905)}'`, 0, 'peer PS-DET delete'), expect: 'pass' },
    { name: 'owner control: the peer CAN update their own sound-off and inspections (proves the arm above is not vacuous)', check: asUser(I.PEER_USER)
        + rows(`UPDATE public.sa_soundoffs SET status = 'day_off' WHERE id = '${id(901)}'`, 1, 'owner soundoff update')
        + rows(`UPDATE public.sa_inspections_sp SET note = 'o' WHERE id = '${id(902)}'`, 1, 'owner SP update')
        + rows(`UPDATE public.sa_inspections_det SET note = 'o' WHERE id = '${id(903)}'`, 1, 'owner DET update')
        + rows(`UPDATE public.sa_inspections_planet_sports_sp SET note = 'o' WHERE id = '${id(904)}'`, 1, 'owner PS-SP update')
        + rows(`UPDATE public.sa_inspections_planet_sports_det SET note = 'o' WHERE id = '${id(905)}'`, 1, 'owner PS-DET update'), expect: 'pass' },

    // ── sa_client_heads SELECT policy: positive reads (a policy that admits nobody must not pass) ──
    { name: 'read policy: head SA (sa/supervisor), peer SA and admin each read exactly 1 head row', check: grantHead()
        + asUser(I.HEAD_USER) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 1 THEN RAISE EXCEPTION 'head user: % rows, expected 1', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;` + asUser(I.PEER_USER) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 1 THEN RAISE EXCEPTION 'peer user: % rows, expected 1', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;` + asUser(I.ADMIN) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 1 THEN RAISE EXCEPTION 'admin: % rows, expected 1', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;`, expect: 'pass' },
    { name: 'read policy: an INACTIVE profile holding the sa role reads 0 rows', check: grantHead() + asPostgres
        + `INSERT INTO public.profiles (id, roles, status) VALUES ('${id(151)}', '{sa}', 'inactive');`
        + asUser(id(151)) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 0 THEN RAISE EXCEPTION 'inactive sa: % rows, expected 0', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;`, expect: 'pass' },
    // ── admin tier (invariant #18: super_admin / department_manager without the injected 'admin' bit) ──
    { name: 'read policy: a super_admin-only and a department_manager-only profile each read exactly 1 head row; a guard-only profile reads 0', check: grantHead() + asPostgres
        + tierProfiles
        + asUser(id(152)) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 1 THEN RAISE EXCEPTION 'super_admin: % rows, expected 1', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;`
        + asUser(id(153)) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 1 THEN RAISE EXCEPTION 'department_manager: % rows, expected 1', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;`
        + asUser(id(154)) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads) <> 0 THEN RAISE EXCEPTION 'guard-only: % rows, expected 0', (SELECT count(*) FROM public.sa_client_heads); END IF; END $t$;`, expect: 'pass' },
    { name: 'set_client_head_sas: a super_admin-only and a department_manager-only actor are accepted (stamping created_by)', check: asPostgres + tierProfiles + asService
        + `DO $t$ BEGIN
            PERFORM public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${id(152)}');
            IF NOT EXISTS (SELECT 1 FROM public.sa_client_heads WHERE employee_id = '${I.HEAD}' AND created_by = '${id(152)}') THEN RAISE EXCEPTION 'super_admin actor did not write'; END IF;
            PERFORM public.set_client_head_sas('${I.PS}', ARRAY['${I.PEER}']::uuid[], '${id(153)}');
            IF NOT EXISTS (SELECT 1 FROM public.sa_client_heads WHERE employee_id = '${I.PEER}' AND created_by = '${id(153)}') THEN RAISE EXCEPTION 'department_manager actor did not write'; END IF;
          END $t$;`, expect: 'pass' },
    { name: 'set_client_head_sas: a guard-only actor is still refused', check: asPostgres + tierProfiles + asService
        + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${id(154)}');`, expectError: 'Not authorised' },
    { name: 'set_client_head_sas: an inactive super_admin actor is still refused', check: asPostgres + tierProfiles
        + `UPDATE public.profiles SET status = 'inactive' WHERE id = '${id(152)}';` + asService
        + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${id(152)}');`, expectError: 'Not authorised' },
    { name: 'created_by FK is ON DELETE SET NULL: deleting the granting admin keeps the grant (created_by NULL)', check: asService
        + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}');` + asPostgres
        + `DELETE FROM auth.users WHERE id = '${I.ADMIN}';
           DO $t$ BEGIN
             IF NOT EXISTS (SELECT 1 FROM public.sa_client_heads WHERE employee_id = '${I.HEAD}' AND client_id = '${I.PS}' AND created_by IS NULL)
             THEN RAISE EXCEPTION 'grant lost or created_by not nulled'; END IF; END $t$;`, expect: 'pass' },
    { name: 'head: moving a PS slot to a McDonalds detachment is refused by WITH CHECK', check: asPostgres + slotInsert(I.P1) + grantHead() + asUser(I.HEAD_USER)
        + `UPDATE public.branch_guard_slots SET detachment_id = '${I.M1}' WHERE detachment_id = '${I.P1}';`,
      expectError: 'new row violates row-level security policy for table "branch_guard_slots"' },
    { name: 'head: guard_slot_history insert on McDonalds refused', check: grantHead() + asUser(I.HEAD_USER) + histInsert(I.M1),
      expectError: 'new row violates row-level security policy for table "guard_slot_history"' },
    { name: 'head: the LINKED login also inserts a slot on a PS store through the policy', check: grantHead() + asUser(I.HEAD_LINKED) + slotInsert(I.P1), expect: 'pass' },

    // ── set_client_head_sas (service role only) ──
    { name: 'service role sets (deduped), replaces and clears; returns before/after; stamps created_by', check: asService
        + `DO $t$ DECLARE r jsonb; BEGIN
            r := public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}','${I.HEAD}','${I.PEER}']::uuid[], '${I.ADMIN}');
            IF r->'before' <> '[]'::jsonb OR jsonb_array_length(r->'after') <> 2 THEN RAISE EXCEPTION 'set: %', r; END IF;
            IF EXISTS (SELECT 1 FROM public.sa_client_heads WHERE created_by IS DISTINCT FROM '${I.ADMIN}') THEN RAISE EXCEPTION 'created_by'; END IF;
            -- Make the ORDER BY observable: drop HEAD, then re-add it, so the heap order is PEER, HEAD while the
            -- sorted order is HEAD, PEER (rows inserted in sorted order would pass even with the ORDER BY removed).
            PERFORM public.set_client_head_sas('${I.PS}', ARRAY['${I.PEER}']::uuid[], '${I.ADMIN}');
            r := public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}','${I.PEER}']::uuid[], '${I.ADMIN}');
            IF r->'after' <> to_jsonb(ARRAY['${I.HEAD}','${I.PEER}']::uuid[]) THEN RAISE EXCEPTION 'after (sorted): %', r; END IF;
            r := public.set_client_head_sas('${I.PS}', ARRAY['${I.PEER}']::uuid[], '${I.ADMIN}');
            IF r->'before' <> to_jsonb(ARRAY['${I.HEAD}','${I.PEER}']::uuid[]) THEN RAISE EXCEPTION 'before (sorted): %', r; END IF;
            IF r->'after' <> to_jsonb(ARRAY['${I.PEER}']::uuid[]) THEN RAISE EXCEPTION 'replace: %', r; END IF;
            r := public.set_client_head_sas('${I.PS}', '{}'::uuid[], '${I.ADMIN}');
            IF r->'after' <> '[]'::jsonb OR EXISTS (SELECT 1 FROM public.sa_client_heads) THEN RAISE EXCEPTION 'clear: %', r; END IF;
          END $t$;`, expect: 'pass' },
    { name: 'even an admin session cannot call the RPC directly (classification gate + audit live in the action)',
      check: asUser(I.ADMIN) + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}');`,
      expectError: 'permission denied for function set_client_head_sas' },
    { name: 'non-SA employee refused', check: asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.GUARD_EMP}']::uuid[], '${I.ADMIN}');`, expectError: 'Only SAs can be head SA' },
    { name: 'inactive admin actor refused, nothing written', check: asPostgres + `UPDATE public.profiles SET status = 'inactive' WHERE id = '${I.ADMIN}';`
        + asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}');`, expectError: 'Not authorised' },
    { name: 'non-admin actor refused', check: asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.HEAD_USER}');`, expectError: 'Not authorised' },
    { name: 'NULL actor refused', check: asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], NULL);`, expectError: 'Not authorised' },
    { name: 'unknown client refused', check: asService + `SELECT public.set_client_head_sas('${id(999)}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}');`, expectError: 'Client not found' },
    { name: 'unknown employee uuid refused', check: asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${id(998)}']::uuid[], '${I.ADMIN}');`, expectError: 'Only SAs can be head SA' },
    { name: 'NULL array element is ignored', check: asService + `DO $t$ DECLARE r jsonb; BEGIN
        r := public.set_client_head_sas('${I.PS}', ARRAY[NULL, '${I.HEAD}']::uuid[], '${I.ADMIN}');
        IF r->'after' <> to_jsonb(ARRAY['${I.HEAD}']::uuid[]) THEN RAISE EXCEPTION 'null element: %', r; END IF; END $t$;`, expect: 'pass' },
    { name: 'NULL employee array clears the set and does not error', check: asService + `DO $t$ DECLARE r jsonb; BEGIN
        PERFORM public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}');
        r := public.set_client_head_sas('${I.PS}', NULL::uuid[], '${I.ADMIN}');
        IF r->'before' <> to_jsonb(ARRAY['${I.HEAD}']::uuid[]) OR r->'after' <> '[]'::jsonb OR EXISTS (SELECT 1 FROM public.sa_client_heads)
        THEN RAISE EXCEPTION 'null array: %', r; END IF; END $t$;`, expect: 'pass' },
    { name: 'anon cannot execute the RPC', check: asAnon + `SELECT public.set_client_head_sas('${I.PS}', '{}'::uuid[], NULL);`, expectError: 'permission denied for function set_client_head_sas' },
    { name: 'race: two concurrent replaces serialize — the result is exactly one of the two sets, never their union',
      race: {
        // s1 holds the per-client lock until s2 is seen BLOCKED on it (WAIT_FOR_S2, copied from
        // scripts/sql-arms/20261003100000-sa-payroll-submit-fingerprint.mjs:80-90). Without the lock
        // s2 never blocks and WAIT_FOR_S2 raises — the arm fails deterministically, no sleeps.
        s1: `BEGIN; ${asService} SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.HEAD}']::uuid[], '${I.ADMIN}'); ${WAIT_FOR_S2} COMMIT;`,
        // s2 first waits (as superuser) until s1 actually HOLDS the advisory lock, so a slow s1 connect
        // can never let s2 win the lock and fake a failure (same guard as the payroll-fingerprint arms).
        s2: `DO $g$ DECLARE i int; BEGIN
          FOR i IN 1..100 LOOP
            PERFORM pg_stat_clear_snapshot();
            IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()) THEN RETURN; END IF;
            PERFORM pg_sleep(0.1);
          END LOOP;
          RAISE EXCEPTION 'race setup: s1 never took the advisory lock';
        END $g$;` + asService + `SELECT public.set_client_head_sas('${I.PS}', ARRAY['${I.PEER}']::uuid[], '${I.ADMIN}');`,
      },
      check: asPostgres + `DO $t$ BEGIN IF (SELECT count(*) FROM public.sa_client_heads WHERE client_id = '${I.PS}') <> 1
        THEN RAISE EXCEPTION 'interleaved replaces left % rows', (SELECT count(*) FROM public.sa_client_heads); END IF;
        IF NOT EXISTS (SELECT 1 FROM public.sa_client_heads WHERE client_id = '${I.PS}' AND employee_id = '${I.PEER}')
        THEN RAISE EXCEPTION 'survivor is not PEER (s2 runs after s1)'; END IF; END $t$;`,
      expect: 'pass' },
  ],
}
