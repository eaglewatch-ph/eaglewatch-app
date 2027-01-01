-- pipeline: apply-after-deploy
-- Column grants of public.profiles and public.mcdo_stores: logins read the columns the screens need; contact details are read by the server.
--
--   profiles      12 columns open to logins (names, roles, status, classifications, form and accessibility stamps)
--   mcdo_stores   18 columns open to logins (store identity, names, import and edit stamps)
--   mcdo_stores_read       requires an active account
--   ci_assignable_users()  names an account by full_name, else first and last name, else a fixed text
--
-- The service role keeps every column. Insert, update and delete grants and all other rules are unchanged; no data change.
-- A column added to either table later is closed to logins until a migration opens it. The app side of the list is TABLES in
-- scripts/check-private-column-reads.mjs.
-- APPLY: only after the deploy that carries the matching application code is live.
-- LOCKS: ALTER POLICY takes ACCESS EXCLUSIVE on mcdo_stores, capped at 2 s, and 20 s for the transaction. A time-out applies nothing.
-- Proof: supabase/tests/rls_account_contact_columns.test.sql.
--
-- BACKOUT: run the block below FIRST, then revert the application code.
-- backout begins
-- DO $backout$
-- BEGIN
--   PERFORM set_config('lock_timeout', '2s', true);
--   PERFORM set_config('transaction_timeout', '20s', true);
--   GRANT SELECT ON public.profiles TO authenticated;
--   GRANT SELECT ON public.mcdo_stores TO authenticated;
--   ALTER POLICY mcdo_stores_read ON public.mcdo_stores USING (true);
-- END $backout$;
-- backout ends
-- ci_assignable_users() stays as replaced by this file: it works under either grant state.

