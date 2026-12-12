-- 20261005100100_inspection_owner_update.sql
-- PR 2d: the inspection detail pages offer Edit to the submitter and the edit
-- actions admit the submitter, but every table's only UPDATE policy was
-- admin-only, so an SA's save silently updated 0 rows. Owners may now update
-- their own LIVE inspection; they can neither trash it here (service-role
-- soft delete is the path) nor hand it to someone else. The Planet Sports
-- admin policies gain the is_active_user() check the McDonald's ones have.

drop policy if exists "sa_inspections_sp: owner update" on public.sa_inspections_sp;
create policy "sa_inspections_sp: owner update" on public.sa_inspections_sp
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_det: owner update" on public.sa_inspections_det;
create policy "sa_inspections_det: owner update" on public.sa_inspections_det
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_planet_sports_sp: owner update" on public.sa_inspections_planet_sports_sp;
create policy "sa_inspections_planet_sports_sp: owner update" on public.sa_inspections_planet_sports_sp
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_planet_sports_det: owner update" on public.sa_inspections_planet_sports_det;
create policy "sa_inspections_planet_sports_det: owner update" on public.sa_inspections_planet_sports_det
  for update to authenticated
  using ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null)
  with check ((select public.is_active_user()) and submitted_by = (select auth.uid()) and deleted_at is null);

drop policy if exists "sa_inspections_planet_sports_sp: admin update" on public.sa_inspections_planet_sports_sp;
create policy "sa_inspections_planet_sports_sp: admin update" on public.sa_inspections_planet_sports_sp
  for update to authenticated
  using ((select public.is_active_user()) and ((select profiles.roles from public.profiles where profiles.id = (select auth.uid())) @> array['admin'::text]))
  with check ((select public.is_active_user()) and ((select profiles.roles from public.profiles where profiles.id = (select auth.uid())) @> array['admin'::text]));

drop policy if exists "sa_inspections_planet_sports_det: admin update" on public.sa_inspections_planet_sports_det;
create policy "sa_inspections_planet_sports_det: admin update" on public.sa_inspections_planet_sports_det
  for update to authenticated
  using ((select public.is_active_user()) and ((select profiles.roles from public.profiles where profiles.id = (select auth.uid())) @> array['admin'::text]))
  with check ((select public.is_active_user()) and ((select profiles.roles from public.profiles where profiles.id = (select auth.uid())) @> array['admin'::text]));

-- ---------------------------------------------------------------------------
-- Column guard: an owner's UPDATE must not reach review / identity / lifecycle
-- columns.
--
-- WHY. The owner policies above are ROW-level: they decide WHICH row an SA may
-- update, never WHICH COLUMNS. Before this migration the only UPDATE policy was
-- admin-only, so nothing had to restrict columns; once owners may update their
-- own inspection, an SA with their own JWT could PATCH `review_status` straight
-- through PostgREST (self-approve), rewrite `reviewer_notes`, re-attribute the
-- row via `sa_id`, or clear/forge `deleted_at` / `submitted_by` — all of which
-- the app keeps admin-only (reviewSAInspectionDet) or service-role-only
-- (soft delete). Found in the 2d whole-branch review.
--
-- PATTERN. Same as 20260930170000_sa_payroll_dmc_column_guard.sql: a BEFORE
-- UPDATE trigger branching on the JWT `role` claim (never current_user). Only
-- `authenticated` is restricted; service_role and no-JWT callers (postgres /
-- migrations) pass. SECURITY INVOKER with a pinned search_path. An ACTIVE ADMIN
-- is exempt (same predicate as the admin policies): admins still review.
-- Guarded columns: id (the primary key — a changed id breaks detail/share links
-- and detaches grammar records that store table:id), review_status,
-- reviewer_notes, sa_id, submitted_by, submitted_at, deleted_at, deleted_by,
-- client_submission_id and (_sp tables) inspection_ref.
-- Deliberately NOT guarded: every content column, and `overall_score` (it is
-- recomputed by trg_compute_inspection_score when content is edited).
-- One function serves all four tables; `inspection_ref` exists only on the two
-- `_sp` tables, so it is compared through to_jsonb() (null = null elsewhere).

CREATE OR REPLACE FUNCTION public.enforce_inspection_owner_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF NEW.id                    IS NOT DISTINCT FROM OLD.id
  AND NEW.review_status        IS NOT DISTINCT FROM OLD.review_status
  AND NEW.reviewer_notes       IS NOT DISTINCT FROM OLD.reviewer_notes
  AND NEW.sa_id                IS NOT DISTINCT FROM OLD.sa_id
  AND NEW.submitted_by         IS NOT DISTINCT FROM OLD.submitted_by
  AND NEW.submitted_at         IS NOT DISTINCT FROM OLD.submitted_at
  AND NEW.deleted_at           IS NOT DISTINCT FROM OLD.deleted_at
  AND NEW.deleted_by           IS NOT DISTINCT FROM OLD.deleted_by
  AND NEW.client_submission_id IS NOT DISTINCT FROM OLD.client_submission_id
  AND to_jsonb(NEW) -> 'inspection_ref' IS NOT DISTINCT FROM to_jsonb(OLD) -> 'inspection_ref' THEN
    RETURN NEW;
  END IF;

  -- A protected column changed: only an active admin may do that.
  IF (SELECT public.is_active_user())
  AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Only an admin can change the review, owner or status of an inspection.'
    USING ERRCODE = '42501';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_inspection_owner_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sa_inspections_sp_owner_column_guard ON public.sa_inspections_sp;
CREATE TRIGGER trg_sa_inspections_sp_owner_column_guard
  BEFORE UPDATE ON public.sa_inspections_sp
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_det_owner_column_guard ON public.sa_inspections_det;
CREATE TRIGGER trg_sa_inspections_det_owner_column_guard
  BEFORE UPDATE ON public.sa_inspections_det
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_planet_sports_sp_owner_column_guard ON public.sa_inspections_planet_sports_sp;
CREATE TRIGGER trg_sa_inspections_planet_sports_sp_owner_column_guard
  BEFORE UPDATE ON public.sa_inspections_planet_sports_sp
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_planet_sports_det_owner_column_guard ON public.sa_inspections_planet_sports_det;
CREATE TRIGGER trg_sa_inspections_planet_sports_det_owner_column_guard
  BEFORE UPDATE ON public.sa_inspections_planet_sports_det
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();
