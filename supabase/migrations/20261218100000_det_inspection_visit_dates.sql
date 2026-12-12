-- 20261218100000_det_inspection_visit_dates.sql
--
-- Detachment Inspections (sa_inspections_det + sa_inspections_planet_sports_det) get a real, dated visit span so SA payroll can
-- credit the typed time_in -> time_out on the visit date. Until now payroll keyed on inspection_time, which no writer ever sets, so
-- no detachment inspection has ever counted (plan docs/superpowers/plans/2026-11-17-det-inspection-payroll-dates.md). Mirrors the SP
-- migrations 20261104120000 (visit dates + guard) and 20261105100000 (inspected_at); the existing time_in / time_out columns are
-- the clock times of the span.
--
--   1. visit_date date, end_date date on both tables. Nullable, NO data change here: every existing row stays undated (both NULL)
--      and keeps earning nothing until the separate backfill (20261218100100) or an admin dates it.
--   2. CHECK det_visit_span_valid: undated (both dates NULL) OR dated: visit_date, end_date, time_in, time_out all set, end_date in
--      [visit_date, visit_date + 1], span in (0, 720] minutes. Binds every role, service_role included.
--   3. inspected_at timestamptz GENERATED ALWAYS ... STORED: the visit start for a dated row, submitted_at for an undated one
--      (list ordering / filtering / recency; the database computes it, a writer naming it is refused with 428C9).
--   4. Indexes (sa_id, visit_date) and (inspected_at DESC) WHERE deleted_at IS NULL.
--   5. Guard trigger det_inspection_visit_dates_guard (BEFORE INSERT OR UPDATE, both tables), sibling of
--      sp_inspection_visit_dates_guard using time_in / time_out. For a signed-in user session that is NOT in the admin tier:
--        INSERT  a dated row needs visit_date in [today PHT - 7, today PHT] and no locked DMC (approved, or pending AND submitted;
--                lib/sa-payroll/dmc-lock.ts isDmcLocked) for the payroll period holding it. An insert naming ANOTHER SA gets RETURN NEW
--                (RLS refuses it; running the lock lookup would be an oracle on that SA's payroll state).
--        UPDATE  for EVERY update by the row's owner (the caller is linked to OLD.sa_id through employees.user_id / linked_user_ids,
--                NOT submitted_by), whichever columns change (ratings, remarks, detachment_id, photo ...): the anchor
--                coalesce(OLD.visit_date, Manila date of OLD.submitted_at) must be within 7 days (42501 "more than 7 days old"), and
--                after taking the per-SA advisory lock the period holding the anchor must have no locked DMC (42501 "in a payroll
--                period"). Then, as for SP, adding or removing the dates and changing visit_date / end_date / time_in / time_out on a
--                dated row are admin-only. A non-owner non-admin (a relinked row: submitted_by = caller, sa_id not theirs) gets
--                RETURN NEW with no lock wait: the UPDATE policy's WITH CHECK is the single refusal path.
--      The admin tier, service_role (server code, soft delete, trash) and no-JWT callers (migrations, the backfill) pass untouched.
--      An undated row's anchor is its filing date, so an SA can still correct an undated row's times and notes for 7 days from filing
--      while the period is open; after that only an admin can. Undated rows carry no payroll credit, so the lock is protective only.
--
-- NOTE for owners: SA edits of an existing report are now window- and lock-gated on EVERY column, not only the dates (the SP trigger
-- only froze dates). Direct PostgREST updates hit the same rule as the server action (Task 5 gives the friendly copy first).
--
-- SECURITY DEFINER (invariant 17: DEFINER guards read the JWT role claim, never current_user): the lock lookup reads sa_payroll_dmcs /
-- payroll_periods, which must not depend on the caller's RLS visibility. Pinned search_path = '', everything schema-qualified, EXECUTE
-- revoked from PUBLIC, anon, authenticated (a trigger function is never called through the API). No policy change, no new grant.
-- Trigger order: trg_<table>_owner_column_guard (owner columns) sorts before trg_<table>_visit_dates_guard; they check disjoint
-- columns and each passes or raises, so the order does not matter.
--
-- RESIDUALS the DB cannot enforce: (i) visit_date is trusted from the caller inside the window and an unlocked period (the approval
-- fingerprint / approved-drift check catch it at review); (ii) a payroll period with no DMC row yet cannot read as locked.
--
-- LOCKS: ADD COLUMN (nullable, no default) is instant but takes ACCESS EXCLUSIVE; the generated column rewrites the table; ADD
-- CONSTRAINT scans it once; CREATE INDEX blocks writes while it builds (about 110 rows in total: milliseconds). One DO block sets
-- lock_timeout (3 s) and transaction_timeout (20 s) INSIDE it (a top-level SET LOCAL is a no-op when the file is applied statement by
-- statement); if a wait times out nothing applied, re-apply in a quiet minute; every statement is idempotent.
-- Additive: SAFE BEFORE the code deploys, and the code needs it FIRST (the new readers select visit_date).
-- Rollback: DROP TRIGGER trg_sa_inspections_det_visit_dates_guard ON public.sa_inspections_det and the planet_sports twin;
--   DROP FUNCTION public.det_inspection_visit_dates_guard(); drop the four indexes and the det_visit_span_valid constraints, then
--   the inspected_at, visit_date and end_date columns on both tables (dated rows lose their dates; payroll credits nothing for them).

-- BEGIN DET VISIT DATES
CREATE OR REPLACE FUNCTION public.det_inspection_visit_dates_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $det$
DECLARE
  v_role   text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_today  date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_owner  boolean;
  v_anchor date;
BEGIN
  -- service_role (server code), anon (cannot reach these tables) and no-JWT callers (postgres / migrations) pass; only a signed-in
  -- user session is checked, and the admin tier is exempt.
  IF v_role <> 'authenticated' OR coalesce((SELECT public.is_admin_tier()), false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.visit_date IS NULL THEN
      RETURN NEW;                      -- undated filing (legacy queued payload): nothing is credited for it
    END IF;
    IF NEW.visit_date > v_today THEN
      RAISE EXCEPTION 'A visit cannot be dated in the future.'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.visit_date < v_today - 7 THEN
      RAISE EXCEPTION 'This visit date is more than 7 days ago. Ask an admin to record it.'
        USING ERRCODE = '23514';
    END IF;
    -- Only for a record the caller IS (see the header): a non-owner (and a NULL sa_id) gets RETURN NEW and RLS refuses.
    v_owner := EXISTS (SELECT 1 FROM public.employees e
                        WHERE e.id = NEW.sa_id
                          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
    IF NOT v_owner THEN
      RETURN NEW;
    END IF;
    -- SAME per-SA key as submit_sa_payroll_dmc / apply / revert / the sound-off End guard: taken BEFORE the lock lookup so a concurrent
    -- Submit either commits first (the EXISTS below sees it and refuses) or waits for this insert and then snapshots it.
    PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || NEW.sa_id::text));
    IF EXISTS (
      SELECT 1
        FROM public.sa_payroll_dmcs d
        JOIN public.payroll_periods p ON p.id = d.payroll_period_id
       WHERE d.sa_id = NEW.sa_id
         AND NEW.visit_date BETWEEN p.start_date AND p.end_date
         AND (d.review_status = 'approved' OR (d.review_status = 'pending' AND d.submitted_at IS NOT NULL))
    ) THEN
      RAISE EXCEPTION 'This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE. Only the row's owner is checked here; anyone else is left to the UPDATE policy (no lock wait, no oracle).
  v_owner := EXISTS (SELECT 1 FROM public.employees e
                      WHERE e.id = OLD.sa_id
                        AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
  IF NOT v_owner THEN
    RETURN NEW;
  END IF;

  -- Window + period lock for EVERY owner edit, whatever columns change (a full-row PATCH re-sending unchanged values included).
  v_anchor := coalesce(OLD.visit_date, (OLD.submitted_at AT TIME ZONE 'Asia/Manila')::date);
  IF v_anchor < v_today - 7 THEN
    RAISE EXCEPTION 'This inspection is more than 7 days old. Ask an admin to change it.'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || OLD.sa_id::text));
  IF EXISTS (
    SELECT 1
      FROM public.sa_payroll_dmcs d
      JOIN public.payroll_periods p ON p.id = d.payroll_period_id
     WHERE d.sa_id = OLD.sa_id
       AND v_anchor BETWEEN p.start_date AND p.end_date
       AND (d.review_status = 'approved' OR (d.review_status = 'pending' AND d.submitted_at IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'This inspection is in a payroll period that is already submitted or approved. Ask an admin to change it.'
      USING ERRCODE = '42501';
  END IF;

  IF (OLD.visit_date IS NULL) IS DISTINCT FROM (NEW.visit_date IS NULL) THEN
    RAISE EXCEPTION 'Only an admin can add or remove the visit dates of an inspection.'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.visit_date IS NOT NULL
     AND (NEW.visit_date IS DISTINCT FROM OLD.visit_date
          OR NEW.end_date IS DISTINCT FROM OLD.end_date
          OR NEW.time_in  IS DISTINCT FROM OLD.time_in
          OR NEW.time_out IS DISTINCT FROM OLD.time_out) THEN
    RAISE EXCEPTION 'Only an admin can change the dates or times of a recorded inspection visit.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$det$;
COMMENT ON FUNCTION public.det_inspection_visit_dates_guard() IS
  'BEFORE INSERT OR UPDATE on sa_inspections_det / sa_inspections_planet_sports_det: for a non-admin user session, a dated insert needs the 7-day window and an unlocked payroll period; every owner update needs the same window and lock on its anchor date, and the visit dates are frozen. 20261218100000.';
REVOKE ALL ON FUNCTION public.det_inspection_visit_dates_guard() FROM PUBLIC, anon, authenticated;

DO $det$
DECLARE
  v_t text;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_planet_sports_det'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS visit_date date, ADD COLUMN IF NOT EXISTS end_date date', v_t);
    EXECUTE format('COMMENT ON COLUMN public.%I.visit_date IS %L', v_t,
      'PHT calendar date the detachment inspection visit started. NULL = undated row (payroll credits nothing for it). Set with end_date, time_in and time_out or not at all.');
    EXECUTE format('COMMENT ON COLUMN public.%I.end_date IS %L', v_t,
      'PHT calendar date the visit ended: visit_date, or visit_date + 1 for an overnight visit. NULL = undated row.');

    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS det_visit_span_valid', v_t);
    EXECUTE format($c$ALTER TABLE public.%I ADD CONSTRAINT det_visit_span_valid CHECK (
      (visit_date IS NULL AND end_date IS NULL)
      OR (visit_date IS NOT NULL AND end_date IS NOT NULL AND time_in IS NOT NULL AND time_out IS NOT NULL
          AND end_date BETWEEN visit_date AND visit_date + 1
          AND time_in < time '24:00' AND time_out < time '24:00'
          AND ((end_date - visit_date) * 1440 + extract(epoch FROM (time_out - time_in)) / 60) > 0
          AND ((end_date - visit_date) * 1440 + extract(epoch FROM (time_out - time_in)) / 60) <= 720)
    )$c$, v_t);

    EXECUTE format($c$ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS inspected_at timestamptz GENERATED ALWAYS AS (
      CASE WHEN visit_date IS NOT NULL AND time_in IS NOT NULL
           THEN (visit_date + time_in) AT TIME ZONE 'Asia/Manila'
           ELSE submitted_at END) STORED$c$, v_t);
    EXECUTE format('COMMENT ON COLUMN public.%I.inspected_at IS %L', v_t,
      'When the detachment was inspected. DATED row (visit_date set): the visit START, visit_date + time_in read as Asia/Manila wall time. UNDATED row: submitted_at. Generated by the database; never written. Use this, not submitted_at, for ordering, filtering and "last inspected".');

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (sa_id, visit_date)', 'idx_' || v_t || '_sa_visit_date', v_t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (inspected_at DESC) WHERE deleted_at IS NULL', 'idx_' || v_t || '_inspected_at', v_t);

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'trg_' || v_t || '_visit_dates_guard', v_t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.det_inspection_visit_dates_guard()',
      'trg_' || v_t || '_visit_dates_guard', v_t);
  END LOOP;
