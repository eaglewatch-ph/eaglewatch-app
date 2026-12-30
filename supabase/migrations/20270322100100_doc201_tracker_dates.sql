-- 201 import: a file from HR's OLD system can no longer quietly undo expiry dates corrected from HR's tracker sheet (#593).
--
-- WHAT. (1) doc201_import_batches.source: where the uploaded file came from. (2) doc201_tracker_dates: per guard and record
-- type, the date a tracker-sheet import wrote and the date it replaced. An old-system import keeps a record that still
-- holds that date (lib/doc201/diff.ts) unless the person ticks "use the file's date". The security licence is not covered:
-- the tracker load does not write it. (3) doc201_mark_tracker_dates: called by the commit, under the same batch fence as
-- doc201_apply_import_writes, before the batch flips to committed. That function is not changed. (4) Backfill of the one
-- tracker load made before the app recorded a source (2026-12-29).
--
-- ROLLOUT. Additive, applied BEFORE the code merges: the deployed app never reads the table, never calls the function, and
-- its batch inserts take the column default ('old_system'). The new code cannot upload or save an import without this file.
--
-- PRE-CHECK (read-only). Table and function absent; column absent; the backfill's batch is committed:
--   select to_regclass('public.doc201_tracker_dates'), to_regprocedure('public.doc201_mark_tracker_dates(uuid, timestamptz)');
--   select status, commit_started_at, imported_at from public.doc201_import_batches where id = '74ffbc04-64a8-4d61-be38-e46f0f9e210f';
--   select count(*) from public.doc201_import_batches where status = 'preview' and commit_plan is not null;  -- expect 0: no save stopped halfway
-- EFFECT (read-only). That batch's source = 'tracker_sheet'; count(*) of doc201_tracker_dates for it = 497; RLS on, no
--   policy, no anon / authenticated privilege on the table; the function is SECURITY DEFINER, search_path=public, EXECUTE
--   for service_role only.
-- BACKOUT (roll the code back first). DROP FUNCTION public.doc201_mark_tracker_dates(uuid, timestamptz);
--   DROP TABLE public.doc201_tracker_dates; ALTER TABLE public.doc201_import_batches DROP COLUMN source;

ALTER TABLE public.doc201_import_batches
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'old_system'
    CONSTRAINT doc201_import_batches_source_check CHECK (source IN ('old_system', 'tracker_sheet'));

COMMENT ON COLUMN public.doc201_import_batches.source IS
  'Where the uploaded file came from. old_system (HR''s 201 expiration list) is held back by doc201_tracker_dates; tracker_sheet is never held and marks the dates it writes.';

-- table-grant-ok: doc201_tracker_dates — read by the import server actions and written by doc201_mark_tracker_dates, both as service_role; no signed-in session reads it.
CREATE TABLE IF NOT EXISTS public.doc201_tracker_dates (
  employee_id      uuid        NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  document_type_id uuid        NOT NULL REFERENCES public.document_types(id),
  expiry           date        NOT NULL,   -- the corrected date; protection holds only while the record still has it
  replaced_expiry  date,                   -- what it replaced (null = the record had none)
  batch_id         uuid        REFERENCES public.doc201_import_batches(id) ON DELETE SET NULL,
  marked_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, document_type_id)
);

COMMENT ON TABLE public.doc201_tracker_dates IS
  'Expiry dates corrected from HR''s tracker sheet (#593). An old-system 201 import keeps a record still holding the date here unless a person accepts the file''s date.';

ALTER TABLE public.doc201_tracker_dates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.doc201_tracker_dates FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_tracker_dates TO service_role;

