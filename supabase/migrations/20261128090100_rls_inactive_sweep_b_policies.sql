-- Inactive-admin sweep (#2069), part B: the public-table policies. A deactivated ('inactive') or 'pending' account that still holds a role no longer passes
-- these policies: each gets `(SELECT public.is_active_user()) AND (...)` around its role arms, and the literal 'admin' atom becomes
-- (SELECT public.is_admin_tier()). Roles, cmd, PERMISSIVE and every non-role arm keep their meaning; policies written for super_admin /
-- department_manager only, or for supervisors only, keep exactly those roles (they are only wrapped).
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE on ci_share_tokens, email_delivery_events, email_send_log, guard_page_views, manhour_period_totals, notification_registry, sa_coverup_reviews, training_recert_compliance_snapshots, uir_share_tokens, inspection_answers, detachment_post_proposal_items briefly; T1 caps (lock 2 s, transaction 20 s). Apply in the 02:00-04:00 PHT quiet window.
-- Restore: docs/runbooks/2026-11-14-rls-inactive-admin-sweep-restore.sql section B. Proof: supabase/tests/rls_inactive_admin_sweep.test.sql.

-- BEGIN UNIT
DO $unit$
DECLARE
  problems text[] := '{}';
  r record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "ci_share_tokens_admin_all" ON public."ci_share_tokens";
  CREATE POLICY "ci_share_tokens_admin_all" ON public."ci_share_tokens"
      AS PERMISSIVE FOR ALL TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "email_delivery_events: admin read" ON public."email_delivery_events";
  CREATE POLICY "email_delivery_events: admin read" ON public."email_delivery_events"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND (p.roles @> ARRAY['super_admin']::text[] OR p.roles @> ARRAY['department_manager']::text[]))));

  DROP POLICY IF EXISTS "email_send_log: admin read" ON public."email_send_log";
  CREATE POLICY "email_send_log: admin read" ON public."email_send_log"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND (p.roles @> ARRAY['super_admin']::text[] OR p.roles @> ARRAY['department_manager']::text[]))));

  DROP POLICY IF EXISTS "guard_page_views_select_admin" ON public."guard_page_views";
  CREATE POLICY "guard_page_views_select_admin" ON public."guard_page_views"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "manhour_period_totals_admin_read" ON public."manhour_period_totals";
  CREATE POLICY "manhour_period_totals_admin_read" ON public."manhour_period_totals"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "notification_registry_select" ON public."notification_registry";
  CREATE POLICY "notification_registry_select" ON public."notification_registry"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "notification_registry_update" ON public."notification_registry";
  CREATE POLICY "notification_registry_update" ON public."notification_registry"
      AS PERMISSIVE FOR UPDATE TO authenticated
      USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND (p.roles @> ARRAY['super_admin']::text[] OR p.roles @> ARRAY['department_manager']::text[]))))
      WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND (p.roles @> ARRAY['super_admin']::text[] OR p.roles @> ARRAY['department_manager']::text[]))));

  DROP POLICY IF EXISTS "sa_coverup_reviews_admin_write" ON public."sa_coverup_reviews";
  CREATE POLICY "sa_coverup_reviews_admin_write" ON public."sa_coverup_reviews"
      AS PERMISSIVE FOR ALL TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "training_recert_compliance_snapshots_admin_read" ON public."training_recert_compliance_snapshots";
  CREATE POLICY "training_recert_compliance_snapshots_admin_read" ON public."training_recert_compliance_snapshots"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "uir_share_tokens_admin_all" ON public."uir_share_tokens";
  CREATE POLICY "uir_share_tokens_admin_all" ON public."uir_share_tokens"
      AS PERMISSIVE FOR ALL TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

  DROP POLICY IF EXISTS "inspection_answers_insert" ON public."inspection_answers";
  CREATE POLICY "inspection_answers_insert" ON public."inspection_answers"
      AS PERMISSIVE FOR INSERT TO authenticated
      WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.inspection_submissions s WHERE s.id = inspection_answers.submission_id AND (s.submitted_by = (SELECT auth.uid()) OR (SELECT public.is_admin())))));

  DROP POLICY IF EXISTS "post_proposal_items_supervisor_write" ON public."detachment_post_proposal_items";
  CREATE POLICY "post_proposal_items_supervisor_write" ON public."detachment_post_proposal_items"
      AS PERMISSIVE FOR ALL TO authenticated
      USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.detachment_post_proposals p WHERE p.id = detachment_post_proposal_items.proposal_id AND p.status = 'draft'::text AND p.detachment_id IS NOT NULL AND public.is_inspection_supervisor(p.detachment_id))))
      WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.detachment_post_proposals p WHERE p.id = detachment_post_proposal_items.proposal_id AND p.status = 'draft'::text AND p.detachment_id IS NOT NULL AND public.is_inspection_supervisor(p.detachment_id))));

  DROP POLICY IF EXISTS "post_proposal_items_supervisor_select" ON public."detachment_post_proposal_items";
  CREATE POLICY "post_proposal_items_supervisor_select" ON public."detachment_post_proposal_items"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM public.detachment_post_proposals p WHERE p.id = detachment_post_proposal_items.proposal_id AND (p.detachment_id IS NULL OR public.is_inspection_supervisor(p.detachment_id)))));

  -- Postconditions (problems accumulate, raise once).
  FOR r IN WITH want(sch, tbl, pol, cmd, u, c, tier) AS (VALUES
      ('public'::text, 'ci_share_tokens'::text, 'ci_share_tokens_admin_all'::text, 'ALL'::text, true, true, true),
      ('public'::text, 'email_delivery_events'::text, 'email_delivery_events: admin read'::text, 'SELECT'::text, true, false, false),
      ('public'::text, 'email_send_log'::text, 'email_send_log: admin read'::text, 'SELECT'::text, true, false, false),
      ('public'::text, 'guard_page_views'::text, 'guard_page_views_select_admin'::text, 'SELECT'::text, true, false, true),
      ('public'::text, 'manhour_period_totals'::text, 'manhour_period_totals_admin_read'::text, 'SELECT'::text, true, false, true),
      ('public'::text, 'notification_registry'::text, 'notification_registry_select'::text, 'SELECT'::text, true, false, true),
      ('public'::text, 'notification_registry'::text, 'notification_registry_update'::text, 'UPDATE'::text, true, true, false),
      ('public'::text, 'sa_coverup_reviews'::text, 'sa_coverup_reviews_admin_write'::text, 'ALL'::text, true, true, true),
      ('public'::text, 'training_recert_compliance_snapshots'::text, 'training_recert_compliance_snapshots_admin_read'::text, 'SELECT'::text, true, false, true),
      ('public'::text, 'uir_share_tokens'::text, 'uir_share_tokens_admin_all'::text, 'ALL'::text, true, true, true),
      ('public'::text, 'inspection_answers'::text, 'inspection_answers_insert'::text, 'INSERT'::text, false, true, false),
      ('public'::text, 'detachment_post_proposal_items'::text, 'post_proposal_items_supervisor_write'::text, 'ALL'::text, true, true, false),
      ('public'::text, 'detachment_post_proposal_items'::text, 'post_proposal_items_supervisor_select'::text, 'SELECT'::text, true, false, false))
    SELECT w.*, h.policyname, h.permissive::text AS perm, h.roles, h.cmd::text AS hcmd, h.qual, h.with_check
      FROM want w LEFT JOIN pg_policies h ON h.schemaname = w.sch AND h.tablename::text = w.tbl AND h.policyname::text = w.pol
  LOOP
    IF r.policyname IS NULL THEN problems := problems || format('missing policy %s.%s.%s', r.sch, r.tbl, r.pol); CONTINUE; END IF;
    IF r.perm IS DISTINCT FROM 'PERMISSIVE' OR r.hcmd IS DISTINCT FROM r.cmd OR (SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(r.roles) x) IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
      problems := problems || format('cmd/roles/permissive differ: %s.%s.%s', r.sch, r.tbl, r.pol);
    END IF;
    IF r.u AND coalesce(r.qual, '') !~ 'is_active_user\(\)' THEN problems := problems || format('no active-user gate (USING): %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.c AND coalesce(r.with_check, '') !~ 'is_active_user\(\)' THEN problems := problems || format('no active-user gate (WITH CHECK): %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.tier AND (coalesce(r.qual, '') || ' ' || coalesce(r.with_check, '')) !~ 'is_admin_tier\(\)' THEN problems := problems || format('not on the tier: %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
    IF r.tier AND (coalesce(r.qual, '') || ' ' || coalesce(r.with_check, '')) ~ '''admin''::text|''\{[^'']*\madmin\M' THEN problems := problems || format('still literal admin: %s.%s.%s', r.sch, r.tbl, r.pol); END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'inactive-admin sweep B public: %', array_to_string(problems, '; ');
  END IF;
END $unit$;
-- END UNIT
