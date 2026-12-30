-- pipeline: apply-after-deploy
-- Read rules of thirteen staff history, import and slot tables: they name the admin tier.
--
--   temp_out_guards   the admin tier, or the sa role
--   the admin tier    guard_slot_history, employee_employment_episodes, doc201_import_batches, overdue_supervisor_nudges,
--                     employee_addresses, employee_contacts, employee_dependents, non_conforming_tags, non_conforming_tag_audits,
--                     placement_matches, roster_drafts, discipline_case_nudges
--
-- Every rule also requires an active account. Each read rule names the admin tier itself, so it does not depend on a FOR ALL write
-- policy on the same table.
-- Write policies and grants unchanged; no data change. Policy names are kept.
-- APPLY: only after the deploy that carries the matching application code is live.
-- LOCKS: ALTER POLICY takes ACCESS EXCLUSIVE. All thirteen tables are locked first, busiest first, capped at 2 s per lock and 20 s for
--        the transaction. A time-out applies nothing.
-- SOURCE GUARD: the unit refuses, before any change, when the read policies of these tables are not the ones it was written against.
-- Proof: supabase/tests/rls_staff_table_reads.test.sql.
--
-- BACKOUT: run the block below FIRST, then revert the application code.
-- backout begins
-- DO $backout$
-- BEGIN
--   PERFORM set_config('lock_timeout', '2s', true);
--   PERFORM set_config('transaction_timeout', '20s', true);
--   LOCK TABLE public.guard_slot_history, public.employee_employment_episodes, public.temp_out_guards, public.doc201_import_batches,
--     public.overdue_supervisor_nudges, public.employee_addresses, public.employee_contacts, public.employee_dependents,
--     public.non_conforming_tags, public.non_conforming_tag_audits, public.placement_matches, public.roster_drafts,
--     public.discipline_case_nudges IN ACCESS EXCLUSIVE MODE;
--   ALTER POLICY "Authenticated users can read guard slot history" ON public.guard_slot_history
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY "episodes: authenticated read" ON public.employee_employment_episodes
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY temp_out_read ON public.temp_out_guards
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY doc201_import_batches_read ON public.doc201_import_batches
--     USING (true);
--   ALTER POLICY overdue_nudges_select ON public.overdue_supervisor_nudges
--     USING (public.is_active_user());
--   ALTER POLICY "employee_addresses: authenticated read" ON public.employee_addresses
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY "employee_contacts: authenticated read" ON public.employee_contacts
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY "employee_dependents: authenticated read" ON public.employee_dependents
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY "nct: authenticated read" ON public.non_conforming_tags
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY "ncta: authenticated read" ON public.non_conforming_tag_audits
--     USING ((SELECT public.is_active_user()) AND true);
--   ALTER POLICY placement_matches_select ON public.placement_matches
--     USING ((SELECT public.is_active_user()));
--   ALTER POLICY roster_drafts_select ON public.roster_drafts
--     USING ((SELECT public.is_active_user()));
--   ALTER POLICY discipline_case_nudges_select ON public.discipline_case_nudges
--     USING (public.is_active_user());
-- END $backout$;
-- backout ends

