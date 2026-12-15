-- One-off data repair (owner-approved 2026-12-15): "Planet Sports Robinsons Plaza Tuguegarao" and
-- "Planet Sports Tuguegarao" are the same store, entered twice. Keep "Planet Sports Tuguegarao" (the
-- guard is assigned there) and move everything recorded under the other one into it (sound-offs, DTR,
-- the IDOF line, movements, supervisor link, ...), then remove the duplicate.
--
-- The move is the existing public.merge_detachment(src, dst): it re-points every table that references
-- detachments, refuses (and changes nothing) on any conflict it knows, records the merge in
-- detachment_merges / detachment_merge_rows, and deletes src last. This file adds:
--   * a prod-key guard: off production neither store exists and the block is a no-op (CI replay); after a
--     successful run src is gone and a re-run is a no-op;
--   * a name + same-client check, so a wrong id can never merge two unrelated stores;
--   * a full backup of every row that pointed at src, taken before the merge (undo aid);
--   * postconditions: src is gone and the kept store holds at least the moved sound-offs, DTR, IDOF and movements.
--
-- table-grant-ok: detachment_merge_backup_20270216 — back-office undo record; no client role reads it.
CREATE TABLE IF NOT EXISTS public.detachment_merge_backup_20270216 (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name  text  NOT NULL,
  column_name text  NOT NULL,
  row_data    jsonb NOT NULL,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.detachment_merge_backup_20270216 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.detachment_merge_backup_20270216 FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.detachment_merge_backup_20270216 TO service_role;

DO $merge_ps_tuguegarao$
DECLARE
  c_src constant uuid := 'afa6680c-847b-4506-8d1a-bf7bafbd3bdd';  -- Planet Sports Robinsons Plaza Tuguegarao (removed)
  c_dst constant uuid := 'fcaf3714-a0a2-4b1a-99c1-26ce8722c98d';  -- Planet Sports Tuguegarao (kept)
  v_src  public.detachments%rowtype;
  v_dst  public.detachments%rowtype;
  v_fk   record;
  v_so_before   bigint;
  v_dtr_before  bigint;
  v_idof_before bigint;
  v_mov_before  bigint;
  v_problems text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO v_src FROM public.detachments WHERE id = c_src;
  SELECT * INTO v_dst FROM public.detachments WHERE id = c_dst;

  -- Not production (CI replay, local stacks), or already merged: nothing to do.
  IF v_src.id IS NULL THEN
    RAISE NOTICE 'merge_ps_robinsons_plaza_tuguegarao: source store not present (not prod, or already merged) - skipping';
    RETURN;
  END IF;

  IF v_dst.id IS NULL THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: the kept store % is missing - nothing changed', c_dst;
  END IF;
  IF v_src.name IS DISTINCT FROM 'Planet Sports Robinsons Plaza Tuguegarao'
     OR v_dst.name IS DISTINCT FROM 'Planet Sports Tuguegarao' THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: store names changed since this repair was written (% / %) - nothing changed', v_src.name, v_dst.name;
  END IF;
  IF v_src.client_id IS DISTINCT FROM v_dst.client_id THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: the two stores belong to different clients - nothing changed';
  END IF;

  -- Backup: every row in every table that references src (single-column FKs to detachments), before any move.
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
  INSERT INTO public.detachment_merge_backup_20270216 (table_name, column_name, row_data)
    VALUES ('detachments', 'id', to_jsonb(v_src));

  SELECT count(*) INTO v_so_before   FROM public.guard_soundoffs WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_dtr_before  FROM public.dtr_entries     WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_idof_before FROM public.idof_entries    WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_mov_before  FROM public.guard_movement_reports
   WHERE detachment_id IN (c_src, c_dst) OR prior_detachment_id IN (c_src, c_dst);

  PERFORM public.merge_detachment(c_src, c_dst);

  -- Postconditions: collect every failure, raise once (rolls the whole merge back).
  IF EXISTS (SELECT 1 FROM public.detachments WHERE id = c_src) THEN
    v_problems := v_problems || format('the duplicate store %s still exists', c_src);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = c_dst) THEN
    v_problems := v_problems || format('the kept store %s is gone', c_dst);
  END IF;
  IF (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = c_dst) < v_so_before THEN
    v_problems := v_problems || format('sound-offs at the kept store fewer than the %s before the merge', v_so_before);
  END IF;
  IF (SELECT count(*) FROM public.dtr_entries WHERE detachment_id = c_dst) < v_dtr_before THEN
    v_problems := v_problems || format('DTR entries at the kept store fewer than the %s before the merge', v_dtr_before);
  END IF;
  IF (SELECT count(*) FROM public.idof_entries WHERE detachment_id = c_dst) < v_idof_before THEN
    v_problems := v_problems || format('IDOF lines at the kept store fewer than the %s before the merge', v_idof_before);
  END IF;
  IF (SELECT count(*) FROM public.guard_movement_reports
       WHERE detachment_id = c_dst OR prior_detachment_id = c_dst) < v_mov_before THEN
    v_problems := v_problems || format('movements at the kept store fewer than the %s before the merge', v_mov_before);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachment_merges WHERE src_id = c_src AND dst_id = c_dst) THEN
    v_problems := v_problems || format('no detachment_merges record for %s -> %s', c_src, c_dst);
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'merge_ps_robinsons_plaza_tuguegarao: % after-check(s) did not hold, nothing changed: %', cardinality(v_problems), array_to_string(v_problems, '; ');
  END IF;

  RAISE NOTICE 'merge_ps_robinsons_plaza_tuguegarao: merged % into % (sound-offs %, DTR %, IDOF %, movements %)',
    c_src, c_dst, v_so_before, v_dtr_before, v_idof_before, v_mov_before;
END
$merge_ps_tuguegarao$;
