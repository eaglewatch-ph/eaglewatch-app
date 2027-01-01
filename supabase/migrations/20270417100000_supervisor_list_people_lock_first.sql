-- sync_detachment_supervisors (the first supervisor list of a new detachment) locks the listed people before the detachment row.
--
-- reclassify_employee locks the employee, then the detachment. sync_detachment_supervisors locked the detachment first and reached the employee
-- only through the foreign key of its insert. With no gapless client the two share no advisory lock, so a list and a role change for one person
-- at one detachment could wait for each other and Postgres ended one of them (40P01, issue 780). Now both take the person first.
--
-- FOR KEY SHARE is the lock the foreign key takes anyway: it waits for a role change or a filing that holds the employee row, and for nothing
-- that only edits other columns. ORDER BY id: one order for every list.
--
-- A signed-in caller whose detachment already has a list is refused before the people are locked, as it was before this file: waiting for a person
-- first would hold the store_group_renumber lock against a permanent-out filing that holds this person and needs that lock. The same refusal under
-- the detachment lock stays the deciding one. Nothing else in the function changes.
--
-- BACKOUT: CREATE OR REPLACE the function (same signature, grants, SECURITY DEFINER and SET search_path) with its live body minus the added lines.
DO $patch$
DECLARE
  v_src    text;
  v_cnt    int;
  v_anchor constant text :=
       '  -- every caller locks the detachment row, so a promotion to this detachment is saved before this save or waits for it' || chr(10)
    || '  PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;' || chr(10);
  v_new    constant text :=
       '  -- a list that is already there is refused before anyone is waited for; checked again under the detachment lock below' || chr(10)
    || '  IF NOT v_service AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds WHERE ds.detachment_id = p_detachment_id) THEN' || chr(10)
    || '    RAISE EXCEPTION ''This detachment already has a supervisor list. Supervisors are saved one person at a time.'' USING ERRCODE = ''EWT01'';' || chr(10)
    || '  END IF;' || chr(10)
    || '  -- the listed people before the detachment row: the order of reclassify_employee, so the two wait in line instead of for each other' || chr(10)
    || '  PERFORM 1 FROM public.employees e' || chr(10)
    || '    WHERE e.id IN (SELECT (t.elem->>''employee_id'')::uuid FROM jsonb_array_elements(coalesce(p_rows, ''[]''::jsonb)) AS t(elem))' || chr(10)
    || '    ORDER BY e.id FOR KEY SHARE;' || chr(10)
    || v_anchor;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.sync_detachment_supervisors(uuid,jsonb)'::regprocedure;
  IF strpos(v_src, v_new) > 0 THEN
    RAISE NOTICE 'supervisor_list_people_lock_first: sync_detachment_supervisors already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'supervisor_list_people_lock_first: the sync_detachment_supervisors anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  EXECUTE format($f$CREATE OR REPLACE FUNCTION public.sync_detachment_supervisors(p_detachment_id uuid, p_rows jsonb)
    RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS %L$f$, replace(v_src, v_anchor, v_new));
END
$patch$;
REVOKE ALL ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) TO authenticated, service_role;

-- Effects check. Problems are collected and raised once.
DO $check$
DECLARE
  problems text[] := '{}';
  v_sync   constant regprocedure := 'public.sync_detachment_supervisors(uuid,jsonb)'::regprocedure;
  v_src    text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_sync;
  IF strpos(v_src, 'ORDER BY e.id FOR KEY SHARE;') = 0
     OR strpos(v_src, 'ORDER BY e.id FOR KEY SHARE;') > strpos(v_src, 'FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;') THEN
    problems := problems || 'sync_detachment_supervisors does not lock the listed people before the detachment'::text;
  END IF;
  IF strpos(v_src, 'already has a supervisor list') = 0
     OR strpos(v_src, 'already has a supervisor list') > strpos(v_src, 'ORDER BY e.id FOR KEY SHARE;')
     OR strpos(substr(v_src, strpos(v_src, 'FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;')), 'already has a supervisor list') = 0 THEN
    problems := problems || 'sync_detachment_supervisors does not refuse an existing list both before the people lock and under the detachment lock'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sync AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'sync_detachment_supervisors is not SECURITY DEFINER with search_path=public, pg_temp'::text;
  END IF;
  IF NOT (has_function_privilege('authenticated', v_sync, 'EXECUTE') AND has_function_privilege('service_role', v_sync, 'EXECUTE'))
     OR has_function_privilege('anon', v_sync, 'EXECUTE') THEN
    problems := problems || 'sync_detachment_supervisors has the wrong EXECUTE grants'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% supervisor_list_people_lock_first problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$check$;
