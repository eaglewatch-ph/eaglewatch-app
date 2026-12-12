-- 20261006100200_inspection_owner_insert_guard.sql
--
-- 3a Task 10 (owner-added 2026-10-05). 2d (20261005100100) made
-- enforce_inspection_owner_columns a BEFORE UPDATE guard, so an owner can no
-- longer approve, re-attribute, backdate or trash an inspection by EDITING it.
-- The same columns were still open at INSERT. Prod facts (read-only probe,
-- 2026-10-05): the "sa insert" policies check only submitted_by = auth.uid()
-- (+ is_active_user() on the two McDonald's tables; the two Planet Sports ones
-- are TO public without it); review_status is NOT NULL DEFAULT 'pending' with a
-- CHECK admitting reviewed/approved; reviewer_notes, deleted_at, deleted_by,
-- inspection_ref default null and are writable; submitted_at DEFAULT now() is
-- overridable; sa_id has no default. A signed-in SA posting straight to
-- PostgREST could create an inspection that is already approved, carries
-- reviewer notes, is pre-trashed, has a forged/duplicate inspection_ref, is
-- attributed to another employee, or is backdated.
--
-- Legitimate inserts are unchanged: all four app paths (McDonald's + Planet
-- Sports, store + detachment, online + offline replay) use the user-session
-- client and set only sa_id (the caller's own employee — linked through
-- employees.user_id or linked_user_ids — or null on the _sp tables),
-- submitted_by = auth.uid(), client_submission_id and content columns.
--
-- Trigger order: this guard (trg_sa_inspections_…_owner_column_guard) sorts
-- before trg_set_inspection_ref (trg_sa… < trg_se…), so a legit insert reaches
-- it with inspection_ref still NULL; a non-null value can only be caller-
-- supplied and is refused rather than overwritten.
--
-- The employees lookup runs as the caller (SECURITY INVOKER): employees SELECT
-- is gated by is_active_user() (20260604151000), so an inactive caller's own
-- sa_id finds nothing and is refused — the policy refuses them too.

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

  -- INSERT (3a, 20261006100200). Decided entirely here, BEFORE any reference to
  -- OLD (unassigned on INSERT) — every path ends in RETURN NEW or RAISE.
  IF TG_OP = 'INSERT' THEN
    -- An active admin may create any row (same predicate as the UPDATE branch).
    IF (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text] THEN
      RETURN NEW;
    END IF;
    -- The filing time is the server's clock, never the client's.
    NEW.submitted_at := now();
    IF NEW.review_status = 'pending'
    AND NEW.reviewer_notes IS NULL
    AND NEW.deleted_at IS NULL
    AND NEW.deleted_by IS NULL
    AND (to_jsonb(NEW) ->> 'inspection_ref') IS NULL
    AND (NEW.sa_id IS NULL OR EXISTS (
          SELECT 1 FROM public.employees e
           WHERE e.id = NEW.sa_id
             AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        )) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Only an admin can create an inspection that is already reviewed, trashed, numbered or filed for someone else.'
      USING ERRCODE = '42501';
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
  BEFORE INSERT OR UPDATE ON public.sa_inspections_sp
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_det_owner_column_guard ON public.sa_inspections_det;
CREATE TRIGGER trg_sa_inspections_det_owner_column_guard
  BEFORE INSERT OR UPDATE ON public.sa_inspections_det
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_planet_sports_sp_owner_column_guard ON public.sa_inspections_planet_sports_sp;
CREATE TRIGGER trg_sa_inspections_planet_sports_sp_owner_column_guard
  BEFORE INSERT OR UPDATE ON public.sa_inspections_planet_sports_sp
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

DROP TRIGGER IF EXISTS trg_sa_inspections_planet_sports_det_owner_column_guard ON public.sa_inspections_planet_sports_det;
CREATE TRIGGER trg_sa_inspections_planet_sports_det_owner_column_guard
  BEFORE INSERT OR UPDATE ON public.sa_inspections_planet_sports_det
  FOR EACH ROW EXECUTE FUNCTION public.enforce_inspection_owner_columns();

-- Planet Sports insert policies: match McDonald's — authenticated only, active accounts only.
DROP POLICY IF EXISTS "sa_inspections_planet_sports_sp: sa insert" ON public.sa_inspections_planet_sports_sp;
CREATE POLICY "sa_inspections_planet_sports_sp: sa insert"
  ON public.sa_inspections_planet_sports_sp
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()));

DROP POLICY IF EXISTS "sa_inspections_planet_sports_det: sa insert" ON public.sa_inspections_planet_sports_det;
CREATE POLICY "sa_inspections_planet_sports_det: sa insert"
  ON public.sa_inspections_planet_sports_det
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()));
