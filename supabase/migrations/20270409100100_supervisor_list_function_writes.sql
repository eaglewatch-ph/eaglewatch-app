-- pipeline: apply-after-deploy
-- A detachment's supervisor list and allowances are saved through functions: the per-person functions of 20270328110100 are the way the list is saved.
--   detachment_supervisors, detachment_supervisor_allowance: session roles read them; they no longer insert, update or delete rows directly (the four write
--     policies and the grants go). The read policies and SELECT grants are not touched. service_role and the SECURITY DEFINER writers are not affected.
--   apply_supervisor_allowance: the allowance step of the per-person functions; only its owner executes it.
--   sync_detachment_supervisors: saves the first list of a new detachment. A signed-in caller is refused when the detachment already has a list; the check runs
--     after the store_group_renumber advisory lock, so of two first saves only one passes. service_role is as before.
--
-- Apply after the app that saves through the per-person functions is deployed.
--
-- BACKOUT:
--   GRANT INSERT, UPDATE, DELETE ON public.detachment_supervisors, public.detachment_supervisor_allowance TO authenticated;
--   CREATE POLICY again, FOR INSERT / UPDATE / DELETE on detachment_supervisors ("detachment_supervisors: admin_insert", "... admin_update",
--     "... admin_delete") and FOR ALL on detachment_supervisor_allowance ("dsa: admin write"), TO authenticated, with the USING / WITH CHECK clauses of
--     20270328110200_supervisor_write_policies.sql;
--   GRANT EXECUTE ON FUNCTION public.apply_supervisor_allowance(uuid, uuid, text, text, integer, text) TO authenticated, service_role;
--   sync_detachment_supervisors: CREATE OR REPLACE it (same signature, grants, SECURITY DEFINER and SET search_path) with its live body minus the block that
--     begins "IF NOT v_service AND EXISTS".

-- ---- 1. the first list only ------------------------------------------------------------------------------------------------------------------------------------
-- Patched in place on the live body: only the check after the lock is added.
DO $patch$
DECLARE
  v_src    text;
  v_cnt    int;
  v_anchor constant text := '  PERFORM pg_advisory_xact_lock(hashtext(''store_group_renumber''));' || chr(10);
  v_new    constant text := v_anchor
    || '  -- a signed-in caller saves the first list only; checked under the lock, so of two first saves one passes' || chr(10)
    || '  IF NOT v_service AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = p_detachment_id) THEN' || chr(10)
    || '    RAISE EXCEPTION ''This detachment already has a supervisor list. Supervisors are saved one person at a time.'' USING ERRCODE = ''EWT01'';' || chr(10)
    || '  END IF;' || chr(10);
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.sync_detachment_supervisors(uuid,jsonb)'::regprocedure;
  IF strpos(v_src, 'already has a supervisor list') > 0 THEN
    RAISE NOTICE 'supervisor_list_function_writes: sync_detachment_supervisors already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'supervisor_list_function_writes: the sync_detachment_supervisors anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  EXECUTE format($f$CREATE OR REPLACE FUNCTION public.sync_detachment_supervisors(p_detachment_id uuid, p_rows jsonb)
    RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS %L$f$, replace(v_src, v_anchor, v_new));
END
$patch$;
REVOKE ALL ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) TO authenticated, service_role;

-- ---- 2. the allowance step ---------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.apply_supervisor_allowance(uuid, uuid, text, text, integer, text) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 3. no direct session write ----------------------------------------------------------------------------------------------------------------------------------
-- DO-wrapped: a top-level DROP cannot be applied verbatim.
DO $writes$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  DROP POLICY IF EXISTS "detachment_supervisors: admin_insert" ON public.detachment_supervisors;
  DROP POLICY IF EXISTS "detachment_supervisors: admin_update" ON public.detachment_supervisors;
  DROP POLICY IF EXISTS "detachment_supervisors: admin_delete" ON public.detachment_supervisors;
  DROP POLICY IF EXISTS "dsa: admin write" ON public.detachment_supervisor_allowance;

  REVOKE INSERT, UPDATE, DELETE ON public.detachment_supervisors, public.detachment_supervisor_allowance FROM PUBLIC, anon, authenticated;
END
$writes$;

-- Effects check. Problems are collected and raised once.
DO $check$
DECLARE
  problems text[] := '{}';
  t        text;
  r        text;
  v_sync   constant regprocedure := 'public.sync_detachment_supervisors(uuid,jsonb)'::regprocedure;
  v_apply  constant regprocedure := 'public.apply_supervisor_allowance(uuid,uuid,text,text,integer,text)'::regprocedure;
BEGIN
  FOREACH t IN ARRAY ARRAY['detachment_supervisors', 'detachment_supervisor_allowance'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(r, 'public.' || t, 'INSERT, UPDATE, DELETE') OR has_any_column_privilege(r, 'public.' || t, 'INSERT, UPDATE') THEN
        problems := problems || format('%s can still write %s', r, t);
      END IF;
    END LOOP;
    IF NOT has_table_privilege('authenticated', 'public.' || t, 'SELECT') THEN
      problems := problems || format('authenticated lost SELECT on %s', t);
    END IF;
    IF NOT (has_table_privilege('service_role', 'public.' || t, 'INSERT') AND has_table_privilege('service_role', 'public.' || t, 'UPDATE')
            AND has_table_privilege('service_role', 'public.' || t, 'DELETE')) THEN
      problems := problems || format('service_role lost a write on %s', t);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t AND p.cmd <> 'SELECT'
                  AND p.roles && ARRAY['public', 'anon', 'authenticated']::name[]) THEN
      problems := problems || format('a session write policy is left on %s', t);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t AND p.cmd = 'SELECT') THEN
      problems := problems || format('%s has no read policy', t);
    END IF;
  END LOOP;

  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(r, v_apply, 'EXECUTE') THEN
      problems := problems || format('%s can execute apply_supervisor_allowance', r);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sync AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'sync_detachment_supervisors is not SECURITY DEFINER with search_path=public, pg_temp'::text;
  END IF;
  IF NOT (has_function_privilege('authenticated', v_sync, 'EXECUTE') AND has_function_privilege('service_role', v_sync, 'EXECUTE'))
     OR has_function_privilege('anon', v_sync, 'EXECUTE') THEN
    problems := problems || 'sync_detachment_supervisors has the wrong EXECUTE grants'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% supervisor_list_function_writes problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$check$;
