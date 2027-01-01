-- supabase/migrations/20270407104300_clear_training_cadence_override.sql
--
-- Clearing one refresher setting (training_cadence_overrides): the last check and the delete in one database step.
--
-- WHY. The admin confirms a box that says what resumes once the setting is gone and how many guards that touches, and both come from OTHER rows. The app
-- re-read them and then sent a separate DELETE, so a rule saved between the two was not seen: the box could say no guard is affected and the clear still make
-- guards overdue.
--
-- INPUTS of the box's counts (all of them):
--   held still and compared here: the module defaults, the override rows, the target site's client, the due-soon window (app_settings).
--   left out on purpose: live completions (a guard finishing a module or being reopened), guards' site and status, and the clock. They move by themselves all
--   day, are not refresher rules, and at worst shift a count by the guards who changed at that moment. Also left out: which sites belong to a client-wide
--   target (an admin's site edit, not a refresher rule; it shifts a count by the guards of the site that moved).
--
-- public.clear_training_cadence_override(p_override_id, p_curriculum_id, p_rules) RETURNS text: 'cleared' | 'changed'.
-- p_rules is what the box was computed from: { client_id, due_soon_value, modules: [{id, value, unit}],
--   overrides: [{id, module_id, detachment_id, client_id, mode, value, unit}] }. due_soon_value is the stored text, null when no row; the app parses it.
-- It holds those inputs still (site row, training_modules, training_cadence_overrides, the window's app_settings row), compares them with the live rows and
-- deletes the override only when nothing differs. SECURITY INVOKER, service role only.
--
-- The app calls the function, so this file goes live before the code that uses it.
--
-- ROLLBACK (after the app is back on its own DELETE):
--   do $rb$ begin execute 'drop function if exists public.clear_training_cadence_override(uuid, uuid, jsonb)'; end $rb$;

CREATE OR REPLACE FUNCTION public.clear_training_cadence_override(p_override_id uuid, p_curriculum_id uuid, p_rules jsonb)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '3s'
AS $function$
DECLARE
  v_det    uuid;
  v_client uuid;
  v_window text;
  v_rows   bigint;
BEGIN
  -- Lock order: the site row, then training_modules, then training_cadence_overrides, then the window's app_settings row. The site merge function locks the site
  -- row first and then writes the overrides, and deleting a module cascades from training_modules to the overrides, so this order cannot deadlock with either.
  -- Saving the window writes app_settings alone.
  SELECT o.detachment_id, o.client_id INTO v_det, v_client
    FROM public.training_cadence_overrides o WHERE o.id = p_override_id AND o.curriculum_id = p_curriculum_id;
  IF NOT FOUND THEN
    RETURN 'changed';
  END IF;
  IF v_det IS NOT NULL THEN
    SELECT d.client_id INTO v_client FROM public.detachments d WHERE d.id = v_det FOR SHARE;
  END IF;

  LOCK TABLE public.training_modules IN SHARE MODE;
  LOCK TABLE public.training_cadence_overrides IN SHARE ROW EXCLUSIVE MODE;
  SELECT s.value INTO v_window FROM public.app_settings s WHERE s.key = 'training.refresher_due_soon_days' FOR SHARE;
  -- No row cannot be row-locked, and the first save inserts it: hold the table and look again.
  IF NOT FOUND THEN
    LOCK TABLE public.app_settings IN SHARE MODE;
    SELECT s.value INTO v_window FROM public.app_settings s WHERE s.key = 'training.refresher_due_soon_days';
  END IF;

  -- This function must stay VOLATILE: under READ COMMITTED each statement then takes a fresh snapshot, so the comparison below sees whatever was committed
  -- while the locks were awaited.
  IF jsonb_typeof(p_rules -> 'modules') IS DISTINCT FROM 'array' OR jsonb_typeof(p_rules -> 'overrides') IS DISTINCT FROM 'array' THEN
    RETURN 'changed';
  END IF;
  -- A missing key is not "no window saved": only a JSON null says that.
  IF NOT (p_rules ? 'due_soon_value') OR (p_rules ->> 'due_soon_value') IS DISTINCT FROM v_window THEN
    RETURN 'changed';
  END IF;
  IF v_client IS DISTINCT FROM (p_rules ->> 'client_id')::uuid
     OR EXISTS (
       (SELECT m.id, m.refresher_interval_value, m.refresher_interval_unit FROM public.training_modules m WHERE m.curriculum_id = p_curriculum_id
        EXCEPT
        SELECT x.id, x.value, x.unit FROM jsonb_to_recordset(p_rules -> 'modules') AS x(id uuid, value integer, unit text))
       UNION ALL
       (SELECT x.id, x.value, x.unit FROM jsonb_to_recordset(p_rules -> 'modules') AS x(id uuid, value integer, unit text)
        EXCEPT
        SELECT m.id, m.refresher_interval_value, m.refresher_interval_unit FROM public.training_modules m WHERE m.curriculum_id = p_curriculum_id))
     OR EXISTS (
       (SELECT o.id, o.module_id, o.detachment_id, o.client_id, o.mode, o.refresher_interval_value, o.refresher_interval_unit
          FROM public.training_cadence_overrides o WHERE o.curriculum_id = p_curriculum_id
        EXCEPT
        SELECT x.id, x.module_id, x.detachment_id, x.client_id, x.mode, x.value, x.unit
          FROM jsonb_to_recordset(p_rules -> 'overrides') AS x(id uuid, module_id uuid, detachment_id uuid, client_id uuid, mode text, value integer, unit text))
       UNION ALL
       (SELECT x.id, x.module_id, x.detachment_id, x.client_id, x.mode, x.value, x.unit
          FROM jsonb_to_recordset(p_rules -> 'overrides') AS x(id uuid, module_id uuid, detachment_id uuid, client_id uuid, mode text, value integer, unit text)
        EXCEPT
        SELECT o.id, o.module_id, o.detachment_id, o.client_id, o.mode, o.refresher_interval_value, o.refresher_interval_unit
          FROM public.training_cadence_overrides o WHERE o.curriculum_id = p_curriculum_id)) THEN
    RETURN 'changed';
  END IF;

  DELETE FROM public.training_cadence_overrides o WHERE o.id = p_override_id AND o.curriculum_id = p_curriculum_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN CASE WHEN v_rows = 1 THEN 'cleared' ELSE 'changed' END;
END;
$function$;
COMMENT ON FUNCTION public.clear_training_cadence_override(uuid, uuid, jsonb) IS
  'Deletes one refresher setting only if the refresher rules and due-soon window its confirm box was computed from are still the stored ones: cleared | changed. Service role only.';
REVOKE EXECUTE ON FUNCTION public.clear_training_cadence_override(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_training_cadence_override(uuid, uuid, jsonb) TO service_role;

-- Postconditions (shape only: they read what this file just wrote, so an empty database satisfies them).
do $post$
declare
  v_sig constant text := 'public.clear_training_cadence_override(uuid, uuid, jsonb)';
begin
  if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE')
     or has_function_privilege('public', v_sig, 'EXECUTE') or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
    raise exception 'clear_training_cadence_override grants are not service_role only';
  end if;
  if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(v_sig) and not p.prosecdef and p.provolatile = 'v') then
    raise exception 'clear_training_cadence_override is not a VOLATILE SECURITY INVOKER function';
  end if;
end
$post$;
