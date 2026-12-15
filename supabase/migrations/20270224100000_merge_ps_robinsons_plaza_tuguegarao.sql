-- One-off data repair (owner-approved 2026-12-15): "Planet Sports Robinsons Plaza Tuguegarao" and
-- "Planet Sports Tuguegarao" are the same store, entered twice. Keep "Planet Sports Tuguegarao" (the
-- guard is assigned there) and move everything recorded under the other one into it (sound-offs, DTR,
-- the IDOF line, movements, supervisor link, ...), then remove the duplicate.
--
-- The move is the existing public.merge_detachment(src, dst): it re-points every table that references
-- detachments, refuses (and changes nothing) on any conflict it knows, records the merge in
-- detachment_merges / detachment_merge_rows, and deletes src last. This file adds:
--   * a prod-key guard: off production the source store does not exist and the block is a no-op (CI replay);
--     after a successful run src is gone and a re-run is a no-op;
--   * a name + same-client check, so a wrong id can never merge two unrelated stores; the names are checked
--     again after the merge on the merge record, which the routine writes from the rows it read under lock;
--   * the routine's own first locks (same keys, same order: demand-snapshot key, store-group key, then every
--     guard with a sound-off or DTR row at src, ascending) taken BEFORE the backup, so no known guard can file
--     at src between the backup and the move; the routine re-takes them (advisory locks are re-entrant) and its
--     own arrival re-check refuses a guard that was not locked;
--   * a full backup of every row that points at src (every single-column foreign key to detachments, plus the
--     site columns the routine rewrites that have no foreign key), taken before the merge (undo aid);
--   * after-checks: src is gone, the merge record names the expected stores, the kept store holds at least the
--     before-merge sound-off, DTR, IDOF and movement counts, and no sound-off reached the kept store beyond those
--     backed up (drift between backup and move aborts the whole merge; a re-run is safe).
--
-- table-grant-ok: detachment_merge_backup_20270216 — owner-only undo record; no client role and no app path reads it.
CREATE TABLE IF NOT EXISTS public.detachment_merge_backup_20270216 (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name  text  NOT NULL,
  column_name text  NOT NULL,
  row_data    jsonb NOT NULL,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.detachment_merge_backup_20270216 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.detachment_merge_backup_20270216 FROM PUBLIC, anon, authenticated, service_role;

DO $merge_ps_tuguegarao$
DECLARE
  c_src constant uuid := 'afa6680c-847b-4506-8d1a-bf7bafbd3bdd';  -- Planet Sports Robinsons Plaza Tuguegarao (removed)
  c_dst constant uuid := 'fcaf3714-a0a2-4b1a-99c1-26ce8722c98d';  -- Planet Sports Tuguegarao (kept)
  c_src_name constant text := 'Planet Sports Robinsons Plaza Tuguegarao';
  c_dst_name constant text := 'Planet Sports Tuguegarao';
  v_src  public.detachments%rowtype;
  v_dst  public.detachments%rowtype;
  v_fk   record;
  v_g    uuid;
  v_so_before      bigint;
  v_so_dst_before  bigint;
  v_so_backed_up   bigint;
  v_dtr_before  bigint;
  v_idof_before bigint;
  v_mov_before  bigint;
  v_problems text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO v_src FROM public.detachments WHERE id = c_src;

  -- Not production (CI replay, local stacks), or already merged: nothing to do.
  IF v_src.id IS NULL THEN
    RAISE NOTICE 'merge_ps_robinsons_plaza_tuguegarao: source store not present (not prod, or already merged) - skipping';
    RETURN;
  END IF;

  SELECT * INTO v_dst FROM public.detachments WHERE id = c_dst;
  IF v_dst.id IS NULL THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: the kept store % is missing - nothing changed', c_dst;
  END IF;
  IF v_src.name IS DISTINCT FROM c_src_name OR v_dst.name IS DISTINCT FROM c_dst_name THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: store names changed since this repair was written (% / %) - nothing changed', v_src.name, v_dst.name;
  END IF;
  IF v_src.client_id IS DISTINCT FROM v_dst.client_id THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: the two stores belong to different clients - nothing changed';
  END IF;

  -- The routine's first locks, same keys and order (20270130100100 steps 0, 2, 3), before the backup.
  PERFORM set_config('lock_timeout', '15s', true);
  PERFORM pg_advisory_xact_lock(hashtextextended('demand_snapshot_vs_merge_detachment', 0));
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  FOR v_g IN
    SELECT x.g FROM (SELECT guard_id AS g FROM public.guard_soundoffs WHERE detachment_id = c_src
                     UNION SELECT guard_id FROM public.dtr_entries WHERE detachment_id = c_src) x
     WHERE x.g IS NOT NULL ORDER BY x.g
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
  END LOOP;

  -- Backup: every row in every table that references src through a single-column foreign key ...
  FOR v_fk IN
    SELECT c.conrelid::regclass AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'public.detachments'::regclass AND cardinality(c.conkey) = 1
     ORDER BY 1, 2
  LOOP
    EXECUTE format(
      'INSERT INTO public.detachment_merge_backup_20270216 (table_name, column_name, row_data)
         SELECT %L, %L, to_jsonb(t) FROM %s t WHERE t.%I = $1',
      v_fk.tbl::text, v_fk.col, v_fk.tbl, v_fk.col)
    USING c_src;
  END LOOP;
  -- ... plus the site columns the routine rewrites that have no foreign key (skipped where absent).
  FOR v_fk IN
    SELECT p.tbl, p.col
      FROM (VALUES ('public.licence_applied_ops', 'prior_detachment_id'),
                   ('public.licence_applied_ops', 'applied_detachment_id'),
                   ('public.licence_status_changes', 'prior_detachment_id'),
                   ('public.licence_status_changes', 'new_detachment_id'),
                   ('public.employee_document_records', 'filing_site_id'),
                   ('public.doc201_licence_notice_outbox', 'detachment_id')) AS p(tbl, col)
     WHERE to_regclass(p.tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM pg_attribute a
                    WHERE a.attrelid = to_regclass(p.tbl) AND a.attname = p.col AND NOT a.attisdropped)
  LOOP
    EXECUTE format(
      'INSERT INTO public.detachment_merge_backup_20270216 (table_name, column_name, row_data)
         SELECT %L, %L, to_jsonb(t) FROM %s t WHERE t.%I = $1',
      v_fk.tbl, v_fk.col, v_fk.tbl, v_fk.col)
    USING c_src;
  END LOOP;
  INSERT INTO public.detachment_merge_backup_20270216 (table_name, column_name, row_data)
    VALUES ('detachments', 'id', to_jsonb(v_src));

  SELECT count(*) INTO v_so_backed_up FROM public.detachment_merge_backup_20270216
   WHERE table_name = 'guard_soundoffs' AND column_name = 'detachment_id';
  SELECT count(*) INTO v_so_dst_before FROM public.guard_soundoffs WHERE detachment_id = c_dst;
  SELECT count(*) INTO v_so_before   FROM public.guard_soundoffs WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_dtr_before  FROM public.dtr_entries     WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_idof_before FROM public.idof_entries    WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_mov_before  FROM public.guard_movement_reports
   WHERE detachment_id IN (c_src, c_dst) OR prior_detachment_id IN (c_src, c_dst)
      OR borrowed_to_detachment_id IN (c_src, c_dst);

  PERFORM public.merge_detachment(c_src, c_dst);

  -- After-checks: collect every failure, raise once (rolls the whole merge back).
  IF EXISTS (SELECT 1 FROM public.detachments WHERE id = c_src) THEN
    v_problems := v_problems || format('the duplicate store %s still exists', c_src);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = c_dst) THEN
    v_problems := v_problems || format('the kept store %s is gone', c_dst);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachment_merges m
                  WHERE m.merge_txid = txid_current() AND m.src_id = c_src AND m.dst_id = c_dst
                    AND m.src_name = c_src_name AND m.dst_name = c_dst_name) THEN
    v_problems := v_problems || format('no merge record of this run names %s -> %s', c_src_name, c_dst_name);
  END IF;
  IF (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = c_dst) < v_so_before THEN
    v_problems := v_problems || format('sound-offs at the kept store fewer than the %s before the merge', v_so_before);
  END IF;
  IF (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = c_dst) > v_so_dst_before + v_so_backed_up THEN
    v_problems := v_problems || format('sound-offs reached the kept store that the backup does not hold (backed up %s)', v_so_backed_up);
  END IF;
  IF (SELECT count(*) FROM public.dtr_entries WHERE detachment_id = c_dst) < v_dtr_before THEN
    v_problems := v_problems || format('DTR entries at the kept store fewer than the %s before the merge', v_dtr_before);
  END IF;
  IF (SELECT count(*) FROM public.idof_entries WHERE detachment_id = c_dst) < v_idof_before THEN
    v_problems := v_problems || format('IDOF lines at the kept store fewer than the %s before the merge', v_idof_before);
  END IF;
  IF (SELECT count(*) FROM public.guard_movement_reports
       WHERE detachment_id = c_dst OR prior_detachment_id = c_dst OR borrowed_to_detachment_id = c_dst) < v_mov_before THEN
    v_problems := v_problems || format('movements at the kept store fewer than the %s before the merge', v_mov_before);
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: % after-check(s) did not hold, nothing changed: %', cardinality(v_problems), array_to_string(v_problems, '; ');
  END IF;

  RAISE NOTICE 'merge_ps_robinsons_plaza_tuguegarao: merged % into % (sound-offs %, DTR %, IDOF %, movements %)',
    c_src, c_dst, v_so_before, v_dtr_before, v_idof_before, v_mov_before;
END
$merge_ps_tuguegarao$;