-- admin-tier-ok: ci_assignable_users — the 'admin' literal is the tag the function returns; the role test itself is has_admin_tier_role(roles)
DO $unit$
DECLARE
  v_open_profiles constant text[] := ARRAY[
    'id', 'full_name', 'first_name', 'middle_name', 'last_name', 'suffix', 'roles', 'status',
    'admin_classifications', 'manager_classifications', 'profile_form_submitted_at', 'last_accessibility_at'];
  v_open_stores constant text[] := ARRAY[
    'id', 'store_code', 'store_name', 'region', 'pc', 'om_name', 'oc_name', 'rgm_name', 'source_quarter', 'last_imported_at',
    'manually_edited', 'edited_by', 'edited_at', 'detachment_id', 'created_at', 'updated_at', 'agency', 'closed_at'];
  v_problems text[] := '{}';
  v_probe    text[] := '{}';
  v_rec      record;
  v_col      record;
  v_open     text[];
  v_extra    text;
  v_missing  text;
  v_state    text;
  v_fn       record;
  v_role     constant text := current_setting('role');
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  -- pg_policies prints a rule's names without "public." only when public is on the path; the text compared below relies on it.
  PERFORM set_config('search_path', 'public, pg_temp', true);

  -- First: the one caller-rights function a login runs that named a column closed below.
  CREATE OR REPLACE FUNCTION public.ci_assignable_users()
   RETURNS TABLE(id uuid, name text, role_tag text)
   LANGUAGE sql
   STABLE
   SECURITY INVOKER
   SET search_path TO 'public'
  AS $function$
    select p.id,
           coalesce(nullif(btrim(p.full_name), ''),
                    nullif(btrim(concat_ws(' ', nullif(btrim(p.first_name), ''), nullif(btrim(p.last_name), ''))), ''),
                    '(unnamed)') as name,
           case when public.has_admin_tier_role(p.roles) then 'admin' else 'sa' end as role_tag
    from public.profiles p
    where p.status = 'active'
      and (public.has_admin_tier_role(p.roles) or p.roles @> array['sa'::text])
    order by 3, 2;
  $function$;

  REVOKE SELECT ON public.profiles FROM authenticated;
  GRANT SELECT (
    id, full_name, first_name, middle_name, last_name, suffix, roles, status,
    admin_classifications, manager_classifications, profile_form_submitted_at, last_accessibility_at
  ) ON public.profiles TO authenticated;

  REVOKE SELECT ON public.mcdo_stores FROM authenticated;
  GRANT SELECT (
    id, store_code, store_name, region, pc, om_name, oc_name, rgm_name, source_quarter, last_imported_at,
    manually_edited, edited_by, edited_at, detachment_id, created_at, updated_at, agency, closed_at
  ) ON public.mcdo_stores TO authenticated;

  ALTER POLICY mcdo_stores_read ON public.mcdo_stores
    USING ((SELECT public.is_active_user()));

  -- Post-conditions, accumulated and raised once.
  FOR v_rec IN
    SELECT t.tbl, format('public.%I', t.tbl)::regclass AS rel
      FROM unnest(ARRAY['profiles', 'mcdo_stores']) AS t(tbl)
  LOOP
    v_open := CASE v_rec.tbl WHEN 'profiles' THEN v_open_profiles ELSE v_open_stores END;

    -- The columns a login can read are exactly the open list.
    SELECT string_agg(a.attname::text, ' ' ORDER BY a.attname) INTO v_extra
      FROM pg_attribute a
     WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname::text <> ALL (v_open)
       AND has_column_privilege('authenticated', v_rec.rel, a.attnum, 'SELECT');
    SELECT string_agg(o.col, ' ' ORDER BY o.col) INTO v_missing
      FROM unnest(v_open) AS o(col)
      LEFT JOIN pg_attribute a ON a.attrelid = v_rec.rel AND a.attname = o.col AND a.attnum > 0 AND NOT a.attisdropped
     WHERE a.attnum IS NULL OR NOT has_column_privilege('authenticated', v_rec.rel, a.attnum, 'SELECT');
    IF v_extra IS NOT NULL THEN
      v_problems := v_problems || format('%s: a login still reads %s', v_rec.rel, v_extra);
    END IF;
    IF v_missing IS NOT NULL THEN
      v_problems := v_problems || format('%s: a login does not read %s', v_rec.rel, v_missing);
    END IF;
    IF has_table_privilege('authenticated', v_rec.rel, 'SELECT') THEN
      v_problems := v_problems || format('%s: a table-wide SELECT is left for authenticated', v_rec.rel);
    END IF;

    IF has_table_privilege('anon', v_rec.rel, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege('anon', v_rec.rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      v_problems := v_problems || format('%s: anon holds a privilege', v_rec.rel);
    END IF;

    SELECT string_agg(a.attname::text, ' ' ORDER BY a.attname) INTO v_missing
      FROM pg_attribute a
     WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT has_column_privilege('service_role', v_rec.rel, a.attnum, 'SELECT');
    IF v_missing IS NOT NULL THEN
      v_problems := v_problems || format('%s: the service role does not read %s', v_rec.rel, v_missing);
    END IF;

    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = v_rec.rel) THEN
      v_problems := v_problems || format('%s: row level security is off', v_rec.rel);
    END IF;

    -- A rule of any command, on any table, that names a closed column would refuse its whole command.
    FOR v_col IN
      SELECT DISTINCT p.polrelid::regclass::text AS tbl, p.polname::text AS pol, a.attname::text AS col
        FROM pg_depend d
        JOIN pg_policy p ON p.oid = d.objid AND d.classid = 'pg_policy'::regclass
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
       WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = v_rec.rel AND d.refobjsubid > 0
         AND a.attname::text <> ALL (v_open)
       ORDER BY 1, 2, 3
    LOOP
      v_problems := v_problems || format('policy %s on %s names %s.%s', v_col.pol, v_col.tbl, v_rec.rel, v_col.col);
    END LOOP;

    -- A view that names a closed column goes dark (caller rights) or is not reached by the revoke (owner rights).
    -- Accepted only when no login and no visitor can select any of its columns.
    FOR v_col IN
      SELECT DISTINCT v.oid::regclass::text AS vw, a.attname::text AS col
        FROM pg_depend d
        JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
        JOIN pg_class v ON v.oid = r.ev_class
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
       WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = v_rec.rel AND d.refobjsubid > 0
         AND v.oid <> v_rec.rel
         AND a.attname::text <> ALL (v_open)
         AND (has_any_column_privilege('authenticated', v.oid, 'SELECT') OR has_any_column_privilege('anon', v.oid, 'SELECT'))
       ORDER BY 1, 2
    LOOP
      v_problems := v_problems || format('view %s names %s.%s and a session role can select from it', v_col.vw, v_rec.rel, v_col.col);
    END LOOP;

    -- One real read per column as a login. Results are kept in v_probe, because the role is back before they are judged.
    -- The handler hides nothing: every code other than the expected one, a lock time-out included, is listed and stops the file.
    FOR v_col IN
      SELECT a.attname::text AS col FROM pg_attribute a
       WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum
    LOOP
      v_state := 'answered';
      PERFORM set_config('role', 'authenticated', true);
      BEGIN
        EXECUTE format('SELECT %I FROM %s LIMIT 1', v_col.col, v_rec.rel);
      EXCEPTION WHEN OTHERS THEN
        v_state := SQLSTATE;
      END;
      PERFORM set_config('role', v_role, true);
      IF v_state <> (CASE WHEN v_col.col = ANY (v_open) THEN 'answered' ELSE '42501' END) THEN
        v_probe := v_probe || format('%s.%s: a read as authenticated gave %s', v_rec.rel, v_col.col, v_state);
      END IF;
    END LOOP;
  END LOOP;
  v_problems := v_problems || v_probe;

  IF NOT (has_table_privilege('authenticated', 'public.profiles', 'INSERT')
          AND has_table_privilege('authenticated', 'public.profiles', 'UPDATE')
          AND has_table_privilege('authenticated', 'public.profiles', 'DELETE')) THEN
    v_problems := v_problems || format('profiles: a write grant of authenticated is gone');
  END IF;

  -- The store list: one read rule, with exactly the expected text.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies p
     WHERE p.schemaname = 'public' AND p.tablename = 'mcdo_stores' AND p.policyname = 'mcdo_stores_read'
       AND p.cmd = 'SELECT' AND p.permissive = 'PERMISSIVE' AND p.roles = ARRAY['authenticated']::name[]
       AND p.qual = '( SELECT is_active_user() AS is_active_user)') THEN
    v_problems := v_problems || format('mcdo_stores_read is not as expected');
  END IF;
  FOR v_col IN
    SELECT p.policyname::text AS pol FROM pg_policies p
     WHERE p.schemaname = 'public' AND p.tablename = 'mcdo_stores' AND p.cmd IN ('SELECT', 'ALL') AND p.policyname <> 'mcdo_stores_read'
     ORDER BY 1
  LOOP
    v_problems := v_problems || format('extra read policy on mcdo_stores: %s', v_col.pol);
  END LOOP;

  SELECT p.prosecdef, p.proconfig, p.prosrc INTO v_fn FROM pg_proc p WHERE p.oid = 'public.ci_assignable_users()'::regprocedure;
  IF v_fn.prosecdef OR v_fn.proconfig IS NULL OR NOT ('search_path=public' = ANY (v_fn.proconfig))
     OR position('email' IN v_fn.prosrc) > 0
     OR NOT has_function_privilege('authenticated', 'public.ci_assignable_users()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ci_assignable_users()', 'EXECUTE') THEN
    v_problems := v_problems || format('ci_assignable_users() is not as expected');
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'account and store columns: nothing applied: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
