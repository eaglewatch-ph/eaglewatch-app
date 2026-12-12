-- Close the last two definer RPCs any signed-in guard could call directly:
-- get_consecutive_streaks and get_current_duty_streaks.
--
-- These were deliberately left open by 20260907120000, and its reasoning was
-- correct at the time: they are the only two in the set that are genuinely
-- GUARD-facing. A plain guard reads their own streak card on their own home
-- dashboard, so a bare revoke would have taken that card down. They are the
-- sanctioned path around v_dtr_duty_streak_current / v_dtr_consecutive_streaks,
-- both correctly REVOKE'd from `authenticated`.
--
-- ---------------------------------------------------------------------------
-- WHAT THE GRANT ACTUALLY BOUGHT AN ATTACKER
-- ---------------------------------------------------------------------------
-- Neither function authorizes anything. The ONLY gate in either body is
-- `is_active_user()`, which asks "is this account active" — a question every
-- one of the ~638 plain guard logins answers yes to. Every parameter,
-- `p_guard_id` included, is a FILTER and not a gate:
--
--     where (p_guard_id is null or s.guard_id = p_guard_id)
--
-- so passing NULL — the parameter's own DEFAULT — returns the whole
-- organisation. Impersonating a real active plain guard on production returned
-- 8,127 rows from get_consecutive_streaks: every guard's day-by-day duty and
-- rest pattern, identical to what a super-admin sees. The admin screens check
-- permission on the page; the function did not, so any guard could
-- POST /rest/v1/rpc/get_consecutive_streaks with an empty body and skip it.
--
-- ---------------------------------------------------------------------------
-- WHY THIS NEEDED THE CALL SITES MOVED FIRST, AND WHY IT IS MORE THAN
-- "FORCE THE GUARD'S OWN ID"
-- ---------------------------------------------------------------------------
-- Only two of the five call sites read the caller's own row. The other three
-- legitimately read other people's, so there is no single server-side id to
-- force — each caller needs the gate its own surface already has:
--
--   OWN ROW (id resolved from the session, never from a request parameter)
--     lib/dashboard/role-home/fetchers/guard/streak.ts   guard home + offline
--       identity. `subjectEmployeeId` is `isGuard ? ownEmployeeId : <a subject
--       an admin picked>`; getOfflineIdentity() uses findEmployeeIdForUser().
--
--   SOMEBODY ELSE'S ROW, behind a page gate the RPC used to bypass
--     lib/deviations/load-for-guard.ts                   employee profile
--     app/dashboard/employees/[id]/consecutive-duty/DutyPatternPanel.tsx
--       Both sit under /dashboard/employees/[id]/, whose pages redirect anyone
--       who is not an admin or an SA, then narrow SAs to their own scope.
--
--   MANY ROWS AT ONCE
--     lib/dashboard/role-home/fetchers/fatigue.ts        supervisor fatigue
--       card; `detIds` is the supervisor's own scope, resolved server-side.
--     lib/dashboard/anomalies/rules/fatigue.ts           admin anomaly card,
--       deliberately ORG-WIDE (it passes no p_detachment_ids) — which is
--       precisely what made the old grant a hole, because a plain guard could
--       issue the identical call.
--
-- All five now go through createAdminClient() behind those gates.
--
-- ---------------------------------------------------------------------------
-- THE BODY CHANGE IS LOAD-BEARING — GRANTS ALONE WOULD BREAK EVERY CALLER
-- ---------------------------------------------------------------------------
-- Both bodies open with a BARE `if not public.is_active_user()`. Under the
-- service role `auth.uid()` is NULL, `is_active_user()` returns false, and the
-- function raises 42501 — at the admin caller. So revoking `authenticated` and
-- moving the callers WITHOUT this change would have closed the hole and taken
-- down the guard streak card, the supervisor fatigue card, the admin anomaly
-- and both profile panels at the same time. The null-safe pre-check below is
-- the same p0 pattern ten sibling functions already use.
--
-- It is defence in depth, not the gate: once EXECUTE is service_role-only, no
-- anonymous or signed-in caller reaches the body at all. (That matters —
-- `if auth.uid() is not null and not is_active_user()` never fires for anon,
-- which was itself a finding elsewhere in this workstream. It is safe here
-- ONLY because the grant closes that door first.)
--
-- ---------------------------------------------------------------------------
-- 🚨 THIS MIGRATION DELIBERATELY BREAKS A PIN SET BY 20260907120000
-- ---------------------------------------------------------------------------
-- That file's verification block asserts get_current_duty_streaks() is STILL
-- executable by `authenticated`, as a positive control — precisely so a later
-- change could not silently revoke it and blank a guard's streak card. This is
-- that later change, made deliberately and with the call sites moved first.
-- Replay order keeps both true: 120000 runs while the grant still exists, then
-- 150000 removes it. 20260907120000 is applied on production and MUST NOT be
-- edited — its assertion is correct for the moment it runs.
-- ---------------------------------------------------------------------------

