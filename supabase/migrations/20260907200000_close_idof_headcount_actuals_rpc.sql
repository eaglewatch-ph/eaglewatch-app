-- Close the last definer RPC in this repo that any signed-in guard could call
-- directly: get_idof_headcount_actuals.
--
-- 20260907120000 triaged it and deliberately left it open, with the right
-- reason: "real exposure, but NOT fixable grant-only". This is the follow-up it
-- asked for — the body change first, then the revoke, in one migration, with
-- the single call site moved to the service key ahead of it.
--
-- ---------------------------------------------------------------------------
-- WHAT THE GRANT ACTUALLY BOUGHT AN ATTACKER — MEASURED ON PRODUCTION
-- ---------------------------------------------------------------------------
-- The function aggregates dtr_entries into a distinct on-duty guard count per
-- detachment per day. Both of its parameters are a date FILTER, not a scope,
-- and the only gate in the body is `is_active_user()` — which asks "is this
-- account active", a question every one of the ~638 plain guard logins answers
-- yes to. It is not an authorization check.
--
-- Impersonating a real active plain guard (roles = {guard}) on production:
--
--   get_idof_headcount_actuals('1900-01-01','2100-01-01')  ->  16,170 rows
--       202 detachments x 134 days, the agency's whole daily deployment
--       posture, identical to what a super-admin sees.
--   select from dtr_entries directly, same window                ->  0 rows
--       RLS on the underlying table does its job. The definer RPC was the
--       way around it.
--
-- So any guard could POST /rest/v1/rpc/get_idof_headcount_actuals with two
-- dates and read headcounts the app never shows them. Read-only, but it is the
-- staffing level of every client site the agency serves.
--
-- ---------------------------------------------------------------------------
-- THE BODY CHANGE IS LOAD-BEARING — GRANTS ALONE WOULD BREAK THE ONLY CALLER
-- ---------------------------------------------------------------------------
-- The body opens with a BARE `if not public.is_active_user()`. Under the
-- service role `auth.uid()` is NULL, `is_active_user()` returns false, and the
-- function raises 42501 — at the admin caller. Measured on production against
-- the live body: `set local role service_role` then calling it gives
-- `42501 Not authorized`. (So does a plain `postgres` call.) Revoking
-- `authenticated` and moving the caller WITHOUT this change would have closed
-- the hole and taken the anomaly card down at the same time — and quietly,
-- because loadManhourChangeFlagged() swallows a DB error into `null` and the
-- card renders as merely "unavailable".
--
-- The null-safe pre-check below is the same p0 pattern 20260907150000 used for
-- the two streak RPCs, and ten sibling functions already carry.
--
-- It is defence in depth, not the gate: once EXECUTE is service_role-only, no
-- anonymous or signed-in caller reaches the body at all. That distinction
-- matters, because `if auth.uid() is not null and not is_active_user()` never
-- fires for anon — a finding elsewhere in this workstream. It is safe here ONLY
-- because the grant closes that door first (anon has been revoked on this
-- function since 20260707160000, and PUBLIC is revoked below by name).
--
-- ---------------------------------------------------------------------------
-- THE ONE CALL SITE, AND WHY THE SERVICE KEY IS RIGHT FOR IT
-- ---------------------------------------------------------------------------
--   lib/dashboard/anomalies/rules/manhour-change-without-idof.ts
--     The "Manhour change without IDOF" anomaly. It is deliberately ORG-WIDE —
--     it aggregates every participating detachment — which is exactly what made
--     the grant a hole, because a plain guard could issue the identical call.
--     Its two surfaces are both admin-gated already: the Anomalies card, whose
--     rules are filtered by canSeeClassification() against getAdminAccess(), and
--     the drill page app/dashboard/admin/anomalies/manhour-change-without-idof,
--     which is requireAdmin() with a redirect. The RPC used to bypass both.
--     Only the RPC moved to createAdminClient(); the detachments, idof_entries,
--     guard_soundoffs and holidays reads in the same function stay on the
--     session client, so RLS still applies to them.
--
-- DEPLOY ORDER: deploy the code first, then apply this. In the gap the card
-- shows this one rule as "unavailable" (the new caller hits the old bare gate);
-- in the reverse order it shows the same thing (the old caller has lost the
-- grant). Neither is destructive and neither is silent to an admin looking at
-- the card, but code-first is the shorter window and matches 20260907150000.
--
-- ---------------------------------------------------------------------------
-- ci_delivery_status — VERIFIED, AND IT IS NOT A FINDING. DO NOT REVOKE IT.
-- ---------------------------------------------------------------------------
-- 20260907120000 left it as "NOT OURS TO CLOSE — no caller exists in this repo".
-- The caller has now been found and read, on the in-flight `ci-stats` branch
-- (supabase/migrations/20260905130000_ci_stats_rpc.sql, unmerged; the function
-- itself is already live on production). The verdict is that its `authenticated`
-- grant is LOAD-BEARING and the exposure is not reachable:
--
--   * It is called from inside ci_stats_base, which is SECURITY INVOKER on
--     purpose so that critical-incident RLS decides which rows exist. A nested
--     call from an INVOKER function runs as the invoking role, so revoking
--     `authenticated` would break the Critical Incident statistics page for
--     every SA, supervisor and admin who loads it. Every TS call site
--     (lib/ci-stats/query.ts, reached from the stats page and its three server
--     actions) passes the SESSION client, deliberately — moving them to the
--     service key would hand every SA the whole organisation's incidents and
--     undo that branch's own visibility work.
--   * The oracle needs a provider_message_id the caller already holds, and it
--     returns one derived word (the delivery event type) — never a recipient
--     address or a bounce message. On production a plain guard can read message
--     ids from nowhere: email_send_log and email_delivery_events are both
--     "admin read" (super_admin / department_manager only) and
--     sa_critical_incidents is submitted_by / assigned_to / admin|supervisor.
--     The only roles that can obtain an id are the ones that can already read
--     email_delivery_events directly.
--
-- That closes the September definer-grant audit. Anything further on this
-- function belongs to the ci-stats branch, not here.
-- ---------------------------------------------------------------------------

