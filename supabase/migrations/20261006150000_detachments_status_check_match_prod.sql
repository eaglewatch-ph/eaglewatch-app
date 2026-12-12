-- detachments_status_check: make the replayed schema match prod.
--
-- 002_master_lists.sql:80 created the column CHECK as
--   status IN ('operational','single_post','sub_detachment')
-- but prod was changed by hand long ago to
--   status IN ('operational','single_post','terminated')
-- (measured 2026-10-06 via pg_get_constraintdef: 336 prod rows are 'terminated';
-- nothing in the app or any migration writes 'sub_detachment').
--
-- So every replayed stack (CI's Replay-from-zero, the local e2e-ci stack) rejects
-- a terminate — the Detachments page's "→ Terminated" bulk action, the row menu,
-- bulk_set_detachment_status and the store-shifts DQ "terminate" Fix all fail
-- with 23514 off-prod, and none of them can be smoke-tested locally.
--
-- Idempotent and prod-safe: the constraint is only replaced when its definition
-- differs from the target, so on prod this is a no-op (no lock, no re-validation).

DO $$
DECLARE
  v_target constant text :=
    'CHECK ((status = ANY (ARRAY[''operational''::text, ''single_post''::text, ''terminated''::text])))';
  v_current text;
  v_after   text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_current
  FROM pg_constraint
  WHERE conrelid = 'public.detachments'::regclass
    AND conname = 'detachments_status_check';

  IF v_current IS NOT DISTINCT FROM v_target THEN
    RAISE NOTICE 'detachments_status_check already matches prod — nothing to do';
    RETURN;
  END IF;

  ALTER TABLE public.detachments DROP CONSTRAINT IF EXISTS detachments_status_check;
  ALTER TABLE public.detachments ADD CONSTRAINT detachments_status_check
    CHECK (status IN ('operational', 'single_post', 'terminated'));

  SELECT pg_get_constraintdef(oid) INTO v_after
  FROM pg_constraint
  WHERE conrelid = 'public.detachments'::regclass
    AND conname = 'detachments_status_check';

  IF v_after IS DISTINCT FROM v_target THEN
    RAISE EXCEPTION 'detachments_status_check is % after the rewrite, expected %', v_after, v_target;
  END IF;
END $$;