CREATE OR REPLACE FUNCTION public.doc201_mark_tracker_dates(p_batch uuid, p_claimed_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status  text;
  v_plan    jsonb;
  v_started timestamptz;
  v_source  text;
  v_marked  integer;
BEGIN
  -- The fence of doc201_apply_import_writes: lock the batch row, then only our own claim on a staged, uncommitted plan.
  SELECT b.status, b.commit_plan, b.commit_started_at, b.source
    INTO v_status, v_plan, v_started, v_source
    FROM public.doc201_import_batches b
   WHERE b.id = p_batch
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;
  IF v_status <> 'preview' THEN
    RAISE EXCEPTION 'doc201_batch_committed' USING ERRCODE = 'P0001';
  END IF;
  IF v_plan IS NULL OR v_started IS DISTINCT FROM p_claimed_at THEN
    RAISE EXCEPTION 'doc201_claim_lost' USING ERRCODE = 'P0001';
  END IF;
  IF v_source <> 'tracker_sheet' THEN
    RETURN 0;
  END IF;

  -- Only the planned writes whose record NOW holds the planned date: a write skipped because the record changed after
  -- staging is not the sheet's date. An upsert of the same values, so a Finish replay changes nothing.
  INSERT INTO public.doc201_tracker_dates (employee_id, document_type_id, expiry, replaced_expiry, batch_id)
  SELECT DISTINCT ON (r.employee_id, r.document_type_id)
         r.employee_id, r.document_type_id, r.expiry_date, (w->>'prevExpiry')::date, p_batch
    FROM jsonb_array_elements(COALESCE(v_plan->'recordWrites', '[]'::jsonb)) w
    JOIN public.employee_document_records r
      ON r.employee_id = (w->>'employeeId')::uuid
     AND r.document_type_id = (w->>'documentTypeId')::uuid
     AND r.expiry_date = (w->>'expiry')::date
  ON CONFLICT (employee_id, document_type_id) DO UPDATE
     SET expiry = excluded.expiry, replaced_expiry = excluded.replaced_expiry, batch_id = excluded.batch_id, marked_at = now();
  GET DIAGNOSTICS v_marked = ROW_COUNT;
  RETURN v_marked;
END;
$$;

COMMENT ON FUNCTION public.doc201_mark_tracker_dates(uuid, timestamptz) IS
  'Records the dates a tracker-sheet 201 import wrote (see 20270322100100). Same fence as doc201_apply_import_writes: raises doc201_claim_lost or doc201_batch_committed. Returns 0 for any other source. Service role only.';

REVOKE ALL ON FUNCTION public.doc201_mark_tracker_dates(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_mark_tracker_dates(uuid, timestamptz) TO service_role;

-- BEGIN doc201-tracker-backfill
-- The tracker load of 2026-12-29, from the record audit trail between its commit claim and its finish: what each record
-- held before and after. A no-op wherever that batch does not exist. Re-running it inserts nothing new.
DO $$
DECLARE
  v_batch constant uuid := '74ffbc04-64a8-4d61-be38-e46f0f9e210f';
  v_from  timestamptz;
  v_to    timestamptz;
  v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.doc201_import_batches WHERE id = v_batch) THEN
    RAISE NOTICE 'doc201 tracker backfill: batch not present, not the production database, skipping';
    RETURN;
  END IF;
  SELECT b.commit_started_at, b.imported_at INTO v_from, v_to FROM public.doc201_import_batches b WHERE b.id = v_batch;

  SELECT count(*) INTO v_count
    FROM public.employee_document_records_audit a
   WHERE a.changed_at BETWEEN v_from AND v_to
     AND a.new_row->>'expiry_date' IS NOT NULL
     AND (a.op = 'insert' OR (a.op = 'update' AND a.old_row->>'expiry_date' IS DISTINCT FROM a.new_row->>'expiry_date'));
  IF v_count <> 497 THEN
    RAISE EXCEPTION 'doc201 tracker backfill: expected 497 changed dates, found %', v_count;
  END IF;

  UPDATE public.doc201_import_batches SET source = 'tracker_sheet' WHERE id = v_batch;

  INSERT INTO public.doc201_tracker_dates (employee_id, document_type_id, expiry, replaced_expiry, batch_id)
  SELECT a.employee_id, (a.new_row->>'document_type_id')::uuid, (a.new_row->>'expiry_date')::date,
         (a.old_row->>'expiry_date')::date, v_batch
    FROM public.employee_document_records_audit a
    JOIN public.employees e ON e.id = a.employee_id
   WHERE a.changed_at BETWEEN v_from AND v_to
     AND a.new_row->>'expiry_date' IS NOT NULL
     AND (a.op = 'insert' OR (a.op = 'update' AND a.old_row->>'expiry_date' IS DISTINCT FROM a.new_row->>'expiry_date'))
  ON CONFLICT (employee_id, document_type_id) DO NOTHING;
END $$;
-- END doc201-tracker-backfill
