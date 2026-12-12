-- reclassify_employee, audit rows IN THE SAME TRANSACTION (#1808).
--
-- WHY. lib/employees/reclassify.ts used to write the `employee.reclassify` and per-account `user.role.grant` / `user.role.revoke`
-- audit rows from the app AFTER the RPC answered. When the answer was lost after the transaction had committed (timeout, dropped
-- connection, PostgREST 5xx), the app could not know, wrote nothing, and a retry is refused ("already a ..."): the role change
-- had no audit trail and none could ever be backfilled. Here the rows commit with the change or not at all.
--
-- WHAT. A 10-argument overload of public.reclassify_employee: the nine existing parameters plus `p_audit jsonb`.
--   p_audit = { actor_email, actor_role, ip, user_agent, login_update_requested (boolean), app_skipped_accounts ([{account_id, reason}]) }
-- It is a THIN WRAPPER. It validates p_audit, calls the 9-argument function POSITIONALLY (that call can only resolve to the 9-arg
-- one, and it runs in this same transaction), then inserts the audit rows from the jsonb the core returned and returns that jsonb
-- unchanged. The lock order, the stale check, the SA-conflict rules and the login-role logic live ONCE, in 20261112100000; the
-- existing lock proofs (scripts/sql-arms/20261112100000-reclassify-employee-race.mjs) keep covering that single body.
--
-- WHY NO PARAMETER DEFAULTS. PostgREST matches a function that has no defaulted parameters only when the request's JSON keys equal
-- its FULL parameter set. So the old app's 9-key call matches only the 9-arg function and the new app's 10-key call matches only the
-- 10-arg one: there is no PGRST203 ("could not choose the best candidate") in the deploy window, while both app versions work.
-- The cost: a 10-key call that leaves one key out gets PGRST202 (documented trap). The parameter NAMES are a contract with
-- lib/employees/reclassify.ts (a unit test compares them with the keys the app sends).
--
-- DEPLOY ORDER. Apply this migration on prod (owner's explicit go; dry run in begin/rollback first), verify the effect and the
-- PostgREST schema cache, THEN merge the app code. The old app code keeps working against the 9-arg function throughout.
--
-- FOLLOW-UP (not this migration). The 9-arg function stays as the core and stays callable by service_role WITHOUT audit rows. After
-- the deploy, move it out of PostgREST's reach (a non-exposed schema, or a rename plus an updated wrapper). An instant app rollback
-- to pre-#1808 code would then fail with PGRST202.
--
-- VALIDATION happens BEFORE the core runs. Every refusal is RAISE ... ERRCODE 'P0001' with the CONSTANT message
-- 'reclassify_bad_audit' (no payload value in MESSAGE or DETAIL, h14), so the app maps it to fixed text. An actor_role outside the
-- audit_log CHECK set raises 23514 at the insert and rolls the whole change back (fail closed). This RPC has only human admin
-- callers, so 'anonymous' and 'system' (the audit-log.ts fallbacks) are refused rather than recorded.
--
-- ORDER OF ROWS. Each row carries created_at = clock_timestamp(): now() would stamp every row with the transaction start, and the
-- audit page orders by created_at alone. The order matches what the app wrote: employee.reclassify first (with the app-skipped
-- accounts, then the core's skipped accounts), then per processed account user.role.grant (roles added) and user.role.revoke
-- (roles removed). added / removed are computed from the core's before/after arrays (never from a possibly NULL profiles.roles),
-- in after's / before's order, with the same semantics as TS Array.filter.
--
-- SECURITY INVOKER (service_role needs INSERT on audit_log and the grants of the core), search_path pinned (h33), EXECUTE revoked from
-- PUBLIC, anon, authenticated and granted to service_role only (h28), on the 10-arg signature. The 9-arg keeps its own grants.

CREATE OR REPLACE FUNCTION public.reclassify_employee(
  p_employee_id              uuid,
  p_expected_type            text,
  p_to_type                  text,
  p_reason                   text,
  p_changed_by               uuid,
  p_update_login_account_ids uuid[],
  p_detachment_id            uuid,
  p_slot_position            text,
  p_context_detachment_id    uuid,
  p_audit                    jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_bad_audit CONSTANT text := 'reclassify_bad_audit';
  v_actor_role  text;
  v_app_skipped jsonb;
  v_reason      text := nullif(btrim(p_reason), '');
  v_ret         jsonb;
  v_actor_email text;
  v_ip          text;
  v_ua          text;
  v_role        jsonb;
  v_before      jsonb;
  v_after       jsonb;
  v_added       jsonb;
  v_removed     jsonb;
BEGIN
  -- 1. validate p_audit (all refusals constant, nothing written, the core not yet called)
  IF jsonb_typeof(p_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  IF p_changed_by IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  IF jsonb_typeof(p_audit -> 'actor_role') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  v_actor_role := p_audit ->> 'actor_role';
  IF v_actor_role IN ('anonymous', 'system') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  IF jsonb_typeof(p_audit -> 'login_update_requested') IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  v_app_skipped := p_audit -> 'app_skipped_accounts';
  IF v_app_skipped IS NULL OR jsonb_typeof(v_app_skipped) = 'null' THEN
    v_app_skipped := '[]'::jsonb;
  ELSIF jsonb_typeof(v_app_skipped) <> 'array' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = c_bad_audit;
  END IF;
  v_actor_email := lower(p_audit ->> 'actor_email');
  v_ip          := p_audit ->> 'ip';
  v_ua          := p_audit ->> 'user_agent';

  -- 2. the change itself: the 9-arg core, positionally, in this transaction
  v_ret := public.reclassify_employee(p_employee_id, p_expected_type, p_to_type, p_reason, p_changed_by,
                                      p_update_login_account_ids, p_detachment_id, p_slot_position, p_context_detachment_id);

  -- 3. the audit rows, in the order the app used to write them
  INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
  VALUES (
    clock_timestamp(), p_changed_by, v_actor_email, v_actor_role, 'employee.reclassify', 'employee', p_employee_id::text, v_ip, v_ua,
    jsonb_build_object(
      'from_type',              v_ret -> 'from_type',
      'to_type',                v_ret -> 'to_type',
      'direction',              v_ret -> 'direction',
      'position',               v_ret -> 'position',
      'detachment_id',          coalesce(p_detachment_id, p_context_detachment_id),
      'slots_removed',          jsonb_array_length(v_ret -> 'slots_removed'),
      'slot_added',             jsonb_typeof(v_ret -> 'slot_added') = 'object',
      'reason',                 v_reason,
      'login_update_requested', p_audit -> 'login_update_requested',
      'accounts_updated',       jsonb_array_length(v_ret -> 'roles'),
      'skipped_accounts',
        (SELECT coalesce(jsonb_agg(jsonb_build_object('account_id', s.e -> 'account_id', 'reason', s.e -> 'reason') ORDER BY s.src, s.ord), '[]'::jsonb)
           FROM (SELECT 1 AS src, a.ord, a.e FROM jsonb_array_elements(v_app_skipped) WITH ORDINALITY AS a(e, ord)
                 UNION ALL
                 SELECT 2, c.ord, c.e FROM jsonb_array_elements(v_ret -> 'skipped_accounts') WITH ORDINALITY AS c(e, ord)) s)
    )
  );

  FOR v_role IN
    SELECT r.e FROM jsonb_array_elements(v_ret -> 'roles') WITH ORDINALITY AS r(e, ord) ORDER BY r.ord
  LOOP
    v_before := coalesce(v_role -> 'before', '[]'::jsonb);
    v_after  := coalesce(v_role -> 'after',  '[]'::jsonb);
    SELECT coalesce(jsonb_agg(x.v ORDER BY x.ord), '[]'::jsonb) INTO v_added
      FROM jsonb_array_elements_text(v_after) WITH ORDINALITY AS x(v, ord)
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_before) AS b(v) WHERE b.v = x.v);
    SELECT coalesce(jsonb_agg(x.v ORDER BY x.ord), '[]'::jsonb) INTO v_removed
      FROM jsonb_array_elements_text(v_before) WITH ORDINALITY AS x(v, ord)
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_after) AS a(v) WHERE a.v = x.v);

    IF jsonb_array_length(v_added) > 0 THEN
      INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
      VALUES (
        clock_timestamp(), p_changed_by, v_actor_email, v_actor_role, 'user.role.grant', 'profile', v_role ->> 'account_id', v_ip, v_ua,
        jsonb_build_object('added', v_added, 'before', v_before, 'after', v_after,
                           'source', 'employee_reclassify', 'employee_id', p_employee_id));
    END IF;
    IF jsonb_array_length(v_removed) > 0 THEN
      INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
      VALUES (
        clock_timestamp(), p_changed_by, v_actor_email, v_actor_role, 'user.role.revoke', 'profile', v_role ->> 'account_id', v_ip, v_ua,
        jsonb_build_object('removed', v_removed, 'before', v_before, 'after', v_after,
                           'source', 'employee_reclassify', 'employee_id', p_employee_id));
    END IF;
  END LOOP;

  RETURN v_ret;
END
$$;

REVOKE ALL ON FUNCTION public.reclassify_employee(uuid, text, text, text, uuid, uuid[], uuid, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclassify_employee(uuid, text, text, text, uuid, uuid[], uuid, text, uuid, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
