-- SA payroll: remove stacked cell overrides, then make stacking impossible.
--
-- WHY. sa_payroll_cell_overrides had no DELETE policy until 20261002090000, so
-- saveCellOverride's replace step (delete the hour range, then insert) deleted
-- nothing and every re-save stacked another row on the same hour. Prod
-- 2026-10-02: 3,003 rows, 129 stacked cells, 155 extra rows, across 37 DMCs /
-- 6 SAs (one submitted). The grid read them unordered, so whichever row
-- PostgREST returned first became the label — an SA's re-edit could lose to
-- the value it replaced.
--
-- HOW.
--   1. Per (payroll_dmc_id, cell_date, cell_hour_start) keep the newest edit —
--      row_number() over (ORDER BY edited_at DESC, id DESC) = 1 — the value the
--      SA last typed. Every other row is copied to a backup table, then deleted.
--      The block asserts deleted = backed up = the pre-counted extras and that
--      no stacked cell survives, before the migration's transaction commits.
--   2. A UNIQUE index on (payroll_dmc_id, cell_date, cell_hour_start) replaces
--      the plain idx_sa_payroll_override_dmc on the same columns. From here a
--      re-save whose replace-DELETE did not remove the old row fails loudly
--      (23505 → "Could not save the change") instead of stacking silently.
--
-- The backup table is RLS-enabled with no policies and no session-role grants:
-- restore is a by-hand, service-role job. Drop it once the owner signs off.
-- Off prod (CI replay from zero) there are no stacked cells: the block no-ops
-- and the index is created on an empty table.

CREATE TABLE IF NOT EXISTS public.sa_payroll_cell_overrides_dedupe_backup_20261002 (
  LIKE public.sa_payroll_cell_overrides,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.sa_payroll_cell_overrides_dedupe_backup_20261002 ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: sa_payroll_cell_overrides_dedupe_backup_20261002 — one-off backup of deleted duplicate overrides; unreachable by sessions on purpose, restored by hand with the service role.
REVOKE ALL ON public.sa_payroll_cell_overrides_dedupe_backup_20261002 FROM anon, authenticated;
GRANT ALL ON public.sa_payroll_cell_overrides_dedupe_backup_20261002 TO service_role;

DO $$
DECLARE
  v_extra    int;
  v_backed   int;
  v_deleted  int;
  v_stacked  int;
BEGIN
  SELECT count(*) INTO v_extra
  FROM (
    SELECT row_number() OVER (
             PARTITION BY payroll_dmc_id, cell_date, cell_hour_start
             ORDER BY edited_at DESC, id DESC) AS rn
    FROM public.sa_payroll_cell_overrides
  ) r
  WHERE r.rn > 1;

  IF v_extra = 0 THEN
    RAISE NOTICE '20261002090100: no stacked overrides — nothing to clean up';
    RETURN;
  END IF;
  -- Authored against 155 extras. Re-saves keep stacking until this ships, so a
  -- somewhat higher count is expected; an order of magnitude more is not.
  IF v_extra > 1000 THEN
    RAISE EXCEPTION '20261002090100: % stacked override rows — far above the 155 measured on 2026-10-02; refusing', v_extra;
  END IF;

  WITH ranked AS (
    SELECT id, row_number() OVER (
             PARTITION BY payroll_dmc_id, cell_date, cell_hour_start
             ORDER BY edited_at DESC, id DESC) AS rn
    FROM public.sa_payroll_cell_overrides
  )
  INSERT INTO public.sa_payroll_cell_overrides_dedupe_backup_20261002
    (id, payroll_dmc_id, cell_date, cell_hour_start, cell_hour_end,
     original_value, override_value, reason, edited_by, edited_at)
  SELECT o.id, o.payroll_dmc_id, o.cell_date, o.cell_hour_start, o.cell_hour_end,
         o.original_value, o.override_value, o.reason, o.edited_by, o.edited_at
  FROM public.sa_payroll_cell_overrides o
  JOIN ranked r ON r.id = o.id
  WHERE r.rn > 1;
  GET DIAGNOSTICS v_backed = ROW_COUNT;

  DELETE FROM public.sa_payroll_cell_overrides o
  USING public.sa_payroll_cell_overrides_dedupe_backup_20261002 b
  WHERE b.id = o.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  SELECT count(*) INTO v_stacked
  FROM (
    SELECT 1 FROM public.sa_payroll_cell_overrides
    GROUP BY payroll_dmc_id, cell_date, cell_hour_start
    HAVING count(*) > 1
  ) s;

  IF v_backed <> v_extra OR v_deleted <> v_extra OR v_stacked <> 0 THEN
    RAISE EXCEPTION '20261002090100: expected % extra row(s) backed up and deleted, got backed=% deleted=% still-stacked cells=%',
      v_extra, v_backed, v_deleted, v_stacked;
  END IF;
  RAISE NOTICE '20261002090100: removed % stacked override row(s) (backed up)', v_deleted;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS sa_payroll_cell_overrides_cell_key
  ON public.sa_payroll_cell_overrides (payroll_dmc_id, cell_date, cell_hour_start);
-- Same columns, now covered by the unique index above.
DROP INDEX IF EXISTS public.idx_sa_payroll_override_dmc;
