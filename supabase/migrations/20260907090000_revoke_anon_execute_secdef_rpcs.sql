-- 20260907090000_revoke_anon_execute_secdef_rpcs.sql
--
-- Approved by the owner 2026-09-07. Apply AFTER this PR merges.
--
-- WHAT / WHY
-- The prod audit (2026-09-04/07, project rpsofnajoxtapqclvfyp) found 19 SECURITY
-- DEFINER functions in `public` that the `anon` (unauthenticated) role can EXECUTE.
-- Four of them were confirmed AT THE WIRE returning real org data to an
-- unauthenticated caller, and one is an unauthenticated WRITE.
--
-- ROOT CAUSE of the shape (not fixed here — see Phase 2 in the sibling file):
-- the project carries ALTER DEFAULT PRIVILEGES rules (grantors `postgres` AND
-- `supabase_admin`) that grant EXECUTE to `anon` on EVERY new function created in
-- `public`. Functions are therefore born anon-executable; the in-body guard is the
-- only thing standing between anon and the function.
--
-- The common broken guard is:
--     if auth.uid() is not null and not public.is_active_user() then raise ... end if;
-- For an unauthenticated caller auth.uid() IS NULL, so the condition is FALSE and
-- the guard never fires. It gates inactive logged-in accounts, not anonymous ones.
--
-- THIS MIGRATION IS REVOKE-ONLY.
-- No function body, policy, view, grant-to-authenticated, or data is touched.
--
-- ---------------------------------------------------------------------------
-- SAFETY ANALYSIS (verified read-only against prod before writing this file)
-- ---------------------------------------------------------------------------
-- 1. `authenticated` holds an EXPLICIT grant (authenticated=X/postgres) on all 19
--    functions. It does NOT depend on the PUBLIC grant. Therefore
--    `REVOKE ... FROM PUBLIC, anon` CANNOT strand `authenticated`.
--    (This is the trap that would have made a FROM PUBLIC revoke dangerous; it
--    does not apply here. Verified via pg_proc.proacl on prod.)
--
-- 2. `service_role` likewise holds an explicit grant on all 19 and is unaffected.
--    next_ias_blotter_no() is called by BOTH a service_role client
--    (lib/awol/discipline-link.ts) and by session/authenticated clients in five
--    server actions — both keep EXECUTE.
--
-- 3. RLS policy dependency: is_active_user() is referenced by 404 policies,
--    is_admin() by 32, is_my_employee() by 5, sa_supervised_client_ids() by 1,
--    is_admin_or_supervisor() by 1. Of those 443 policies, exactly ONE applies to
--    role PUBLIC (i.e. reaches anon) on a table anon can address:
--        employee_offenses / policy "employee_offenses_write" (FOR ALL)
--    BEHAVIOUR CHANGE: an anon request to employee_offenses today evaluates the
--    policy to false and returns 200 []. After this migration it will raise
--    42501 "permission denied for function is_active_user" instead. No app code
--    path issues an anon request to employee_offenses; failing loud on an
--    anonymous read of a disciplinary table is the desired outcome. Flagged so it
--    is not mistaken for a regression.
--    Every other policy is role-scoped to `authenticated` and is unaffected.
--
-- 4. Do NOT extend any of these revokes to `authenticated`. In particular
--    middleware.ts:228 calls training_gate_inputs() as
--        const { data: gateData } = await supabase.rpc('training_gate_inputs')
--    with the error discarded. Revoking `authenticated` there would make the
--    training completion gate fail OPEN silently rather than error visibly.
--
-- 5. Revoking from PUBLIC is a no-op on the functions that carry no PUBLIC ACL
--    entry, so the statements are safe and idempotent as written.

begin;

-- ---------------------------------------------------------------------------
-- P0 — unauthenticated WRITE
-- ---------------------------------------------------------------------------
-- Deliberately never fired during the audit: calling it burns a real blotter
-- number. Guard is the null-safe pattern above, so anon reaches nextval()
-- directly. An unauthenticated loop can advance ias_blotter_seq arbitrarily,
-- creating permanent gaps in disciplinary blotter numbering and risking overflow
-- of the LPAD-formatted reference.
revoke execute on function public.next_ias_blotter_no() from public, anon;

-- ---------------------------------------------------------------------------
-- P1 — confirmed data disclosure to anon at the wire (HTTP 200)
-- ---------------------------------------------------------------------------
-- Returned full org headcount by status to an unauthenticated caller, including
-- awol_notice_sent=30, under_investigation=9, deceased=35, on_sick_leave=20.
revoke execute on function public.get_employee_status_counts() from public, anon;

-- Returned the pending-signup backlog (9) to an unauthenticated caller.
revoke execute on function public.pending_users_count() from public, anon;

