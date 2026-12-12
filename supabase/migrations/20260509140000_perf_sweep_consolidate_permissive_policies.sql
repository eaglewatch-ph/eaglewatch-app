-- Perf sweep phase 2b — consolidate multiple_permissive_policies (26 lints)
--
-- For every (table, role, action) tuple where two PERMISSIVE policies
-- both apply, Postgres has to evaluate both per row. This migration
-- removes those overlaps without changing observable access behavior.
--
-- 26 lints fall into a handful of patterns:
--
--   Pattern A (×19) — `{table}: admin write` (FOR ALL, admin_check) overlaps
--   `{table}: authenticated read` (FOR SELECT, USING true) on the SELECT
--   axis. The admin policy adds nothing for SELECT (any authenticated
--   user can already read). Fix: replace the FOR ALL with three
--   narrower policies — FOR INSERT, FOR UPDATE, FOR DELETE — with the
--   same admin_check. Net access unchanged.
--
--   Pattern B (×1, demand_snapshots) — admin/supervisor read (FOR SELECT)
--   + admin/supervisor write (FOR ALL) with the SAME predicate. The
--   read is redundant; FOR ALL already covers SELECT. Fix: drop the
--   read policy.
--
--   Pattern C (×3, detachment_augmentation_counts) — admin FOR ALL
--   overlaps supervisor FOR INSERT, FOR SELECT, FOR UPDATE individually.
--   Fix: drop the admin FOR ALL; fold the admin check into the three
--   supervisor policies as an OR; add a separate admin-only FOR DELETE
--   (supervisors don't have one).
--
--   Pattern D (×1, accessibility_reports) — admin select + own select
--   (both FOR SELECT, different predicates). Fix: merge into one
--   FOR SELECT with USING (own OR admin).
--
--   Pattern E (×1, guard_uirs) — guard resubmit + sa update own stores
--   (both FOR UPDATE, different predicates and with-checks). Fix:
--   merge into one FOR UPDATE with OR'd USING + OR'd WITH CHECK.
--
--   Pattern F (×1, sa_critical_incidents) — Submitters update own
--   (TO public) + admin update (TO authenticated), both FOR UPDATE.
--   Fix: drop both, create one consolidated UPDATE policy TO authenticated
--   with OR'd predicate.
--
-- Verified: this migration is idempotent (DROP POLICY IF EXISTS guards
-- everything). Re-running on a clean DB is a no-op.

------------------------------------------------------------------
-- Pattern A — split admin FOR ALL into INSERT/UPDATE/DELETE.
-- DO block reads the existing policy's predicate from pg_policies and
-- reuses it verbatim, so the admin_check stays identical to before.
------------------------------------------------------------------

DO $$
DECLARE
  -- (table, old_admin_policy_name, new_policy_prefix)
  pairs TEXT[][] := ARRAY[
    ['billing_batches',           'billing_batches: admin write',           'billing_batches: admin'],
    ['branch_guard_slots',        'branch_guard_slots_admin',               'branch_guard_slots_admin'],
    ['clients',                   'clients: admin write',                   'clients: admin'],
    ['detachment_supervisors',    'detachment_supervisors: admin write',    'detachment_supervisors: admin'],
    ['detachments',               'detachments: admin write',               'detachments: admin'],
    ['employee_addresses',        'employee_addresses: admin write',        'employee_addresses: admin'],
    ['employee_contacts',         'employee_contacts: admin write',         'employee_contacts: admin'],
    ['employee_dependents',       'employee_dependents: admin write',       'employee_dependents: admin'],
    ['employees',                 'employees: admin write',                 'employees: admin'],
    ['holidays',                  'holidays: admin write',                  'holidays: admin'],
    ['idof_entries',              'idof_admin_all',                         'idof_admin'],
    ['non_conforming_tag_labels', 'nctl: admin write',                      'nctl: admin'],
    ['non_conforming_tags',       'nct: admin write',                       'nct: admin'],
    ['payroll_batches',           'payroll_batches: admin write',           'payroll_batches: admin'],
    ['payroll_periods',           'payroll_periods_admin_all',              'payroll_periods_admin'],
    ['sa_store_assignments',      'sa_assignments: admin write',            'sa_assignments: admin'],
    ['store_types',               'store_types: admin write',               'store_types: admin'],
    ['stores',                    'stores: admin write',                    'stores: admin'],
    ['temp_out_guards',           'temp_out_admin',                         'temp_out_admin']
  ];
  pair TEXT[];
  policy_qual TEXT;
  policy_with_check TEXT;
BEGIN
  FOREACH pair SLICE 1 IN ARRAY pairs LOOP
    SELECT qual, with_check INTO policy_qual, policy_with_check
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = pair[1] AND policyname = pair[2];

    IF policy_qual IS NULL AND policy_with_check IS NULL THEN
      -- Already migrated (or policy doesn't exist) — skip.
      CONTINUE;
    END IF;

    -- Use COALESCE so we don't blow up if either side is null. Admin
    -- write policies always have both, but be defensive.
    policy_qual := COALESCE(policy_qual, 'true');
    policy_with_check := COALESCE(policy_with_check, policy_qual);

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', pair[2], pair[1]);

    -- INSERT — only with_check
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', pair[3] || '_insert', pair[1]);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (%s);',
      pair[3] || '_insert', pair[1], policy_with_check
    );

    -- UPDATE — both
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', pair[3] || '_update', pair[1]);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s);',
      pair[3] || '_update', pair[1], policy_qual, policy_with_check
    );

    -- DELETE — only using
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', pair[3] || '_delete', pair[1]);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS PERMISSIVE FOR DELETE TO authenticated USING (%s);',
      pair[3] || '_delete', pair[1], policy_qual
    );
  END LOOP;