-- BEGIN UNIT
DO $unit$
DECLARE
  v_problems text[] := '{}';
  v_rec      record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  -- pg_policies prints a rule's names without "public." only when public is on the path; the texts compared below rely on it.
  PERFORM set_config('search_path', 'public, pg_temp', true);
  -- Busiest first: the lock cap counts per table, so a wait has to hit while little is held.
  LOCK TABLE public.guard_slot_history, public.employee_employment_episodes, public.temp_out_guards, public.doc201_import_batches,
    public.overdue_supervisor_nudges, public.employee_addresses, public.employee_contacts, public.employee_dependents,
    public.non_conforming_tags, public.non_conforming_tag_audits, public.placement_matches, public.roster_drafts,
    public.discipline_case_nudges IN ACCESS EXCLUSIVE MODE;

  -- Source guard. A NULL text = not pinned (the write policy that also reads): it only has to name both helpers.
  FOR v_rec IN
    WITH want(tbl, pol, def) AS (VALUES
      ('guard_slot_history'::text, 'Authenticated users can read guard slot history'::text,
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'::text),
      ('employee_employment_episodes', 'episodes: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('employee_employment_episodes', 'episodes: admin write', NULL),
      ('temp_out_guards', 'temp_out_read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('doc201_import_batches', 'doc201_import_batches_read',
       'SELECT | PERMISSIVE | authenticated | true'),
      ('overdue_supervisor_nudges', 'overdue_nudges_select',
       'SELECT | PERMISSIVE | authenticated | is_active_user()'),
      ('employee_addresses', 'employee_addresses: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('employee_contacts', 'employee_contacts: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('employee_dependents', 'employee_dependents: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('non_conforming_tags', 'nct: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('non_conforming_tag_audits', 'ncta: authenticated read',
       'SELECT | PERMISSIVE | authenticated | (( SELECT is_active_user() AS is_active_user) AND true)'),
      ('placement_matches', 'placement_matches_select',
       'SELECT | PERMISSIVE | authenticated | ( SELECT is_active_user() AS is_active_user)'),
      ('roster_drafts', 'roster_drafts_select',
       'SELECT | PERMISSIVE | authenticated | ( SELECT is_active_user() AS is_active_user)'),
      ('discipline_case_nudges', 'discipline_case_nudges_select',
       'SELECT | PERMISSIVE | authenticated | is_active_user()')),
    have AS (
      SELECT p.tablename::text AS tbl, p.policyname::text AS pol,
             p.cmd || ' | ' || p.permissive || ' | ' || array_to_string(p.roles, ',') || ' | '
               || regexp_replace(translate(coalesce(p.qual, ''), chr(10) || chr(9), '  '), ' +', ' ', 'g') AS def
        FROM pg_policies p
       WHERE p.schemaname = 'public' AND p.permissive = 'PERMISSIVE' AND p.cmd IN ('SELECT', 'ALL')
         AND p.tablename IN (SELECT w.tbl FROM want w))
    SELECT coalesce(w.tbl, h.tbl) AS tbl, coalesce(w.pol, h.pol) AS pol,
           CASE WHEN w.pol IS NULL THEN 'unexpected' WHEN h.pol IS NULL THEN 'missing' ELSE 'changed' END AS what
      FROM want w FULL JOIN have h ON w.tbl = h.tbl AND w.pol = h.pol
     WHERE w.pol IS NULL OR h.pol IS NULL
        OR (w.def IS NOT NULL AND h.def IS DISTINCT FROM w.def)
        OR (w.def IS NULL AND (position('is_active_user()' IN h.def) = 0 OR position('is_admin_tier()' IN h.def) = 0))
     ORDER BY 1, 2
  LOOP
    v_problems := v_problems || format('%s policy public.%s.%s', v_rec.what, v_rec.tbl, v_rec.pol);
  END LOOP;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'staff table read rules: source policy changed, missing or extra, nothing applied: %', array_to_string(v_problems, '; ');
  END IF;

  ALTER POLICY "Authenticated users can read guard slot history" ON public.guard_slot_history
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "episodes: authenticated read" ON public.employee_employment_episodes
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY temp_out_read ON public.temp_out_guards
    USING ((SELECT public.is_active_user())
           AND ((SELECT public.is_admin_tier())
                OR ((SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['sa'])));

  ALTER POLICY doc201_import_batches_read ON public.doc201_import_batches
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY overdue_nudges_select ON public.overdue_supervisor_nudges
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "employee_addresses: authenticated read" ON public.employee_addresses
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "employee_contacts: authenticated read" ON public.employee_contacts
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "employee_dependents: authenticated read" ON public.employee_dependents
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "nct: authenticated read" ON public.non_conforming_tags
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY "ncta: authenticated read" ON public.non_conforming_tag_audits
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY placement_matches_select ON public.placement_matches
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY roster_drafts_select ON public.roster_drafts
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  ALTER POLICY discipline_case_nudges_select ON public.discipline_case_nudges
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  -- Post-conditions, accumulated and raised once.
  -- Each of the thirteen: SELECT, permissive, authenticated only, and exactly the expected condition.
  FOR v_rec IN
    WITH want(tbl, pol, qual) AS (
      SELECT t.tbl, t.pol, '(( SELECT is_active_user() AS is_active_user) AND ( SELECT is_admin_tier() AS is_admin_tier))'::text
        FROM (VALUES
          ('guard_slot_history'::text, 'Authenticated users can read guard slot history'::text),
          ('employee_employment_episodes', 'episodes: authenticated read'),
          ('doc201_import_batches', 'doc201_import_batches_read'),
          ('overdue_supervisor_nudges', 'overdue_nudges_select'),
          ('employee_addresses', 'employee_addresses: authenticated read'),
          ('employee_contacts', 'employee_contacts: authenticated read'),
          ('employee_dependents', 'employee_dependents: authenticated read'),
          ('non_conforming_tags', 'nct: authenticated read'),
          ('non_conforming_tag_audits', 'ncta: authenticated read'),
          ('placement_matches', 'placement_matches_select'),
          ('roster_drafts', 'roster_drafts_select'),
          ('discipline_case_nudges', 'discipline_case_nudges_select')) AS t(tbl, pol)
      UNION ALL
      SELECT 'temp_out_guards', 'temp_out_read',
             '(( SELECT is_active_user() AS is_active_user) AND (( SELECT is_admin_tier() AS is_admin_tier) OR (( SELECT p.roles FROM profiles p WHERE (p.id = ( SELECT auth.uid() AS uid))) && ARRAY[''sa''::text])))')
    SELECT w.tbl, w.pol
      FROM want w
      LEFT JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = w.tbl AND p.policyname = w.pol
     WHERE p.policyname IS NULL OR p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' OR p.roles <> ARRAY['authenticated']::name[]
        OR regexp_replace(translate(coalesce(p.qual, ''), chr(10) || chr(9), '  '), ' +', ' ', 'g') IS DISTINCT FROM w.qual
     ORDER BY 1, 2
  LOOP
    v_problems := v_problems || format('read rule not as expected: public.%s.%s', v_rec.tbl, v_rec.pol);
  END LOOP;

  -- The write policy that also reads is not pinned to a text, but it must name both helpers.
  IF NOT EXISTS (SELECT 1 FROM pg_policies p
                  WHERE p.schemaname = 'public' AND p.tablename = 'employee_employment_episodes' AND p.policyname = 'episodes: admin write'
                    AND position('is_active_user()' IN p.qual) > 0 AND position('is_admin_tier()' IN p.qual) > 0) THEN
    v_problems := v_problems || 'episodes: admin write must name is_active_user() and is_admin_tier()'::text;
  END IF;

  -- No other permissive policy lets anyone read these tables.
  FOR v_rec IN
    SELECT p.tablename, p.policyname
      FROM pg_policies p
     WHERE p.schemaname = 'public' AND p.permissive = 'PERMISSIVE' AND p.cmd IN ('SELECT', 'ALL')
       AND p.tablename IN ('guard_slot_history', 'employee_employment_episodes', 'temp_out_guards', 'doc201_import_batches',
             'overdue_supervisor_nudges', 'employee_addresses', 'employee_contacts', 'employee_dependents', 'non_conforming_tags',
             'non_conforming_tag_audits', 'placement_matches', 'roster_drafts', 'discipline_case_nudges')
       AND (p.tablename::text, p.policyname::text) NOT IN (
             ('guard_slot_history', 'Authenticated users can read guard slot history'),
             ('employee_employment_episodes', 'episodes: authenticated read'),
             ('employee_employment_episodes', 'episodes: admin write'),
             ('temp_out_guards', 'temp_out_read'),
             ('doc201_import_batches', 'doc201_import_batches_read'),
             ('overdue_supervisor_nudges', 'overdue_nudges_select'),
             ('employee_addresses', 'employee_addresses: authenticated read'),
             ('employee_contacts', 'employee_contacts: authenticated read'),
             ('employee_dependents', 'employee_dependents: authenticated read'),
             ('non_conforming_tags', 'nct: authenticated read'),
             ('non_conforming_tag_audits', 'ncta: authenticated read'),
             ('placement_matches', 'placement_matches_select'),
             ('roster_drafts', 'roster_drafts_select'),
             ('discipline_case_nudges', 'discipline_case_nudges_select'))
     ORDER BY 1, 2
  LOOP
    v_problems := v_problems || format('extra read policy: public.%s.%s', v_rec.tablename, v_rec.policyname);
  END LOOP;

  FOR v_rec IN
    SELECT t.tbl
      FROM unnest(ARRAY['guard_slot_history', 'employee_employment_episodes', 'temp_out_guards', 'doc201_import_batches',
             'overdue_supervisor_nudges', 'employee_addresses', 'employee_contacts', 'employee_dependents', 'non_conforming_tags',
             'non_conforming_tag_audits', 'placement_matches', 'roster_drafts', 'discipline_case_nudges']) AS t(tbl)
      LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.tbl)
     WHERE NOT coalesce(c.relrowsecurity, false)
     ORDER BY 1
  LOOP
    v_problems := v_problems || format('row level security is off: public.%s', v_rec.tbl);
  END LOOP;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'staff table read rules: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
-- END UNIT