BEGIN;

-- CREATE OR REPLACE preserves privileges, so the REVOKE below is what closes
-- these; the replace is only here for the null-safe gate. Bodies are otherwise
-- byte-identical to the live definitions (checked against pg_get_functiondef on
-- production, and against the newest repo definitions — no drift between them).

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
  -- Null-safe: the service role has no auth.uid(), and EXECUTE is now
  -- service_role-only, so this gate applies to logged-in callers if the grant
  -- is ever widened again.
  if auth.uid() is not null and not public.is_active_user() then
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
  if auth.uid() is not null and not public.is_active_user() then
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

REVOKE EXECUTE ON FUNCTION public.get_consecutive_streaks(uuid, uuid[], date, date)                          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[])     FROM PUBLIC, anon, authenticated;

GRANT  EXECUTE ON FUNCTION public.get_consecutive_streaks(uuid, uuid[], date, date)                          TO service_role;
GRANT  EXECUTE ON FUNCTION public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[])     TO service_role;

-- replay-ok: the two all-zero uuids below are deliberately NON-existent sentinels,
-- not production row ids. They are chosen precisely so the two calls match zero
-- rows and answer the ACL question without reading or writing real data, and
-- neither call RAISEs on an empty result — so this block is safe from zero.
-- Everything it touches (both functions, both views, training_gate_inputs, the
-- service_role role) is created by earlier migrations, and 20260907120000
-- already replays the same shape. The replay guard reads them as hardcoded prod
-- ids, which is the one thing they are not.
DO $verify$
DECLARE
  fn    text;
  v_oid oid;
  n     bigint;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.get_consecutive_streaks(uuid, uuid[], date, date)',
    'public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[])'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can still execute %', fn;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated can still execute % — a plain guard could still read the whole org', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'service_role lost execute on % — every moved call site would break', fn;
    END IF;
  END LOOP;

  -- POSITIVE CONTROL. Every assertion above passes for the WRONG reason if
  -- has_function_privilege is answering about roles that do not exist.
  -- training_gate_inputs() must never be revoked: middleware.ts discards its
  -- error, so revoking it fails the training gate OPEN and silent.
  IF NOT has_function_privilege('authenticated', 'public.training_gate_inputs()'::regprocedure::oid, 'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on training_gate_inputs() — the training gate would fail OPEN';
  END IF;

  -- THE ASSERTION THAT ACTUALLY EARNS ITS KEEP. Grants can be perfect and every
  -- caller still 500 on the first request, because the OLD body raised 42501
  -- under the service role. Reading proacl cannot see that; only executing can.
  -- Run both as service_role, exactly as the moved call sites will.
  SET LOCAL ROLE service_role;

  SELECT count(*) INTO n FROM public.get_consecutive_streaks(
    '00000000-0000-0000-0000-000000000000'::uuid, NULL, '1900-01-01'::date, '1900-01-02'::date);
  SELECT count(*) INTO n FROM public.get_current_duty_streaks(
    NULL, '00000000-0000-0000-0000-000000000000'::uuid, NULL, '1900-01-01'::date, NULL, NULL);

  RESET ROLE;

  RAISE NOTICE 'streak RPCs closed: authenticated revoked, service_role executes both without raising';
EXCEPTION
  WHEN insufficient_privilege THEN
    RESET ROLE;
    RAISE EXCEPTION 'a streak RPC raised 42501 under service_role — the null-safe is_active_user() pre-check did not take, and every admin call site would break on its first request';
END
$verify$;

COMMIT;