-- ---------------------------------------------------------------------------
-- P2 — anon oracles
-- ---------------------------------------------------------------------------
-- Per-employee disciplinary-hold oracle; needs a known employee uuid. Wire: 200 false.
revoke execute on function public.has_blocking_tag(uuid) from public, anon;

-- Training gate configuration disclosure. Wire: 200 (gate_mode soft, 14d deadline).
-- Carries a bare PUBLIC ACL entry, so the FROM PUBLIC clause is load-bearing here.
revoke execute on function public.training_gate_inputs() from public, anon;

-- DRIFT: migration 20260604140001 line 40 already contains
--   revoke execute on function public.is_active_user() from public, anon;
-- but prod still shows anon=X. The same file's line 324 revoke on
-- snapshot_ias_record() is likewise not in effect, while the function BODIES that
-- file creates ARE live, and supabase_migrations.schema_migrations holds no
-- 20260604* row. Re-asserted here. See the report for the ledger caveat.
revoke execute on function public.is_active_user() from public, anon;

-- ---------------------------------------------------------------------------
-- P3 — auth-helper oracles. No legitimate anon caller; zero anon/PUBLIC policies
-- depend on anon holding EXECUTE on these (see safety note 3).
-- ---------------------------------------------------------------------------
revoke execute on function public.is_admin() from public, anon;
revoke execute on function public.is_admin_or_supervisor() from public, anon;
revoke execute on function public.is_my_employee(uuid) from public, anon;
revoke execute on function public.sa_supervised_client_ids() from public, anon;

-- ---------------------------------------------------------------------------
-- P3 — defence in depth. Each of these carries a REAL in-body gate and is not
-- currently exploitable; the anon grant is nevertheless unnecessary.
-- Verified: detachment_posts_swap_order -> 401/42501 at the wire;
-- dmc_regenerate raises 'not authorized' (profiles/admin check, NULL-safe);
-- submit_accessibility_report raises 'Not authenticated' when auth.uid() IS NULL;
-- sa_save_duty_shift carries an admin check; touch_last_seen updates 0 rows for anon.
-- ---------------------------------------------------------------------------
revoke execute on function public.detachment_posts_swap_order(uuid, text) from public, anon;
revoke execute on function public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid) from public, anon;
revoke execute on function public.sa_save_duty_shift(uuid, text, time without time zone, time without time zone) from public, anon;
revoke execute on function public.submit_accessibility_report(
  uuid, text, text, text, text, text, text, text, text, text, text, boolean, text[]
) from public, anon;
revoke execute on function public.touch_last_seen() from public, anon;

-- ---------------------------------------------------------------------------
-- P3 — noise reduction. These already return P0001 "Forbidden: admin role
-- required" to anon; the grant is simply not needed.
-- ---------------------------------------------------------------------------
revoke execute on function public.get_queue_metrics() from public, anon;
revoke execute on function public.get_cron_job_runs(integer) from public, anon;
revoke execute on function public.get_cron_job_meta(text) from public, anon;
revoke execute on function public.get_cron_job_recent_runs(text, integer) from public, anon;

-- ---------------------------------------------------------------------------
-- SELF-VERIFICATION
-- A merged GRANT/REVOKE migration going inert on this project is a known failure
-- mode (that is exactly what happened to 20260604140001). This block makes the
-- migration fail loudly rather than silently no-op, and re-asserts that
-- `authenticated` survived.
-- ---------------------------------------------------------------------------
do $$
declare
  v_anon_left   int;
  v_authed_lost int;
  v_names       text;
  v_fns         text[] := array[
    'next_ias_blotter_no','get_employee_status_counts','pending_users_count',
    'has_blocking_tag','training_gate_inputs','is_active_user','is_admin',
    'is_admin_or_supervisor','is_my_employee','sa_supervised_client_ids',
    'detachment_posts_swap_order','dmc_regenerate','sa_save_duty_shift',
    'submit_accessibility_report','touch_last_seen','get_queue_metrics',
    'get_cron_job_runs','get_cron_job_meta','get_cron_job_recent_runs'
  ];
begin
  select count(*), string_agg(p.proname, ', ')
    into v_anon_left, v_names
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname = any(v_fns)
    and has_function_privilege('anon', p.oid, 'EXECUTE');

  if v_anon_left > 0 then
    raise exception 'REVOKE did not take effect: anon still holds EXECUTE on % function(s): %',
      v_anon_left, v_names;
  end if;

  -- Positive control: prove we revoked from anon WITHOUT collaterally revoking
  -- from authenticated. All 19 must still be authenticated-executable.
  select count(*) into v_authed_lost
  from unnest(v_fns) f
  where not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = f
      and has_function_privilege('authenticated', p.oid, 'EXECUTE')
  );

  if v_authed_lost > 0 then
    raise exception 'REGRESSION: % function(s) lost EXECUTE for authenticated', v_authed_lost;
  end if;

  raise notice 'OK: 19/19 revoked from anon, 19/19 retained for authenticated';
end $$;

commit;