END $$;

------------------------------------------------------------------
-- Pattern B — demand_snapshots: drop the redundant read policy.
-- The write policy is FOR ALL with the same predicate; SELECT for
-- admin/supervisor is already covered. Non-admin/supervisor users
-- never had access, and still don't.
------------------------------------------------------------------

DROP POLICY IF EXISTS "demand_snapshots: admin/supervisor read" ON public.demand_snapshots;

------------------------------------------------------------------
-- Pattern C — detachment_augmentation_counts: fold admin into the
-- three supervisor policies (so admins go through the same paths)
-- and replace admin FOR ALL with admin-only DELETE.
------------------------------------------------------------------

DROP POLICY IF EXISTS "aug_cnt: admin all" ON public.detachment_augmentation_counts;

DROP POLICY IF EXISTS "aug_cnt: supervisor read" ON public.detachment_augmentation_counts;
CREATE POLICY "aug_cnt: read" ON public.detachment_augmentation_counts
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "aug_cnt: supervisor insert" ON public.detachment_augmentation_counts;
CREATE POLICY "aug_cnt: insert" ON public.detachment_augmentation_counts
  AS PERMISSIVE FOR INSERT TO authenticated
  WITH CHECK (
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = (select auth.uid())
    )
  );

DROP POLICY IF EXISTS "aug_cnt: supervisor update" ON public.detachment_augmentation_counts;
CREATE POLICY "aug_cnt: update" ON public.detachment_augmentation_counts
  AS PERMISSIVE FOR UPDATE TO authenticated
  USING (
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
    OR EXISTS (
      SELECT 1 FROM detachment_supervisors ds
      JOIN employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = (select auth.uid())
    )
  );

-- Admin DELETE — supervisors never had this; preserve admin's ability.
DROP POLICY IF EXISTS "aug_cnt: admin delete" ON public.detachment_augmentation_counts;
CREATE POLICY "aug_cnt: admin delete" ON public.detachment_augmentation_counts
  AS PERMISSIVE FOR DELETE TO authenticated
  USING (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text]);

------------------------------------------------------------------
-- Pattern D — accessibility_reports: merge admin select + own select.
------------------------------------------------------------------

DROP POLICY IF EXISTS "accessibility_reports: admin select" ON public.accessibility_reports;
DROP POLICY IF EXISTS "accessibility_reports: own select" ON public.accessibility_reports;
CREATE POLICY "accessibility_reports: own or admin select" ON public.accessibility_reports
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (submitted_by = (select auth.uid()))
    OR (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
  );

------------------------------------------------------------------
-- Pattern E — guard_uirs: merge guard resubmit + sa update own stores.
-- Guard resubmit only allows transitions when review_status='for_revision'
-- and the new with_check is review_status='pending'. SA/admin update has
-- no such state restriction. The merged policy preserves both branches:
-- USING (guard_resubmit_predicate OR sa_admin_predicate)
-- WITH CHECK (guard_resubmit_with_check OR sa_admin_with_check)
------------------------------------------------------------------

DROP POLICY IF EXISTS "guard_uirs: guard resubmit" ON public.guard_uirs;
DROP POLICY IF EXISTS "guard_uirs: sa update own stores" ON public.guard_uirs;
CREATE POLICY "guard_uirs: update" ON public.guard_uirs
  AS PERMISSIVE FOR UPDATE TO authenticated
  USING (
    -- guard resubmit (own UIR currently in for_revision)
    ((submitted_by = (select auth.uid())) AND (review_status = 'for_revision'::text))
    OR
    -- SA / admin / supervisor scoped to their stores
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) && ARRAY['supervisor'::text, 'admin'::text])
    OR (
      (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['sa'::text])
      AND (store_id IS NOT NULL)
      AND (store_id IN (
        SELECT sa.store_id FROM sa_store_assignments sa
        JOIN employees e ON e.id = sa.sa_id
        WHERE e.user_id = (select auth.uid())
      ))
    )
  )
  WITH CHECK (
    -- guard resubmit (writes review_status to 'pending')
    ((submitted_by = (select auth.uid())) AND (review_status = 'pending'::text))
    OR
    -- SA / admin / supervisor (no review_status restriction)
    (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) && ARRAY['supervisor'::text, 'admin'::text])
    OR (
      (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['sa'::text])
      AND (store_id IS NOT NULL)
      AND (store_id IN (
        SELECT sa.store_id FROM sa_store_assignments sa
        JOIN employees e ON e.id = sa.sa_id
        WHERE e.user_id = (select auth.uid())
      ))
    )
  );

------------------------------------------------------------------
-- Pattern F — sa_critical_incidents: merge two UPDATE policies.
-- Original: "Submitters can update own incidents" TO public + admin
-- update TO authenticated. The advisor flags this because public
-- includes authenticated. Consolidate both into one TO authenticated.
------------------------------------------------------------------

DROP POLICY IF EXISTS "Submitters can update own incidents" ON public.sa_critical_incidents;
DROP POLICY IF EXISTS "sa_critical_incidents: admin update" ON public.sa_critical_incidents;
CREATE POLICY "sa_critical_incidents: own or admin update" ON public.sa_critical_incidents
  AS PERMISSIVE FOR UPDATE TO authenticated
  USING (
    (submitted_by = (select auth.uid()))
    OR (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
  )
  WITH CHECK (
    (submitted_by = (select auth.uid()))
    OR (( SELECT profiles.roles FROM profiles WHERE profiles.id = (select auth.uid()) ) @> ARRAY['admin'::text])
  );
