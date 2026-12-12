-- Clear the phantom `accounting` ROLE out of the RLS perimeter, and narrow each
-- policy it appeared in to the roles that actually read the table.
--
-- Follows 20260827090000_hr_documents_select_admin_only.sql, whose header said
-- "Eight other RLS policies still key on the accounting ROLE; each grants to a
-- different real mix of supervisor/sa that IS real, so each needs its own
-- judgement." This is that judgement — and the count was wrong: there are
-- TWENTY-SIX, not eight (22 on public tables, 4 on storage.objects). The
-- design doc also mis-named one: the IAS policy is `ias_records_select_admin`,
-- not `ias_records_admin_select`.
--
-- ===========================================================================
-- WHY `accounting` IS DEAD IN ALL 26
-- ===========================================================================
-- `accounting` is overloaded. It is a live admin CLASSIFICATION (launchpad
-- tiles, card registry, cron audiences, `ADMIN_CLASSIFICATIONS`) — untouched
-- here — AND a phantom ROLE, which is what every one of these policies tests
-- via `profiles.roles && ARRAY['accounting']`. As a role it is:
--   * absent from the `UserRole` union (types/auth.ts:25) and from
--     `OPERATIONAL_ROLE_VALUES` = ['supervisor','sa','guard'], so no UI can
--     assign it and no `Record<UserRole,…>` map in lib/roles.ts has an entry;
--   * held by ZERO profiles, at any status (measured on prod 2026-08-27);
--   * never written by any code path — every `'accounting'` occurrence in app
--     source is the classification, verified by grep across app/ lib/
--     components/ types/;
--   * redundant even in theory: an admin who carries the `accounting`
--     CLASSIFICATION is by construction admin-tier, and `mergeAdminRoles()`
--     auto-injects `'admin'` into their roles — so the `admin` branch already
--     admits them.
-- Removing it therefore cannot change who can read anything. Everything below
-- that is NOT the accounting removal is called out explicitly, with evidence.
--
-- ===========================================================================
-- METHOD — grep by CLIENT TYPE, not by call site
-- ===========================================================================
-- A policy is a perimeter only where the reader holds the ANON key. Reads via
-- `createAdminClient()` (service role) bypass RLS entirely, so they say nothing
-- about which roles a policy needs. Every read site of all 26 objects was
-- traced back to its IMPORT (`@/lib/supabase/client` = browser anon,
-- `@/lib/supabase/server` = cookie anon, `@/lib/supabase/admin` = service role)
-- — a file often imports the anon client for `auth.getUser()` and then shadows
-- it with `const sb = createAdminClient()` inside each function, so this is
-- per-call-site, not per-file.
--
-- ⚠ VERIFY BY COUNTING ROWS, NOT BY LOADING PAGES. A wrong predicate here
-- returns ZERO ROWS rather than erroring. Post-apply checks belong on the
-- supervisor surfaces named below, asserting rows PRESENT.
--
-- ===========================================================================
-- WHAT IS *NOT* CHANGED, DELIBERATELY
-- ===========================================================================
--  * `discipline_officer` stays on `ias_records_select_admin`. It has zero
--    holders and every live reader is gated by requireDisciplineViewer /
--    requireDisciplineEditor / canViewSection(...,'discipline'), all of which
--    admit discipline-classified ADMINS — so on today's data it is as dead as
--    `accounting`. But CLAUDE.md invariant #18 documents it as retired-BUT-KEPT,
--    with its portal, role-home cards, IAS signer columns and notification
--    audience "intact and fully functional should a legacy account ever carry
--    it". Stripping its read grant would quietly break that promise. `accounting`
--    carries no such decision anywhere — that is the difference.
--  * The sibling policies that already scope supervisors properly are
--    untouched: biometric_violations_supervisor_read,
--    biometric_scan_events_supervisor_read,
--    biometric_import_batches_supervisor_read (each scoped through
--    detachment_supervisors / dar_supervisor_coverage), and
--    experience_milestone_awards_guard_self_read (own row + status='awarded').
--    Supervisor and guard access to those tables flows through THOSE, which is
--    why the broad role lists below can narrow without losing anyone.
--  * All INSERT/UPDATE/DELETE policies. This migration is SELECT-only.
--
-- ===========================================================================
-- SHAPE
-- ===========================================================================
-- Every policy is rewritten to the same shape as PR1's: `(select
-- is_active_user())` and the profiles lookup wrapped in `(select exists (…))`
-- so Postgres evaluates it ONCE as an InitPlan rather than once per row.
-- Several of the originals called `is_active_user()` bare and/or used a
-- scalar-subquery `(select roles from profiles …) && ARRAY[…]`, which is also
-- NULL-returning for a missing profile; `exists` is the clearer spelling and
-- the one the rest of the schema uses.


-- ---------------------------------------------------------------------------
-- 1. AWOL — 4 tables + the awol-letters bucket.  admin+supervisor+accounting -> admin
--
-- Every read site lives under /dashboard/admin/**, behind
-- app/dashboard/admin/layout.tsx `requireAdmin()` plus
-- awol-notices/layout.tsx `requireAdminSection('deployment')`; the CSV export
-- ROUTE HANDLERS (which no layout gates) carry their own
-- getAdminAccess() + canViewSection(access,'deployment'). A plain supervisor
-- fails isAdminRole() and is redirected before any query runs, and
-- app/dashboard/supervisors-portal/** contains ZERO references to any of these
-- four tables or the bucket. The `supervisor` grant was unreachable.
--
-- awol_batches and the awol-letters bucket have NO anon reader at all — every
-- call site is createAdminClient(). They are narrowed for consistency, at zero
-- behavioural risk.
-- ---------------------------------------------------------------------------

drop policy if exists awol_cases_read on public.awol_cases;
create policy awol_cases_read on public.awol_cases for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists awol_notices_read on public.awol_notices;
create policy awol_notices_read on public.awol_notices for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists awol_batches_read on public.awol_batches;
create policy awol_batches_read on public.awol_batches for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists awol_notice_remails_read on public.awol_notice_remails;
create policy awol_notice_remails_read on public.awol_notice_remails for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists awol_letters_select on storage.objects;
create policy awol_letters_select on storage.objects for select to authenticated
  using (
    (select is_active_user())
    and bucket_id = 'awol-letters'
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );


-- ---------------------------------------------------------------------------
-- 2. BIOMETRICS — 5 `*_admin_read` policies.  admin+accounting -> admin
--
-- These never carried `supervisor`: supervisors read biometric_violations /
-- biometric_scan_events / biometric_import_batches through their own
-- DETACHMENT-SCOPED `*_supervisor_read` policies (migration 20260530010100),
-- which this migration does not touch — so the supervisors-portal Audits tab
-- and the supervisor role-home audits fetcher keep working unchanged.
-- biometric_scans and biometric_unmapped_scans have no supervisor policy and no
-- supervisor-facing reader, which is consistent.
--
-- The `admin` branch is genuinely load-bearing here, not merely defensive:
-- app/dashboard/admin/activity/actions.ts:loadMoreActivity reads
-- biometric_violations through the anon client behind only
-- `if (!access) return []` on getAdminAccess() — which is non-null for ANY
-- signed-in session. RLS is the only thing stopping a guard from paging that
-- feed. (Flagged for a separate fix; not widened or narrowed here.)
-- ---------------------------------------------------------------------------

drop policy if exists biometric_scans_admin_read on public.biometric_scans;
create policy biometric_scans_admin_read on public.biometric_scans for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists biometric_scan_events_admin_read on public.biometric_scan_events;
create policy biometric_scan_events_admin_read on public.biometric_scan_events for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists biometric_violations_admin_read on public.biometric_violations;
create policy biometric_violations_admin_read on public.biometric_violations for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists biometric_unmapped_scans_admin_read on public.biometric_unmapped_scans;
create policy biometric_unmapped_scans_admin_read on public.biometric_unmapped_scans for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists biometric_import_batches_admin_read on public.biometric_import_batches;
create policy biometric_import_batches_admin_read on public.biometric_import_batches for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

-- The biometric-csv bucket: admin+supervisor+accounting -> admin.
-- The ONLY code in the repo that names this bucket is
-- manhour/biometrics/upload/actions.ts:92, an UPLOAD through
-- createAdminClient() — no download, list or createSignedUrl call exists
-- anywhere. `supervisor` is vestigial exactly as it was on hr-documents: the
-- supervisor Audits tab only UPDATEs biometric_violations.supervisor_response*,
-- it never touches the CSV objects. `admin` is kept so a future signed-URL
-- readback by the section that owns these objects does not need a migration.
drop policy if exists biometric_csv_select on storage.objects;
create policy biometric_csv_select on storage.objects for select to authenticated
  using (
    (select is_active_user())
    and bucket_id = 'biometric-csv'
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );


-- ---------------------------------------------------------------------------
-- 3. IAS — accounting only.  admin+discipline_officer+accounting
--                         -> admin+discipline_officer
--
-- `discipline_officer` is KEPT — see "WHAT IS NOT CHANGED" above.
--
-- The `admin` branch matters more here than anywhere else in this migration:
-- app/dashboard/admin/discipline-cases/DisciplineNewItemsBanner.tsx polls
-- ias_records every 60s from the BROWSER client (`@/lib/supabase/client`).
-- A browser client runs on the user's own session regardless of which page
-- rendered it, so the page's requireAdminSection('discipline') gate does not
-- constrain that query at all — this policy is the entire perimeter for it.
-- ---------------------------------------------------------------------------

drop policy if exists ias_records_select_admin on public.ias_records;
create policy ias_records_select_admin on public.ias_records for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin'::text, 'discipline_officer'::text]
    ))
  );


-- ---------------------------------------------------------------------------
-- 4. DMC / MANHOUR — 3 tables + 2 buckets
--
-- dmc_documents: admin+supervisor+sa+accounting -> admin+supervisor.
--   `supervisor` is REAL and stays: app/dashboard/supervisors-portal/dmc/page.tsx:618
--   reads the table through the cookie-anon client behind
--   requireSupervisorOrAdminPage(), and its own comment says so — "RLS policy
--   dmc_documents_staff_select already permits supervisors to SELECT."
--   `sa` goes: the only SA-side DMC route,
--   reports/securityassistant/mcdonalds/dtr/dmc/page.tsx, is a pure
--   permanentRedirect() stub to the admin surface — it never reads the table,
--   and requireSupervisorOrAdminPage() does not admit `sa` anyway.
--
-- dmc_line_items: -> admin. There is NO `.select()` on this table anywhere in
--   the repo — its only two references are INSERTs in manhour/dmc/actions.ts,
--   both behind requireAdminSectionEdit('manhour-dmc'). The drift-detection
--   reader it was built for was never wired up.
--
-- manhour_documents: -> admin. Its only anon read is
--   manhour/archive/actions.ts:56 (voidDocument), gated requireAdmin() +
--   requireSectionEdit('manhour'). The v_manhour_archive view that backs the
--   archive grid is hardened separately (security_invoker + SELECT revoked from
--   anon/authenticated), so it cannot be reached with an anon key at all.
--
-- Both storage buckets: -> admin. Every signed-URL mint for dmc-documents and
--   manhour-documents goes through createAdminClient(), INCLUDING the
--   id-based getArchiveSignedUrl reworked in PR1. The browser client touches
--   manhour-documents only to upload/remove, which the separate
--   manhour_documents_obj_insert/_delete policies gate to admins. No anon
--   SELECT path exists for either bucket.
-- ---------------------------------------------------------------------------

drop policy if exists dmc_documents_staff_select on public.dmc_documents;
create policy dmc_documents_staff_select on public.dmc_documents for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin'::text, 'supervisor'::text]
    ))
  );

drop policy if exists dmc_line_items_staff_select on public.dmc_line_items;
create policy dmc_line_items_staff_select on public.dmc_line_items for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists manhour_documents_staff_select on public.manhour_documents;
create policy manhour_documents_staff_select on public.manhour_documents for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists dmc_documents_obj_select on storage.objects;
create policy dmc_documents_obj_select on storage.objects for select to authenticated
  using (
    (select is_active_user())
    and bucket_id = 'dmc-documents'
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists manhour_documents_obj_select on storage.objects;
create policy manhour_documents_obj_select on storage.objects for select to authenticated
  using (
    (select is_active_user())
    and bucket_id = 'manhour-documents'
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );


-- ---------------------------------------------------------------------------
-- 5. HR / EMPLOYEE PROFILE — 9 tables
--
-- Eight of the nine are read by exactly one anon surface: the matching tab on
-- app/dashboard/admin/human-resources/employees/[id], which sits behind BOTH
-- app/dashboard/admin/layout.tsx `requireAdmin()` and
-- human-resources/layout.tsx `requireAdminSection('human-resources')`. A plain
-- supervisor fails isAdminRole() at the outer gate and has an empty
-- `admin_classifications`, so canViewSection() denies at the inner one — the
-- `supervisor` grant admitted nobody who could reach a reader. (uniform_releases
-- has a second anon reader, the admin-dashboard Uniform Releases health card,
-- also behind requireAdmin().)
--
-- employee_offenses is the ONE exception and KEEPS `supervisor`: two real
-- cookie-anon reads live in the supervisors portal —
-- supervisors-portal/roster/page.tsx:312 and
-- supervisors-portal/guards/[id]/page.tsx:82 — both behind
-- requireSupervisorOrAdminPage(), which admits `supervisor` without admin.
-- It is also normalised from `TO public` to `TO authenticated`: `anon` holds
-- the table GRANT, so the policy was being evaluated for logged-out requests
-- and only the NULL `auth.uid()` was stopping them (verified: anon sees 0 rows
-- today). That is a footgun, not a defence — one future `GRANT SELECT … TO anon`
-- would expose every row. `TO authenticated` removes the possibility.
--
-- experience_milestone_awards keeps its SEPARATE guard self-read policy
-- (own row + status='awarded'), which is what the guard-home "Years of Service"
-- card actually uses — the two are not merged; they have different intents.
--
-- NOTE (correctness, not security, no change made): the guard-home card also
-- reads v_guard_experience_days, whose out_ivals CTE selects from
-- employee_prior_employment. The view is security_invoker, so under this policy
-- a guard sees zero prior-employment rows and their own outside-tenure silently
-- reads as 0. That is already true today — this migration does not change it —
-- but it is a product decision waiting to be made, not an accident to fix here.
-- ---------------------------------------------------------------------------

drop policy if exists disciplinary_records_admin_select on public.disciplinary_records;
create policy disciplinary_records_admin_select on public.disciplinary_records for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists employee_memorandums_select on public.employee_memorandums;
create policy employee_memorandums_select on public.employee_memorandums for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists employee_appraisals_select on public.employee_appraisals;
create policy employee_appraisals_select on public.employee_appraisals for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists ebi_select on public.employee_background_investigations;
create policy ebi_select on public.employee_background_investigations for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

-- KEEPS supervisor (supervisors-portal roster + guard profile), and moves off
-- `TO public`.
drop policy if exists employee_offenses_read on public.employee_offenses;
create policy employee_offenses_read on public.employee_offenses for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin'::text, 'supervisor'::text]
    ))
  );

drop policy if exists employee_prior_employment_select on public.employee_prior_employment;
create policy employee_prior_employment_select on public.employee_prior_employment for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists employee_work_experience_select on public.employee_work_experience;
create policy employee_work_experience_select on public.employee_work_experience for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists experience_milestone_awards_select on public.experience_milestone_awards;
create policy experience_milestone_awards_select on public.experience_milestone_awards for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );

drop policy if exists uniform_releases_select on public.uniform_releases;
create policy uniform_releases_select on public.uniform_releases for select to authenticated
  using (
    (select is_active_user())
    and (select exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles && array['admin'::text]
    ))
  );
