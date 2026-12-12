-- 20261104120000_sp_inspection_visit_dates.sql
--
-- SP (McDonald's + Planet Sports store) inspections get a real, dated visit span so SA payroll can credit the typed
-- start -> end instead of the server's insert time (plan docs/superpowers/plans/2026-11-04-sp-inspection-visit-dates.md).
-- Applies to BOTH sa_inspections_sp and sa_inspections_planet_sports_sp.
--
--   1. visit_date date, end_date date. Nullable, NO backfill: every existing row stays "legacy" (both NULL) and keeps today's
--      payroll rule, so pending DMC ledger fingerprints do not move.
--   2. CHECK sp_visit_span_valid (per table): legacy (both dates NULL) OR dated: visit_date, end_date, start_time, end_time all set,
--      end_date within [visit_date, visit_date + 1], and the span (end_date - visit_date) * 1440 + (end_time - start_time) in
--      minutes is > 0 and <= 720. No write path (action, direct PostgREST, service role) can store a dated row with a missing,
--      negative or > 12 h span.
--   3. Index (sa_id, visit_date): payroll reads dated rows by SA and visit date.
--   4. Guard trigger sp_inspection_visit_dates_guard (BEFORE INSERT OR UPDATE, both tables). For a user session that is NOT in the
--      admin tier (JWT role 'authenticated' and NOT (SELECT public.is_admin_tier())):
--        UPDATE  a) a row may not switch between legacy and dated (visit_date NULL-ness changes) in either direction;
--        UPDATE  b) on an already-dated row, visit_date, end_date, start_time and end_time may not change (owner decision D1:
--                   admins only; ratings, notes etc. stay editable). Compared by IS DISTINCT FROM, so a full-row PATCH that
--                   re-sends unchanged values passes.
--        INSERT  c) a dated row needs visit_date in [today PHT - 7, today PHT], and the SA's DMC for the payroll period holding
--                   visit_date must not be locked. Locked = approved, or pending AND submitted (lib/sa-payroll/dmc-lock.ts
--                   isDmcLocked; deliberately NOT sa_manila_period_settled, whose "settled" also counts a denied DMC).
--                   The lookup runs under the per-SA advisory lock submit_sa_payroll_dmc takes (hashtext('sa_payroll_sa:' || sa_id)), so a
--                   Submit racing a dated insert is serialized with it.
--      service_role and no-JWT callers (migrations, postgres) and the admin tier pass untouched; a legacy insert passes.
--
-- SECURITY DEFINER (invariant 17: DEFINER guards read the JWT role claim, never current_user): the lock lookup reads
-- sa_payroll_dmcs / payroll_periods, which must not depend on the caller's RLS visibility (a hidden DMC would read as "unlocked").
-- Pinned search_path = '', everything schema-qualified, EXECUTE revoked from PUBLIC, anon, authenticated (a trigger function is
-- never called through the API). Same JWT-claim shape as enforce_inspection_owner_columns (20261006100200) and
-- 20260530010200 (NOT the broken current_user variant of 20260530010100).
--
-- Trigger order: BEFORE triggers fire by name. trg_sa_inspections_*_owner_column_guard (owner columns: review, owner, submitted_at)
-- and this one (trg_sa_inspections_*_visit_dates_guard) check disjoint columns and each either passes or raises, so their order
-- does not matter. RLS (20261019120000) is unchanged: it ties sa_id / submitted_by, this adds only the dated-span rules.
--
-- RESIDUALS the DB cannot enforce: (i) visit_date is trusted from the caller (an SA can type any date inside the 7-day window and
-- an unlocked period; the approval fingerprint / approved-drift check catch it at review); (ii) a payroll period that does not
-- exist yet has no DMC, so it cannot read as locked.
--
-- LOCKS: ADD COLUMN (nullable, no default) is instant but takes ACCESS EXCLUSIVE; ADD CONSTRAINT scans the table once (about 3,000
-- and 1,000 rows, all legacy NULLs pass); CREATE INDEX blocks writes while it builds (milliseconds at this size). Everything runs
-- in one DO block that sets lock_timeout (3 s) and transaction_timeout (20 s) INSIDE it (a top-level SET LOCAL is a no-op when the
-- file is applied statement by statement); if a wait times out nothing applied, re-apply in a quiet minute; every statement is
-- idempotent. Additive: safe before the code deploys, and the code needs it first.
-- Rollback: DROP TRIGGER trg_sa_inspections_sp_visit_dates_guard / trg_sa_inspections_planet_sports_sp_visit_dates_guard;
--   DROP FUNCTION public.sp_inspection_visit_dates_guard(); drop the two indexes and the sp_visit_span_valid constraints, then the
--   four columns (dated rows lose their dates; payroll falls back to submit-time credit).