BEGIN;

-- CREATE OR REPLACE preserves privileges, so the REVOKE below is what closes
-- this; the replace is only here for the null-safe gate. The query is otherwise
-- byte-identical to the live definition (checked against pg_get_functiondef on
-- production and against 20260707160000 — no drift between them).
CREATE OR REPLACE FUNCTION public.get_idof_headcount_actuals(
  p_start date,
  p_end   date
) RETURNS TABLE (
  detachment_id uuid,
  work_date     date,
  present_count integer
)
LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = public
AS $function$
begin
  -- Null-safe: the service role has no auth.uid(), and EXECUTE is now
  -- service_role-only, so this gate applies to logged-in callers if the grant
  -- is ever widened again.
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  return query
    select d.detachment_id, d.work_date, count(distinct d.guard_id)::int as present_count
    from public.dtr_entries d
    where d.detachment_id is not null
      and d.status = 'present'
      and d.work_date between p_start and p_end
    group by d.detachment_id, d.work_date;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.get_idof_headcount_actuals(date, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_idof_headcount_actuals(date, date) TO service_role;

-- replay-ok: the date window below is a fixed 1900 pair chosen so the call
-- matches zero rows and answers the "does the body raise under service_role"
-- question without reading real data; there are no production ids in this file.
-- Everything it touches (the function, dtr_entries, training_gate_inputs, the
-- service_role role) is created by earlier migrations, so it replays from zero.
DO $verify$
DECLARE
  v_oid oid := 'public.get_idof_headcount_actuals(date, date)'::regprocedure::oid;
  n     bigint;
BEGIN
  IF has_function_privilege('anon', v_oid, 'execute') THEN
    RAISE EXCEPTION 'anon can still execute get_idof_headcount_actuals';
  END IF;
  IF has_function_privilege('authenticated', v_oid, 'execute') THEN
    RAISE EXCEPTION 'authenticated can still execute get_idof_headcount_actuals — a plain guard could still read every detachment''s daily headcount';
  END IF;
  IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
    RAISE EXCEPTION 'service_role lost execute on get_idof_headcount_actuals — the moved anomaly call site would break';
  END IF;

  -- POSITIVE CONTROL. Every assertion above passes for the WRONG reason if
  -- has_function_privilege is answering about roles that do not exist.
  -- training_gate_inputs() must never be revoked: middleware.ts discards its
  -- error, so revoking it fails the training gate OPEN and silent.
  IF NOT has_function_privilege('authenticated', 'public.training_gate_inputs()'::regprocedure::oid, 'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on training_gate_inputs() — the training gate would fail OPEN';
  END IF;

  -- THE ASSERTION THAT ACTUALLY EARNS ITS KEEP. The grants can be perfect and
  -- the caller still fail on its first request, because the OLD body raised
  -- 42501 under the service role. Reading proacl cannot see that; only
  -- executing can. Run it exactly as the moved call site will.
  SET LOCAL ROLE service_role;
  SELECT count(*) INTO n FROM public.get_idof_headcount_actuals('1900-01-01'::date, '1900-01-02'::date);
  RESET ROLE;

  RAISE NOTICE 'get_idof_headcount_actuals closed: authenticated revoked, service_role executes it without raising';
EXCEPTION
  WHEN insufficient_privilege THEN
    RESET ROLE;
    RAISE EXCEPTION 'get_idof_headcount_actuals raised 42501 under service_role — the null-safe is_active_user() pre-check did not take, and the anomaly card would go unavailable on its first request';
END
$verify$;

COMMIT;
