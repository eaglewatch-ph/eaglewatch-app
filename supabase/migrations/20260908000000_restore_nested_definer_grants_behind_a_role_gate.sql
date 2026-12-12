-- Repair a LIVE PRODUCTION REGRESSION left by the definer-grant lockdown, and
-- close the hole the lockdown was aiming at properly while doing it.
--
-- ---------------------------------------------------------------------------
-- WHAT BROKE, AND THE RULE THAT BROKE IT
-- ---------------------------------------------------------------------------
-- A SECURITY INVOKER function makes its nested calls as the INVOKING role. So
-- when an INVOKER function that `authenticated` may execute calls a SECURITY
-- DEFINER helper, that helper's grant to `authenticated` is LOAD-BEARING —
-- revoking it breaks the caller even though the caller itself is still granted.
--
-- The September audit knew this rule: it is exactly why `ci_delivery_status`
-- was filed as a verified non-finding. It never swept for other instances.
-- Three existed, across two callers:
--
--   non_compliance_load(uuid[], date, date, text)          [SECURITY INVOKER]
--     └─ get_consecutive_streaks(...)     closed by 20260907150000
--     └─ get_current_duty_streaks(...)    closed by 20260907150000
--
--   bulk_apply_guard_movement(...)                         [SECURITY INVOKER]
--     └─ has_blocking_tag(uuid)           closed by 20260907120000
--
-- Both closing migrations are applied on production, so from that moment:
--
--   * The Non-Compliance dashboards (McDonald's, Planet Sports) and the SA-home
--     Non-Compliance card raised 42501 for EVERY signed-in user. The loader
--     marks that read `fatal`, so the page rendered a banner with every list
--     EMPTY — which reads as "nobody is non-compliant". A silent wrong answer,
--     not a crash, which is the dangerous shape.
--   * Bulk guard-movement filing (Assignment Orders, and the three anomaly
--     reassign tools that share the RPC) failed the same way.
--
-- Reproduced on production exactly as the app runs it — the pages build their
-- client from cookies + the anon key, so the role really is `authenticated`:
--
--   begin;
--   set local role authenticated;
--   set local request.jwt.claims = '{"sub":"<admin uuid>","role":"authenticated"}';
--   select count(*) from public.non_compliance_load(null, current_date-30, current_date, 'mcdonalds');
--   -- ERROR 42501: permission denied for function get_consecutive_streaks
--   rollback;
--
-- ---------------------------------------------------------------------------
-- WHY THE OBVIOUS FIX — MAKE THE TWO CALLERS SECURITY DEFINER — IS THE WRONG
-- ONE HERE, EVEN THOUGH IT IS THE HOUSE PATTERN EVERYWHERE ELSE
-- ---------------------------------------------------------------------------
-- The house pattern (a DEFINER body with an in-body gate) fits LEAF helpers,
-- which have no RLS of their own to lose. It does not fit these two callers:
-- both are INVOKER *on purpose*, and RLS is doing real authorization work
-- underneath them. Measured on production:
--
--   bulk_apply_guard_movement writes. `employees` UPDATE is policy
--   "employees: admin_update" = is_active_user() AND roles @> ['admin'], and
--   `guard_movement_reports` INSERT requires submitted_by = auth.uid(). RLS is
--   what actually restricts who may move a guard — the TS layer even re-reads
--   every "applied" guard afterwards precisely because an RLS-filtered 0-row
--   UPDATE leaves an orphaned movement row. Making this function DEFINER would
--   delete that enforcement from a bulk write over up to 200 employee rows and
--   replace it with one hand-rolled IF.
--
--   non_compliance_load reads four other sources, and all four are
--   RLS-scoped: v_dtr_noncompliance_incidents, v_uir_deviations and
--   v_inspection_deviations are all `security_invoker=true` views over RLS'd
--   base tables, and `unmanned_post_reviews` carries policy
--   "unmanned_reviews: read sa+" (roles && ['sa','supervisor','admin']).
--   DEFINER would bypass every one of them, and p_detachment_ids — the only
--   scoping that would remain — is caller-supplied.
--
-- So converting the callers trades a read-exposure hole for a write-
-- authorization hole. Both stay INVOKER.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS MIGRATION DOES INSTEAD: FIX THE GATE, THEN RESTORE THE GRANT
-- ---------------------------------------------------------------------------
-- Restoring the grants unchanged would restore the exact exposure the audit
-- closed, because the ONLY gate in all three helper bodies is
-- `is_active_user()` — which asks "is this account active", a question every
-- one of the 816 logins answers yes to — and 707 of those hold none of sa /
-- supervisor / admin (646 of the 707 are active right now, measured 2026-09-08).
-- That is why
-- passing the p_guard_id DEFAULT of NULL to get_consecutive_streaks returned
-- 8,127 rows to a real plain guard: every guard's day-by-day duty and rest
-- pattern, identical to what a super-admin sees.
--
-- The parameters were never the problem and the grant was only the symptom.
-- The gate was wrong. So each of the three bodies now requires the caller to be
-- an ACTIVE account that also holds one of sa / supervisor / admin — which is
-- the page gate the dashboards already enforce in TypeScript, restated where a
-- direct POST to /rest/v1/rpc/... cannot skip it:
--
--     app/dashboard/reports/securityassistant/*/noncompliance/page.tsx
--       const isAdmin = roles.some(r => ['supervisor','admin'].includes(r))
--       const isSA    = roles.includes('sa')
--       if (!isAdmin && !isSA) redirect('/dashboard')
--
-- Net effect versus the state BEFORE the lockdown: strictly tighter. The 707
-- unprivileged accounts lose access they used to have. Net effect versus the
-- state today: both broken surfaces work again for the 108 active
-- sa/supervisor/admin accounts that are supposed to reach them.
--
-- ---------------------------------------------------------------------------
-- REHEARSED ON PRODUCTION IN A ROLLED-BACK TRANSACTION, 2026-09-08
-- ---------------------------------------------------------------------------
-- The whole file was applied inside `begin … raise exception` against the real
-- production catalog and every arm executed by impersonation. Before it, both
-- surfaces failed for an admin — `non_compliance_load` with "permission denied
-- for function get_consecutive_streaks" and `bulk_apply_guard_movement` with
-- "permission denied for function has_blocking_tag". After it, in the same
-- transaction:
--
--   admin      non_compliance_load  -> 6 keys, real rows (6 uir, 3 inspection)
--   admin      get_consecutive_streaks -> 30 rows; has_blocking_tag -> false
--   admin      bulk_apply_guard_movement -> o_applied = true, movement written
--   plain guard  all four functions -> refused 42501 by the new gate
--   anon         non_compliance_load -> refused 42501
--   service_role all three helpers -> executed, the null-safe gate did not fire
--
-- One arm is worth recording because it is the header's own argument, measured.
-- A plain guard calling bulk_apply_guard_movement is not refused by a gate at
-- all: it returns o_applied = false, o_skip_reason = 'not_found' and writes
-- nothing. `select … for update` on `employees` applies the UPDATE policy's
-- USING clause ("employees: admin_update" = is_active_user() AND
-- roles @> ['admin']), so a non-admin locks zero rows and the loop skips. That
-- is precisely the enforcement that converting this caller to SECURITY DEFINER
-- would have deleted.
--
-- The class sweep in the PR body returned the same two rows before this change
-- (its positive control) and returns empty after it.
--
-- The gate is expressed as `is_active_user() AND is_sa_supervisor_or_admin()`
-- rather than folded into one new predicate on purpose: is_active_user() is
-- the check that is already there and must not be lost, and the new helper
-- parallels the existing is_admin_or_supervisor() exactly — roles only, no
-- status — so neither name promises anything it does not check.
--
-- ---------------------------------------------------------------------------
-- WHY THE THREE HELPER GATES ARE NULL-SAFE AND non_compliance_load'S IS NOT
-- ---------------------------------------------------------------------------
-- The three helpers keep the `auth.uid() is not null and not <gate>` p0 form
-- ten sibling functions use: every one of them has a service-role caller
-- (createAdminClient() — the guard streak card, the supervisor fatigue card,
-- the admin anomaly rule, both employee-profile panels, submitMovement), and
-- under the service role auth.uid() is NULL, so a bare gate raises 42501 at the
-- admin caller. That form is safe here ONLY because anon is revoked below: a
-- null-safe gate never fires for anon, which was itself a finding elsewhere in
-- this workstream.
--
-- non_compliance_load keeps its STRICT `if not <gate>` form. It has no
-- service-role caller, it is INVOKER, and leaving it strict means the service
-- role cannot accidentally be routed through it later and silently bypass the
-- RLS the previous section describes. Its behaviour is unchanged for everyone
-- except plain guards, who now fail on the function's own gate with a clear
-- message instead of on a nested helper's 42501.
--
-- ---------------------------------------------------------------------------
-- THIS MIGRATION DELIBERATELY BREAKS PINS SET BY 20260907120000 AND 20260907150000
-- ---------------------------------------------------------------------------
-- Both of those files assert, as a positive control, that `authenticated`
-- CANNOT execute the functions they closed. Those assertions are correct for
-- the moment they run, and both files are applied on production and MUST NOT be
-- edited. Replay order keeps every assertion true: 120000 and 150000 revoke,
-- then this file re-grants behind a gate that did not exist when they ran. This
-- is the same shape 20260907150000 used when it broke 20260907120000's pin.
--
-- Also note for the next audit: `npm run audit:definer-drift` replays
-- migrations in stamp order, so this GRANT is what it will expect to see on
-- prod. And the sweep that finds this whole class of bug — an INVOKER caller
-- that needs a closed function's grant — is in the PR body; it was re-run after
-- this change and returns empty.
-- ---------------------------------------------------------------------------

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The role predicate. Deliberately mirrors is_admin_or_supervisor() in
--    shape and adds 'sa'. Roles only — status is checked by is_active_user()
--    alongside it at every call site, so this name promises exactly what it
--    checks. Every 'sa' account on production today also carries 'supervisor',
--    so this is future-proofing an sa-only account, not a present-day gap.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_sa_supervisor_or_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and roles && array['admin', 'supervisor', 'sa']::text[]
  );
$function$;

REVOKE EXECUTE ON FUNCTION public.is_sa_supervisor_or_admin() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.is_sa_supervisor_or_admin() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. The three helpers: tighten the gate, then restore the grant the nested
--    INVOKER calls need. Bodies are otherwise byte-identical to the live
--    definitions (checked against pg_get_functiondef on production); the ONLY
--    change in each is the gate expression.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_consecutive_streaks(
  p_guard_id uuid DEFAULT NULL::uuid,
  p_detachment_ids uuid[] DEFAULT NULL::uuid[],
  p_start date DEFAULT NULL::date,
  p_end date DEFAULT NULL::date)
 RETURNS TABLE(guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  -- Null-safe: the service role has no auth.uid() and five call sites reach
  -- this through createAdminClient(). For a signed-in caller the gate is now
  -- the page gate — active AND sa/supervisor/admin — because p_guard_id is a
  -- FILTER, not a gate: its own DEFAULT of NULL returns the whole organisation.
  if auth.uid() is not null
     and not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select s.guard_id, s.detachment_id, s.work_date,
           s.duty_streak_days, s.off_streak_days, s.shift,
           s.streak_bounded, s.streak_start_evidence
    from public.v_dtr_consecutive_streaks s
    where (p_guard_id is null or s.guard_id = p_guard_id)
      and (p_detachment_ids is null or s.detachment_id = any(p_detachment_ids))
      and (p_start is null or s.work_date >= p_start)
      and (p_end   is null or s.work_date <= p_end);
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_current_duty_streaks(
  p_detachment_ids uuid[] DEFAULT NULL::uuid[],
  p_guard_id uuid DEFAULT NULL::uuid,
  p_min_streak integer DEFAULT NULL::integer,
  p_since date DEFAULT NULL::date,
  p_bounded_only boolean DEFAULT NULL::boolean,
  p_evidence_in text[] DEFAULT NULL::text[])
 RETURNS TABLE(guard_id uuid, detachment_id uuid, latest_work_date date, current_duty_streak bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if auth.uid() is not null
     and not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select d.guard_id, d.detachment_id, d.latest_work_date,
           d.current_duty_streak, d.shift, d.streak_bounded, d.streak_start_evidence
    from public.v_dtr_duty_streak_current d
    where (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_guard_id     is null or d.guard_id = p_guard_id)
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
      and (p_evidence_in  is null or d.streak_start_evidence = any(p_evidence_in));
end;
$function$;

CREATE OR REPLACE FUNCTION public.has_blocking_tag(p_employee_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  -- Reached two ways: nested from bulk_apply_guard_movement (as the invoking
  -- role) and directly from submitMovement through createAdminClient(). The
  -- gate is the same sa/supervisor/admin one; RLS on `employees` remains the
  -- real authority on whether the movement that follows may actually be
  -- written, and this function only ever answers a yes/no about one employee.
  if auth.uid() is not null
     and not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
    raise exception 'account is not authorized' using errcode = '42501';
  end if;
  return exists (
    select 1 from public.non_conforming_tags
    where employee_id = p_employee_id and blocks_assignment_orders = true and resolved_at is null
  );
end;
$function$;

-- CREATE OR REPLACE preserves privileges, so these restate the intended end
-- state rather than relying on what survived. PUBLIC and anon stay closed.
REVOKE EXECUTE ON FUNCTION public.get_consecutive_streaks(uuid, uuid[], date, date)                      FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.has_blocking_tag(uuid)                                                 FROM PUBLIC, anon;

GRANT  EXECUTE ON FUNCTION public.get_consecutive_streaks(uuid, uuid[], date, date)                      TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) TO authenticated, service_role;
GRANT  EXECUTE ON FUNCTION public.has_blocking_tag(uuid)                                                 TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. non_compliance_load: same gate, stated on the function itself so a plain
--    guard is refused by name instead of by a nested helper's 42501. Body is
--    otherwise byte-identical to the live definition. Stays SECURITY INVOKER —
--    see the header.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.non_compliance_load(p_detachment_ids uuid[], p_period_start date, p_period_end date, p_client_kind text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
begin
  if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'incidents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'incident_date', incident_date,
        'incident_type', incident_type, 'incident_at', incident_at, 'shift', shift))
      FROM v_dtr_noncompliance_incidents
      WHERE detachment_id = ANY(p_detachment_ids)
        AND incident_date BETWEEN p_period_start AND p_period_end
        AND incident_type IN ('late_start', 'missing_end')
    ), '[]'::jsonb),
    'streaks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'work_date', work_date,
        'duty_streak_days', duty_streak_days, 'off_streak_days', off_streak_days, 'shift', shift,
        'streak_bounded', streak_bounded, 'streak_start_evidence', streak_start_evidence))
      FROM public.get_consecutive_streaks(null, p_detachment_ids, p_period_start, p_period_end)
      WHERE duty_streak_days >= 7 OR off_streak_days >= 2
    ), '[]'::jsonb),
    'uir_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'store_id', store_id,
        'deviation_date', deviation_date, 'kind', kind, 'uir_id', uir_id, 'uir_count', uir_count,
        'deviation_at', deviation_at, 'shift', shift))
      FROM v_uir_deviations
      WHERE detachment_id = ANY(p_detachment_ids)
        AND deviation_date BETWEEN p_period_start AND p_period_end
    ), '[]'::jsonb),
    'inspection_deviations', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'client_kind', client_kind, 'guard_id', guard_id, 'guard_name', guard_name,
        'detachment_id', detachment_id, 'sa_id', sa_id, 'submitted_at', submitted_at,
        'haircut_flagged', haircut_flagged, 'uniform_flagged', uniform_flagged, 'bearing_low', bearing_low,
        'attitude_low', attitude_low, 'logbook_flagged', logbook_flagged, 'sec_procedures_low', sec_procedures_low))
      FROM v_inspection_deviations
      WHERE client_kind = p_client_kind
        AND detachment_id = ANY(p_detachment_ids)
        AND submitted_at >= (p_period_start::timestamptz)
        AND submitted_at <= ((p_period_end + INTERVAL '1 day')::timestamptz)
    ), '[]'::jsonb),
    'unmanned', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'detachment_id', detachment_id, 'work_date', work_date, 'shift', shift))
      FROM unmanned_post_reviews
      WHERE detachment_id = ANY(p_detachment_ids)
        AND work_date BETWEEN p_period_start AND p_period_end
        AND review_status = 'approved'
    ), '[]'::jsonb),
    'duty_warnings', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'guard_id', guard_id, 'detachment_id', detachment_id, 'latest_work_date', latest_work_date,
        'current_duty_streak', current_duty_streak, 'shift', shift,
        'streak_bounded', streak_bounded, 'streak_start_evidence', streak_start_evidence))
      FROM public.get_current_duty_streaks(p_detachment_ids, null, 5, null, null, null)
      WHERE current_duty_streak IN (5, 6)
    ), '[]'::jsonb)
  );
end;
$function$;

-- definer-grant-ok: non_compliance_load — SECURITY INVOKER, not DEFINER; the
-- replace above only changes its gate expression and preserves its privileges.
REVOKE EXECUTE ON FUNCTION public.non_compliance_load(uuid[], date, date, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.non_compliance_load(uuid[], date, date, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Verification.
--
-- replay-ok: the all-zero uuids below are deliberately NON-existent sentinels,
-- not production row ids. One is a JWT `sub` that matches no profile — which is
-- the point: it is how the negative arm proves an ordinary signed-in caller is
-- refused without naming a real account. The others match zero rows so the
-- service_role arm answers the "does the body raise" question without reading
-- real data, and no call here RAISEs on an empty result, so the block is safe
-- from zero and replays on a from-scratch database. Every count it asserts on
-- comes from pg_catalog, never from a data table. The replay guard reads uuid
-- literals as hardcoded prod ids, which is the one thing these are not.
-- ---------------------------------------------------------------------------
DO $verify$
DECLARE
  fn      text;
  v_oid   oid;
  n       bigint;
  refused boolean;
BEGIN
  -- ACL arm. All four callable surfaces must be closed to anon and open to
  -- both authenticated (the nested INVOKER calls) and service_role (the direct
  -- createAdminClient() call sites).
  FOREACH fn IN ARRAY ARRAY[
    'public.is_sa_supervisor_or_admin()',
    'public.get_consecutive_streaks(uuid, uuid[], date, date)',
    'public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[])',
    'public.has_blocking_tag(uuid)',
    'public.non_compliance_load(uuid[], date, date, text)'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can execute % — the anon key ships in the browser bundle', fn;
    END IF;
    IF NOT has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated cannot execute % — the nested INVOKER call that needs it would 42501 again', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'service_role lost execute on % — the createAdminClient() call sites would break', fn;
    END IF;
  END LOOP;

  -- POSITIVE CONTROL for the arm above. Every assertion passes for the WRONG
  -- reason if has_function_privilege is answering about roles that do not
  -- exist. training_gate_inputs() must never be revoked: middleware.ts discards
  -- its error, so revoking it fails the training gate OPEN and silent.
  IF NOT has_function_privilege('authenticated', 'public.training_gate_inputs()'::regprocedure::oid, 'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on training_gate_inputs() — the training gate would fail OPEN';
  END IF;

  -- EXECUTION arm, service_role. Grants can be perfect and every admin call
  -- site still 500 on its first request, because a gate that is not null-safe
  -- raises under the service role, where auth.uid() is NULL. Only executing can
  -- see that; proacl cannot.
  SET LOCAL ROLE service_role;
  SELECT count(*) INTO n FROM public.get_consecutive_streaks(
    '00000000-0000-0000-0000-000000000000'::uuid, NULL, '1900-01-01'::date, '1900-01-02'::date);
  SELECT count(*) INTO n FROM public.get_current_duty_streaks(
    NULL, '00000000-0000-0000-0000-000000000000'::uuid, NULL, '1900-01-01'::date, NULL, NULL);
  PERFORM public.has_blocking_tag('00000000-0000-0000-0000-000000000000'::uuid);
  RESET ROLE;

  -- NEGATIVE arm. The whole point of the re-grant is that it does NOT re-open
  -- the surface to an ordinary signed-in account. Impersonate one whose `sub`
  -- matches no profile row — indistinguishable from a plain guard as far as
  -- this gate is concerned, and it names no production account. Reaching the
  -- body at all also proves the EXECUTE grant landed, so a pass here cannot be
  -- confused with a missing grant.
  refused := false;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claims',
      '{"sub":"00000000-0000-0000-0000-000000000000","role":"authenticated"}', true);
    PERFORM count(*) FROM public.get_consecutive_streaks(NULL, NULL, NULL, NULL);
  EXCEPTION WHEN insufficient_privilege THEN
    refused := true;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', NULL, true);
  IF NOT refused THEN
    RAISE EXCEPTION 'an unprivileged signed-in caller still reads get_consecutive_streaks() org-wide — the role gate did not take and this migration has re-opened the exposure the audit closed';
  END IF;

  RAISE NOTICE 'nested INVOKER grants restored behind an sa/supervisor/admin gate: anon closed, authenticated+service_role open, service_role executes without raising, an unprivileged signed-in caller is refused';
EXCEPTION
  WHEN insufficient_privilege THEN
    RESET ROLE;
    RAISE EXCEPTION 'a function raised 42501 under service_role — the null-safe gate did not take, and every createAdminClient() call site would break on its first request';
END
$verify$;

COMMIT;
