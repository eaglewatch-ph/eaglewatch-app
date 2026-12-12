-- 20270101100000_inspection_followups.sql
--
-- Three database follow-ups to the inspection entry guards (20261225100100):
--
--   1. SP store-visit index (#2429, #2458): a partial UNIQUE index uq_<table>_sa_visit_once on sa_inspections_sp +
--      sa_inspections_planet_sports_sp,
--        (sa_id, store_id, visit_date, start_time, end_time) WHERE deleted_at IS NULL AND visit_date IS NOT NULL
--      refuses a second LIVE copy of one SA's visit to one store at the same date and times (owner key, 2026-11-23). The guard
--      (guard_id) is NOT in the key: the same visit filed against a different guard is still the same visit. end_date is not in the
--      key (the dated CHECK allows one <= 12 h reading per start/end). sa_id leads: never across SAs, so joint visits by two SAs are
--      untouched. NULL sa_id / store_id rows are never collapsed (NULLs are distinct in a unique index); undated and trashed rows are
--      outside it. A collision answers 23505 on the index name; the app maps it to "you already filed this" (never to success by
--      itself) and the admin Trash restore already maps `_sa_visit_once` for every inspection kind.
--   2. Drop inspection_time (#2422) from sa_inspections_det + sa_inspections_planet_sports_det: no writer ever set it, and since
--      20261218100000 payroll keys on visit_date/time_in/time_out. Under an ACCESS EXCLUSIVE lock the block refuses (RAISE, whole
--      transaction rolls back) if any row still holds a value, or if ANY catalog dependency points at the column (an index or
--      constraint on the same table would otherwise be dropped silently without CASCADE). Skipped when the column is already gone.
--
--   3. Dated-needs-store trigger (R3-B1/B3): a dated SP row with no store would slip past the index (NULL stores never collide), so
--      the actions refuse it and a BEFORE INSERT OR UPDATE OF store_id, visit_date trigger on each table (trg_<table>_dated_store ->
--      public.enforce_sp_inspection_dated_store()), for an authenticated session (JWT role claim; service_role and the privileged
--      connection are trusted, as the owner-column guards), refuses with 23514 a dated row with no store: an INSERT with visit_date set
--      and store_id NULL, or an UPDATE that CLEARS a stored store or gives a store-less row a date (an unchanged edit of an already
--      store-less dated row is fine). Exempt: the FK's ON DELETE SET NULL, recognised by the old store's detachment row no longer
--      existing (by existence, not role). Any non-NULL store passes.
--      SECURITY DEFINER (the exemption reads detachments, which an SA's RLS may hide), search_path = '', EXECUTE revoked from
--      PUBLIC, anon and authenticated (a trigger needs no EXECUTE grant). It only reads. The two triggers are (re)installed INSIDE the
--      DO block below (CREATE OR REPLACE TRIGGER), so a failed re-apply never leaves a table without its trigger.
--
-- merge_detachment (20260717160000, no app caller) reassigns only the McDonald's det FK; the SP store FKs are ON DELETE SET NULL
-- and NULL never collides, so it is unaffected.
--
-- ORDER: a live same-key pair on either SP table fails the index build, so the data fix (trash the earlier copy of each pair)
-- runs BEFORE this file, after a fresh read-only duplicate check. A same-key pair whose guard_id differs is NOT trashed: it is
-- flagged for the owner to decide, because each row rates a different guard. A flagged pair left live STILL fails the index build (the
-- guard is not in the key): the owner's decision on every flagged pair (trash one, or change a time) must be carried out before this
-- file is applied. Also pre-check: inspection_time all NULL on both det tables.
-- SAFE BEFORE the code deploys: old SP code shows the loser of a collision the raw 23505 text instead of filing a copy, and no
-- deployed code reads or writes the dropped column.
--
-- LOCKS: the whole block is one transaction, so the first SP index build's write lock (CREATE UNIQUE INDEX blocks writes while it
-- builds) is held until the end, through the two det ACCESS EXCLUSIVE locks. DROP COLUMN does not rewrite the table. The duration is
-- the dry-run timing recorded in the PR, not a promise. One DO block sets lock_timeout (3 s) and transaction_timeout (20 s) INSIDE
-- it (a top-level SET LOCAL is a no-op when the file is applied statement by statement); if a wait times out nothing applied,
-- re-apply in a quiet minute. Every statement is idempotent.
--
-- One new trigger function (item 3, read-only DEFINER with the revoke above); no other grant or RLS change.
-- Rollback: DROP TRIGGER trg_sa_inspections_sp_dated_store ON public.sa_inspections_sp; DROP TRIGGER trg_sa_inspections_planet_sports_sp_dated_store
--   ON public.sa_inspections_planet_sports_sp; DROP FUNCTION public.enforce_sp_inspection_dated_store(); DROP INDEX public.uq_sa_inspections_sp_sa_visit_once, public.uq_sa_inspections_planet_sports_sp_sa_visit_once;
--   ALTER TABLE public.sa_inspections_det ADD COLUMN inspection_time timestamptz;
--   ALTER TABLE public.sa_inspections_planet_sports_det ADD COLUMN inspection_time timestamptz;
--   (no data loss: the pre-apply check proves the column is all NULL).

-- 3. Dated-needs-store trigger function (see header). CREATE OR REPLACE is atomic; the triggers that use it are installed in the DO block below.
CREATE OR REPLACE FUNCTION public.enforce_sp_inspection_dated_store()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  IF NEW.store_id IS NULL THEN
    IF NEW.visit_date IS NOT NULL THEN
      IF TG_OP = 'INSERT' THEN
        RAISE EXCEPTION 'A dated inspection needs a store.' USING ERRCODE = '23514';
      END IF;
      -- UPDATE: refused when it CLEARS a stored store or DATES a store-less row; a dated store-less row (its store was deleted earlier)
      -- may still be edited unchanged. Exempt: the FK's ON DELETE SET NULL, recognised by the old store's detachment row being gone
      -- (by existence, not role: an admin's delete can carry an authenticated JWT).
      IF (OLD.store_id IS NOT NULL OR OLD.visit_date IS NULL)
         AND NOT (OLD.store_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = OLD.store_id)) THEN
        RAISE EXCEPTION 'A dated inspection needs a store.' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NEW;
END;
$fn$;

REVOKE ALL ON FUNCTION public.enforce_sp_inspection_dated_store() FROM PUBLIC, anon, authenticated;

DO $followups$
DECLARE
  v_t text;
  v_attnum smallint;
  v_deps int;
  v_nonnull bigint;
BEGIN
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_sp', 'sa_inspections_planet_sports_sp'] LOOP
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (sa_id, store_id, visit_date, start_time, end_time) WHERE deleted_at IS NULL AND visit_date IS NOT NULL',
      'uq_' || v_t || '_sa_visit_once', v_t);
    EXECUTE format('COMMENT ON INDEX public.%I IS %L', 'uq_' || v_t || '_sa_visit_once',
      'One live dated visit per SA, store, date and exact start/end times (#2429). Trashed and undated rows and NULL sa_id / store_id are outside it; joint visits by different SAs are allowed; the guard is not in the key. 20270101100000.');
    -- atomic with the rest of the block: a failed re-apply rolls back to the previous trigger, never a table with none
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE INSERT OR UPDATE OF store_id, visit_date ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_sp_inspection_dated_store()',
      'trg_' || v_t || '_dated_store', v_t);
  END LOOP;

  FOREACH v_t IN ARRAY ARRAY['sa_inspections_det', 'sa_inspections_planet_sports_det'] LOOP
    SELECT a.attnum INTO v_attnum
      FROM pg_attribute a
     WHERE a.attrelid = ('public.' || v_t)::regclass AND a.attname = 'inspection_time' AND NOT a.attisdropped;
    CONTINUE WHEN v_attnum IS NULL;

    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_t);

    -- under the lock no value can appear between this check and the drop
    EXECUTE format('SELECT count(*) FROM public.%I WHERE inspection_time IS NOT NULL', v_t) INTO v_nonnull;
    IF v_nonnull > 0 THEN
      RAISE EXCEPTION '% still has % row(s) with inspection_time set; not dropping the column', v_t, v_nonnull;
    END IF;

    -- any dependency on the column (same-table index / constraint / default, a view, a policy ...) must be dealt with explicitly
    SELECT count(*) INTO v_deps
      FROM pg_depend d
     WHERE d.refclassid = 'pg_class'::regclass
       AND d.refobjid = ('public.' || v_t)::regclass
       AND d.refobjsubid = v_attnum;
    IF v_deps > 0 THEN
      RAISE EXCEPTION '% has % catalog dependency row(s) on inspection_time; not dropping the column', v_t, v_deps;
    END IF;

    EXECUTE format('ALTER TABLE public.%I DROP COLUMN inspection_time', v_t);
  END LOOP;
END $followups$;