-- BEGIN SP VISIT DATES
CREATE OR REPLACE FUNCTION public.sp_inspection_visit_dates_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_role   text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_today  date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_owner  boolean;
BEGIN
  -- service_role (server code), anon (cannot reach these tables) and no-JWT callers (postgres / migrations) pass; only a signed-in
  -- user session is checked, and the admin tier is exempt.
  IF v_role <> 'authenticated' OR coalesce((SELECT public.is_admin_tier()), false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.visit_date IS NULL THEN
      RETURN NEW;                      -- legacy filing: today's submit-time rule
    END IF;
    IF NEW.visit_date > v_today THEN
      RAISE EXCEPTION 'A store visit cannot be dated in the future.'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.visit_date < v_today - 7 THEN
      RAISE EXCEPTION 'This visit date is more than 7 days ago. Ask an admin to record it.'
        USING ERRCODE = '23514';
    END IF;
    -- SAME per-SA key as submit_sa_payroll_dmc / apply / revert / the sound-off End guard (20261014140200): taken BEFORE the lock lookup so a
    -- concurrent Submit either commits first (the EXISTS below sees it and refuses) or waits for this insert and then snapshots it into the
    -- fingerprint. Without it the EXISTS reads the pre-Submit draft and both commit, leaving a visit in a period already submitted.
    -- Only for a record the caller IS. An insert naming another SA is refused by the INSERT policy's WITH CHECK, but a BEFORE ROW trigger
    -- fires first: running the lock or the DMC lookup here would queue on another SA's lock and answer "already submitted" for a
    -- submitted DMC vs the plain RLS refusal for a draft one - an oracle on that SA's payroll state. So a non-owner (and a NULL sa_id) gets
    -- RETURN NEW and RLS is the single refusal path. The window checks above stay for everyone: they say nothing about another SA.
    v_owner := EXISTS (SELECT 1 FROM public.employees e
                        WHERE e.id = NEW.sa_id
                          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)));
    IF NOT v_owner THEN
      RETURN NEW;
    END IF;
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

  -- UPDATE
  IF (OLD.visit_date IS NULL) IS DISTINCT FROM (NEW.visit_date IS NULL) THEN
    RAISE EXCEPTION 'Only an admin can add or remove the visit dates of an inspection.'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.visit_date IS NOT NULL
     AND (NEW.visit_date IS DISTINCT FROM OLD.visit_date
          OR NEW.end_date   IS DISTINCT FROM OLD.end_date
          OR NEW.start_time IS DISTINCT FROM OLD.start_time
          OR NEW.end_time   IS DISTINCT FROM OLD.end_time) THEN
    RAISE EXCEPTION 'Only an admin can change the dates or times of a recorded store visit.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$fn$;
COMMENT ON FUNCTION public.sp_inspection_visit_dates_guard() IS
  'BEFORE INSERT OR UPDATE on sa_inspections_sp / sa_inspections_planet_sports_sp: for a non-admin user session, dated visits are insert-only (window today-7..today PHT, DMC period not locked), never edited, never converted to or from legacy. 20261104120000.';
REVOKE ALL ON FUNCTION public.sp_inspection_visit_dates_guard() FROM PUBLIC, anon, authenticated;

DO $sp$
DECLARE
  v_t text;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  FOREACH v_t IN ARRAY ARRAY['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS visit_date date, ADD COLUMN IF NOT EXISTS end_date date', v_t);
    EXECUTE format('COMMENT ON COLUMN public.%I.visit_date IS %L', v_t,
      'PHT calendar date the store visit started. NULL = legacy row (payroll credits the submit time). Set with end_date, start_time, end_time or not at all.');
    EXECUTE format('COMMENT ON COLUMN public.%I.end_date IS %L', v_t,
      'PHT calendar date the store visit ended: visit_date, or visit_date + 1 for an overnight visit. NULL = legacy row.');

    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS sp_visit_span_valid', v_t);
    EXECUTE format($c$ALTER TABLE public.%I ADD CONSTRAINT sp_visit_span_valid CHECK (
      (visit_date IS NULL AND end_date IS NULL)
      OR (visit_date IS NOT NULL AND end_date IS NOT NULL AND start_time IS NOT NULL AND end_time IS NOT NULL
          AND end_date BETWEEN visit_date AND visit_date + 1
          AND ((end_date - visit_date) * 1440 + extract(epoch FROM (end_time - start_time)) / 60) > 0
          AND ((end_date - visit_date) * 1440 + extract(epoch FROM (end_time - start_time)) / 60) <= 720)
    )$c$, v_t);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (sa_id, visit_date)', 'idx_' || v_t || '_sa_visit_date', v_t);

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'trg_' || v_t || '_visit_dates_guard', v_t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sp_inspection_visit_dates_guard()',
      'trg_' || v_t || '_visit_dates_guard', v_t);
  END LOOP;
END $sp$;
