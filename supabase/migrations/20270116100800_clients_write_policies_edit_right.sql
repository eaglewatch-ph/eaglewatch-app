-- pipeline: apply-after-deploy
-- supabase/migrations/20270116100800_clients_write_policies_edit_right.sql
-- Issue #2798. A session client can only change public.clients (or the groups that label its rows) when its admin may EDIT the Clients section, not merely any admin-tier user.
--
-- WHY. 20261030090000_rls_b2_u1_clients_master.sql gave "clients: admin_insert / admin_update / admin_delete" the gate "active + admin tier". The app gates every client write
-- with requireSectionEdit('clients') (companies/actions.ts, companies/logos/actions.ts, detachments/actions.ts createClientForInquiry, reports/ci-email-coverage/actions.ts),
-- but that check lives only in the app: an admin whose classification may only VIEW Clients could call PostgREST directly and change any client column (uirs_required, logo_url,
-- client_email_recipients, ...) or delete the row. The three policies now also require public.master_sheet_can_edit() (20261229100100): active + admin tier + (super admin /
-- department manager OR a classification with no 'all'/'write' restriction on 'clients'), which is exactly canEditSection(access, 'clients') plus the tier. Reads are untouched.
--
-- client_groups (20261020120000) has the same hole and one more: clients.client_group_id is ON DELETE SET NULL, and a referential action bypasses the clients UPDATE policy, so
-- deleting a group through the Data API would still clear the group on every member company. Its INSERT / UPDATE / DELETE policies get the same extra gate (the app already
-- requires the Clients edit right in group-actions.ts and the identifiers import). The group INSERT keeps its created_by check.
--
-- The one cross-section writer, bulkScaffoldClients (app/dashboard/admin/website-leads/actions.ts), inserts a clients row for a won lead under requireAdminSectionEdit('website-leads').
-- It now calls public.website_leads_scaffold_client() (20270116100700: Website Leads edit right checked inside one transaction, name-only insert, inquiry stamp), so the INSERT
-- policy needs the Clients edit right alone and no website-leads check lives in it.
-- Other service-role writers (setClientHeadSas and the like) bypass RLS; definer functions and triggers that write clients are unaffected.
--
-- APPLY ORDER: AFTER the deploy of this PR's code (marked apply-after-deploy), and after 20270116100700 (the RPC, applied before the merge). The bulkScaffoldClients still live before
-- the deploy inserts the client row through the session client, so once the tightened INSERT policy is in, a Website Leads editor who only views Clients would have every new-company
-- lead silently counted as skipped. The new code calls the RPC (a definer, independent of these policies), so it works both before and after this migration, and every other writer
-- already checks the Clients edit right in the app first, so nothing else is order-sensitive.
--
-- ROLLBACK (the policies exactly as 20261030090000 / 20261020120000 created them):
--   drop policy if exists "clients: admin_insert" on public.clients;
--   create policy "clients: admin_insert" on public.clients as permissive for insert to authenticated
--     with check (((select is_active_user() as is_active_user) and (select public.is_admin_tier())));
--   drop policy if exists "clients: admin_update" on public.clients;
--   create policy "clients: admin_update" on public.clients as permissive for update to authenticated
--     using (((select is_active_user() as is_active_user) and (select public.is_admin_tier())))
--     with check (((select is_active_user() as is_active_user) and (select public.is_admin_tier())));
--   drop policy if exists "clients: admin_delete" on public.clients;
--   create policy "clients: admin_delete" on public.clients as permissive for delete to authenticated
--     using (((select is_active_user() as is_active_user) and (select public.is_admin_tier())));
--   drop policy if exists "client_groups: admin tier insert" on public.client_groups;
--   create policy "client_groups: admin tier insert" on public.client_groups for insert to authenticated
--     with check ((select public.is_active_user()) and (select public.is_admin_tier()) and (created_by is null or created_by = (select auth.uid())));
--   drop policy if exists "client_groups: admin tier update" on public.client_groups;
--   create policy "client_groups: admin tier update" on public.client_groups for update to authenticated
--     using ((select public.is_active_user()) and (select public.is_admin_tier()))
--     with check ((select public.is_active_user()) and (select public.is_admin_tier()));
--   drop policy if exists "client_groups: admin tier delete" on public.client_groups;
--   create policy "client_groups: admin tier delete" on public.client_groups for delete to authenticated
--     using ((select public.is_active_user()) and (select public.is_admin_tier()));
--
-- None of these policies used the legacy literal admin role (all gate on is_admin_tier()), so docs/rls/admin-tier-baseline.json is unchanged; docs/rls/policies.snapshot.json
-- carries the new definitions.

