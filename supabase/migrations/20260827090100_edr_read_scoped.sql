-- Scope employee_document_records SELECT. Replaces `edr_read USING (true)`.
--
-- WHAT WAS OPEN
-- ------------------------------------------------------------------
--   edr_read  FOR SELECT  TO authenticated  USING (true)   -- the only policy
--   14,117 rows
--
-- Every signed-in account — 762 guards, 93 supervisors, 10 SAs — could read
-- every employee's 201 metadata: document numbers, issue/expiry dates, remarks,
-- and `file_path`, which is the very input `getDocumentSignedUrl` takes. The
-- rest of this PR closes the minters; this closes the metadata behind them.
--
-- NOT publicly readable, verified rather than assumed: the policy is
-- `TO authenticated`, and while `anon` holds the table GRANT it has no policy,
-- so RLS denies it. This migration keeps that property.
--
-- ⚠ A COMMENT THAT DOES NOT MEAN WHAT IT LOOKS LIKE
-- 20260805150000_guard_self_service.sql says "Deliberately NO self SELECT
-- policy: scan viewing goes through server actions minting service-role signed
-- URLs behind an 'is my row' gate". That line sits under a *storage* heading and
-- governs storage.objects. It is not a decision about THIS table and does not
-- license leaving edr_read wide.
--
-- WHY A SCOPED POLICY AND NOT A LOCKDOWN
-- ------------------------------------------------------------------
-- Most readers use the service-role client and bypass RLS, but NINE modules use
-- the anon-key client and genuinely depend on this policy. Grepped, not assumed:
--
--   own rows (guard self-service)
--     app/dashboard/documents/page.tsx, documents/actions.ts
--   admin
--     .../expiring-files/overview/queries.ts, .../missing/queries.ts,
--     .../human-resources/employees/[id]/documents/queries.ts,
--     .../human-resources/employees/list/page.tsx,
--     lib/dashboard/health/expiry-calendar.ts
--   supervisor (admin-or-supervisor gates, no SA path)
--     components/nav/PortalBadgeProvider.tsx  ← the BROWSER client; RLS is the
--       only perimeter here, there is no server action in the way
--     lib/dashboard/role-home/fetchers/expiring-docs.ts — whose own comment
--       reads "RLS is permissive (select to authenticated), so the normal
--       server client suffices", i.e. it depends on this policy by name
--     components/quick-file/doc201-actions.ts (requireSupervisorOrAdmin)
--     app/dashboard/supervisors-portal/expiring-files/actions.ts
--
-- So the replacement admits: the caller's OWN rows, OR an admin/supervisor.
-- `sa` and `guard` roles are deliberately NOT admitted as roles — every
-- supervisor-portal surface above is gated by loadSupervisorPortalAccess, which
-- admits admin or `supervisor` only (lib/auth.ts). A guard keeps their own rows
-- through the self branch, which is the whole point.
--
-- Ownership linkage is `employees.user_id` OR `linked_user_ids @> [auth.uid()]`,
-- the same pair 20260805150000_guard_self_service.sql already uses for the
-- multi-login case (47 employees carry linked ids). Both columns are indexed
-- (idx_employees_user_id btree, employees_linked_user_ids_gin_idx gin).
--
-- ASYMMETRIC is_active_user() — deliberate, matching two different precedents:
--   * the ROLE branch carries it, matching hr_documents_select/_insert, so a
--     deactivated supervisor stops reading 14k rows of 201 metadata;
--   * the SELF branch does not, matching the guard_self_service storage
--     policies, which scope on ownership alone.
--
-- The role branch is wrapped in `(select ...)` so Postgres evaluates it ONCE as
-- an InitPlan rather than per row; for an admin or supervisor the correlated
-- self-branch EXISTS is then never reached.
--
-- DRY-RUN EVIDENCE (prod, 2026-08-27, predicate evaluated without applying it):
--   admin      → role branch true  (all 14,117 rows)
--   supervisor → role branch true  (all 14,117 rows)
--   guard      → role branch false, own rows PRESENT
--   621 guard-only active profiles: 621 resolve to an employees row,
--   0 orphans, 0 that resolve but see zero documents.
-- So the self branch loses nobody. This was measured, not assumed, because the
-- failure mode below is silent.
--
-- ⚠ VERIFY BY COUNTING ROWS, NOT BY LOADING PAGES. A wrong predicate here
-- returns ZERO ROWS rather than erroring — the same failure shape as invariant
-- #1 in CLAUDE.md. After applying, check that /dashboard/documents as a guard
-- and the admin expiring-files overview / renewals queue still show rows
-- PRESENT, not merely that the pages render.

drop policy if exists edr_read on public.employee_document_records;

create policy edr_read on public.employee_document_records for select to authenticated
  using (
    (
      (select is_active_user())
      and (select exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.roles && array['admin'::text, 'supervisor'::text]
      ))
    )
    or exists (
      select 1 from public.employees e
      where e.id = employee_document_records.employee_id
        and (e.user_id = (select auth.uid())
             or e.linked_user_ids @> array[(select auth.uid())])
    )
  );
