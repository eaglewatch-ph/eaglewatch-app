-- Stores: a row version for Edit store (#714).
--
-- WHY: two people could have Edit store open for one store, and the later save wrote every field of its form over the earlier change. updateStore now compares the row with the
-- values the form was opened with, then writes only while updated_at is still the one it compared. So every update of a stores row, from any path, has to move it.
-- Apply this before the code that needs it goes live: Edit store refuses to save while the column is missing.
-- public.touch_updated_at() is not reused: it stamps now(), the transaction's start, not the moment of the write.
-- ROLLBACK: remove the trigger trg_stores_set_updated_at and the function public.stores_touch_updated_at(); the column can stay.

-- Existing rows take the time of this migration.
ALTER TABLE public.stores ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public.stores_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.stores_touch_updated_at() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_stores_set_updated_at
  BEFORE UPDATE ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.stores_touch_updated_at();

DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                  WHERE a.attrelid = 'public.stores'::regclass AND a.attname = 'updated_at' AND NOT a.attisdropped
                    AND a.atttypid = 'timestamptz'::regtype AND a.attnotnull) THEN
    RAISE EXCEPTION 'stores_updated_at: public.stores.updated_at is missing, nullable or not timestamptz';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                  WHERE t.tgrelid = 'public.stores'::regclass AND t.tgname = 'trg_stores_set_updated_at' AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'stores_updated_at: the trigger trg_stores_set_updated_at is missing or disabled';
  END IF;
END
$post$;