DO $unit$
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  DROP POLICY IF EXISTS "clients: admin_insert" ON public."clients";
  CREATE POLICY "clients: admin_insert" ON public."clients"
      AS PERMISSIVE FOR INSERT TO "authenticated"
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit())));

  DROP POLICY IF EXISTS "clients: admin_update" ON public."clients";
  CREATE POLICY "clients: admin_update" ON public."clients"
      AS PERMISSIVE FOR UPDATE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit())))
      WITH CHECK ((( SELECT is_active_user() AS is_active_user) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit())));

  DROP POLICY IF EXISTS "clients: admin_delete" ON public."clients";
  CREATE POLICY "clients: admin_delete" ON public."clients"
      AS PERMISSIVE FOR DELETE TO "authenticated"
      USING ((( SELECT is_active_user() AS is_active_user) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit())));

  DROP POLICY IF EXISTS "client_groups: admin tier insert" ON public.client_groups;
  CREATE POLICY "client_groups: admin tier insert" ON public.client_groups
      FOR INSERT TO authenticated
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit())
                  AND (created_by IS NULL OR created_by = (SELECT auth.uid())));

  DROP POLICY IF EXISTS "client_groups: admin tier update" ON public.client_groups;
  CREATE POLICY "client_groups: admin tier update" ON public.client_groups
      FOR UPDATE TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit()))
      WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit()));

  DROP POLICY IF EXISTS "client_groups: admin tier delete" ON public.client_groups;
  CREATE POLICY "client_groups: admin tier delete" ON public.client_groups
      FOR DELETE TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.master_sheet_can_edit()));
END
$unit$;

DO $post$
DECLARE
  v_problems text[] := '{}';
  r record;
BEGIN
  FOR r IN
    WITH want(tbl, pol, cmd) AS (VALUES
      ('clients', 'clients: admin_insert', 'INSERT'),
      ('clients', 'clients: admin_update', 'UPDATE'),
      ('clients', 'clients: admin_delete', 'DELETE'),
      ('client_groups', 'client_groups: admin tier insert', 'INSERT'),
      ('client_groups', 'client_groups: admin tier update', 'UPDATE'),
      ('client_groups', 'client_groups: admin tier delete', 'DELETE'))
    SELECT w.pol, w.cmd, p.policyname, p.cmd AS got_cmd,
           coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') AS body
      FROM want w
      LEFT JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = w.tbl AND p.policyname = w.pol
  LOOP
    IF r.policyname IS NULL THEN
      v_problems := v_problems || format('missing policy %s', r.pol);
    ELSIF r.got_cmd <> r.cmd THEN
      v_problems := v_problems || format('%s has cmd %s, want %s', r.pol, r.got_cmd, r.cmd);
    ELSIF r.body NOT LIKE '%master_sheet_can_edit%' OR r.body NOT LIKE '%is_admin_tier%' OR r.body NOT LIKE '%is_active_user%' THEN
      v_problems := v_problems || format('%s lost a gate (active / admin tier / clients edit right)', r.pol);
    END IF;
  END LOOP;

  -- reads and the tables' other policies stay as they were: exactly the SELECT policy plus these three
  IF (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'clients') <> 4 THEN
    v_problems := v_problems || 'public.clients no longer has exactly 4 policies (read + insert + update + delete)'::text;
  END IF;
  IF (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'client_groups') <> 4 THEN
    v_problems := v_problems || 'public.client_groups no longer has exactly 4 policies (read + insert + update + delete)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'clients' AND p.cmd = 'SELECT') THEN
    v_problems := v_problems || 'the clients SELECT policy is gone'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'client_groups' AND p.cmd = 'SELECT') THEN
    v_problems := v_problems || 'the client_groups SELECT policy is gone'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.clients'::regclass AND c.relrowsecurity) THEN
    v_problems := v_problems || 'row level security is off on public.clients'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.client_groups'::regclass AND c.relrowsecurity) THEN
    v_problems := v_problems || 'row level security is off on public.client_groups'::text;
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'clients write policies postcondition failed: %', array_to_string(v_problems, '; ');
  END IF;
END
$post$;