END $det$;

-- ======================================================================================================================
-- 6. An SA's own Trash of an inspection, locked against their own payroll Submit (review R1-B2)
-- ======================================================================================================================
-- The app's pre-check (reports-trash/actions.ts) reads the SA's settled payroll windows and a later plain service-role UPDATE moves the
-- rows; the det guard exempts service_role, so an SA's Trash could race their own Submit and both succeed, dropping an inspection a
-- submitted payroll was built from. Same shape as trash_own_sa_soundoffs_guarded (20261020100001): under the per-SA advisory lock
-- submit_sa_payroll_dmc takes (hashtext('sa_payroll_sa:' || sa_id)) the function re-checks that no settled DMC (submitted OR decided,
-- lib/sa-payroll/submitted-window.ts) holds a row's CREDITED day, then soft-deletes, in one statement (all or nothing). Credited day: the
-- visit_date of a dated row; for a legacy SP row the PHT date of its START (submitted_at - time_spent_mins, 60 when missing, as the ledger
-- credits it); an undated det row credits nothing and is exempt. Only the actor's OWN live rows (submitted_by = p_actor) are touched, like
-- the plain path it replaces for non-admins; admins are exempt from the lock and keep the plain UPDATE. service_role only.
-- Reply: {status:'trashed', count, ids} | {status:'submitted_window', periods:[codes]}; bad input RAISEs 22023.
CREATE OR REPLACE FUNCTION public.trash_own_sa_inspections_guarded(
  p_actor uuid,
  p_table text,
  p_ids   uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $trash$
DECLARE
  v_sa    uuid;
  v_day   text;
  v_codes text[];
  v_ids   jsonb;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'trash_own_sa_inspections_guarded: actor is required' USING ERRCODE = '22023';
  END IF;
  IF p_table IS NULL OR p_table <> ALL (ARRAY['sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_det']) THEN
    RAISE EXCEPTION 'trash_own_sa_inspections_guarded: unknown inspection table' USING ERRCODE = '22023';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'trash_own_sa_inspections_guarded: 1 to 200 inspection ids are required' USING ERRCODE = '22023';
  END IF;

  -- The credited PHT day of a row (NULL = credits nothing). Det rows credit only a dated visit; SP rows fall back to the legacy start.
  v_day := CASE WHEN p_table IN ('sa_inspections_det', 'sa_inspections_planet_sports_det')
                THEN 't.visit_date'
                ELSE 'coalesce(t.visit_date, timezone(''Asia/Manila'', t.submitted_at - greatest(0, coalesce(t.time_spent_mins, 60)) * interval ''1 minute'')::date)'
           END;

  -- 1) the per-SA serialization point, one lock per distinct SA in sorted order (a Submit by the same SA that queues behind it, or
  --    commits first, is covered: the check below sees it. A Submit that has already read the SA's rows when this Trash commits is NOT
  --    covered; tracked in issue #2342)
  FOR v_sa IN EXECUTE format(
    'SELECT DISTINCT t.sa_id FROM public.%I t WHERE t.id = ANY ($1) AND t.submitted_by = $2 AND t.deleted_at IS NULL AND t.sa_id IS NOT NULL ORDER BY t.sa_id', p_table)
    USING p_ids, p_actor
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  END LOOP;

  -- 2) row locks, id order, then the settled-period check on what is now stable
  EXECUTE format('SELECT 1 FROM public.%I t WHERE t.id = ANY ($1) AND t.submitted_by = $2 AND t.deleted_at IS NULL ORDER BY t.id FOR UPDATE', p_table)
    USING p_ids, p_actor;

  EXECUTE format($q$
    SELECT array_agg(DISTINCT q.c ORDER BY q.c)
      FROM (SELECT coalesce(p.period_code, p.start_date::text) AS c
              FROM (SELECT t.sa_id, %s AS day FROM public.%I t
                     WHERE t.id = ANY ($1) AND t.submitted_by = $2 AND t.deleted_at IS NULL AND t.sa_id IS NOT NULL) r
              JOIN public.sa_payroll_dmcs d ON d.sa_id = r.sa_id AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending')
              JOIN public.payroll_periods p ON p.id = d.payroll_period_id AND r.day BETWEEN p.start_date AND p.end_date) q
  $q$, v_day, p_table) INTO v_codes USING p_ids, p_actor;
  IF v_codes IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'submitted_window', 'periods', to_jsonb(v_codes));
  END IF;

  -- 3) all or nothing: ONE statement
  EXECUTE format($q$
    WITH u AS (
      UPDATE public.%I t SET deleted_at = now(), deleted_by = $2
       WHERE t.id = ANY ($1) AND t.submitted_by = $2 AND t.deleted_at IS NULL
      RETURNING t.id)
    SELECT coalesce(jsonb_agg(u.id ORDER BY u.id), '[]'::jsonb) FROM u
  $q$, p_table) INTO v_ids USING p_ids, p_actor;
  RETURN jsonb_build_object('status', 'trashed', 'count', jsonb_array_length(v_ids), 'ids', v_ids);
END;
$trash$;
COMMENT ON FUNCTION public.trash_own_sa_inspections_guarded(uuid, text, uuid[]) IS
  'An SA''s own soft delete of SP / det inspections under the per-SA payroll advisory lock: refuses a row whose credited day is in a settled (submitted or decided) payroll period, else moves every live own row in one statement. service_role only. 20261218100000.';
REVOKE ALL ON FUNCTION public.trash_own_sa_inspections_guarded(uuid, text, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trash_own_sa_inspections_guarded(uuid, text, uuid[]) TO service_role;
