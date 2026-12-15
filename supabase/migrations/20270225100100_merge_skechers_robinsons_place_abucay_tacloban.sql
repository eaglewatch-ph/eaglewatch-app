-- One-off data repair (owner-approved 2026-12-15): "Skechers Robinsons Place Abucay Tacloban" and
-- "Skechers North Abucay Tacloban" are the same store, entered twice. Keep "Skechers North Abucay Tacloban"
-- (it holds the store's sound-off and DTR history) and move everything recorded under the other one into it
-- (guard profile, sound-offs, movements, supervisor link, notifications, ...), then remove the duplicate.
-- Last, the kept store takes over the two things only the removed record had right: its store number (641)
-- and its hand-placed map pin (the kept record's pin came from a Places search and sits about 4 km off).
--
-- Built the same way as 20270224100000_merge_ps_robinsons_plaza_tuguegarao.sql. The move is the existing
-- public.merge_detachment(src, dst): it re-points every table that references detachments, refuses (and
-- changes nothing) on any conflict it knows, records the merge in detachment_merges / detachment_merge_rows,
-- and deletes src last. This file adds:
--   * a prod-key guard: off production the source store does not exist and the block is a no-op (CI replay);
--     after a successful run src is gone and a re-run is a no-op;
--   * a name + same-client check, so a wrong id can never merge two unrelated stores; the names are checked
--     again after the merge on the merge record, which the routine writes from the rows it read under lock;
--     the store number and pin being carried over are checked against the values read before this was written,
--     and checked again after the routine has locked both store rows (an edit in between aborts, never overwritten);
--   * the routine's own first locks (same keys, same order: demand-snapshot key, store-group key, then guard
--     keys ascending) taken BEFORE the backup, for every guard with a sound-off or DTR row at either store or
--     posted at either store, so no known guard can file at either store between the backup and the move; the
--     routine re-takes the src subset (advisory locks are re-entrant) and refuses a guard that was not locked;
--     then src's own row (FOR UPDATE), so no new row can reference src between the backup and the move;
--   * a full backup of every row that points at src (every single-column foreign key to detachments, plus the
--     site columns the routine rewrites that have no foreign key), plus the kept store's row as it was before,
--     taken before the merge (undo aid);
--   * the store number + pin carry-over, after the merge (the store number is unique, so it can move only once
--     src is gone), written the way the app writes a manual pin (geocode-actions.ts writeManualPin);
--   * after-checks: src is gone, the merge record names the expected stores, the kept store holds at least the
--     before-merge sound-off, DTR, IDOF and movement counts, and, by row identity, every sound-off, DTR entry,
--     IDOF line and movement at the kept store was either there before or is in the backup (drift between backup
--     and move aborts the whole merge; a re-run is safe); the kept store carries the store number and the pin.
--
-- table-grant-ok: detachment_merge_backup_20270225 — owner-only undo record; no client role and no app path reads it.
CREATE TABLE IF NOT EXISTS public.detachment_merge_backup_20270225 (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name  text  NOT NULL,
  column_name text  NOT NULL,
  row_data    jsonb NOT NULL,
  backed_up_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.detachment_merge_backup_20270225 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.detachment_merge_backup_20270225 FROM PUBLIC, anon, authenticated, service_role;

DO $merge_skechers_abucay$
DECLARE
  c_src constant uuid := 'f9d5ce90-a41e-40ec-a1d9-745457bd01ec';  -- Skechers Robinsons Place Abucay Tacloban (removed)
  c_dst constant uuid := '439c332e-c96f-4e2a-913f-35c6aed33d6b';  -- Skechers North Abucay Tacloban (kept)
  c_src_name constant text := 'Skechers Robinsons Place Abucay Tacloban';
  c_dst_name constant text := 'Skechers North Abucay Tacloban';
  c_store_no constant text := '641';                    -- src's store number (detachments.detachment_id)
  c_lat      constant double precision := 11.2355852;   -- src's hand-placed pin
  c_lng      constant double precision := 124.9754651;
  v_src  public.detachments%rowtype;
  v_dst  public.detachments%rowtype;
  v_dst_now public.detachments%rowtype;
  v_snap jsonb;
  v_fk   record;
  v_g    uuid;
  v_locked   uuid[] := ARRAY[]::uuid[];
  v_so_ok    text[];
  v_dtr_ok   text[];
  v_idof_ok  text[];
  v_mov_ok   text[];
  v_n        bigint;
  v_so_before   bigint;
  v_dtr_before  bigint;
  v_idof_before bigint;
  v_mov_before  bigint;
  v_problems text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO v_src FROM public.detachments WHERE id = c_src;

  -- Not production (CI replay, local stacks), or already merged: nothing to do.
  IF v_src.id IS NULL THEN
    RAISE NOTICE 'merge_skechers_robinsons_place_abucay_tacloban: source store not present (not prod, or already merged) - skipping';
    RETURN;
  END IF;

  SELECT * INTO v_dst FROM public.detachments WHERE id = c_dst;
  IF v_dst.id IS NULL THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: the kept store % is missing - nothing changed', c_dst;
  END IF;
  IF v_src.name IS DISTINCT FROM c_src_name OR v_dst.name IS DISTINCT FROM c_dst_name THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: store names changed since this repair was written (% / %) - nothing changed', v_src.name, v_dst.name;
  END IF;
  IF v_src.client_id IS DISTINCT FROM v_dst.client_id THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: the two stores belong to different clients - nothing changed';
  END IF;
  -- The values carried over are the ones checked before this was written; the kept store has no store number yet.
  IF v_src.detachment_id IS DISTINCT FROM c_store_no OR v_dst.detachment_id IS NOT NULL THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: store numbers changed since this repair was written (% / %) - nothing changed', v_src.detachment_id, v_dst.detachment_id;
  END IF;
  IF v_src.latitude IS DISTINCT FROM c_lat OR v_src.longitude IS DISTINCT FROM c_lng
     OR v_src.geocode_source IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: the duplicate store''s map pin changed since this repair was written - nothing changed';
  END IF;

  -- The routine's first locks, same keys and order (20270130100100 steps 0, 2, 3), before the backup.
  PERFORM set_config('lock_timeout', '15s', true);
  PERFORM pg_advisory_xact_lock(hashtextextended('demand_snapshot_vs_merge_detachment', 0));
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  -- One ascending pass over the guards of BOTH stores (filings at src, filings at dst, guards posted at either): the
  -- routine's step 3 re-takes the src subset in the same ascending order, so no new wait order is introduced.
  FOR v_g IN
    SELECT x.g FROM (SELECT guard_id AS g FROM public.guard_soundoffs WHERE detachment_id IN (c_src, c_dst)
                     UNION SELECT guard_id FROM public.dtr_entries WHERE detachment_id IN (c_src, c_dst)
                     UNION SELECT id FROM public.employees WHERE detachment_id IN (c_src, c_dst)) x
     WHERE x.g IS NOT NULL ORDER BY x.g
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
    v_locked := v_locked || v_g;
  END LOOP;
  -- Lock the source store row before the backup (R1-B2): every insert or re-point of a row that references src through a
  -- foreign key (notifications included, which take none of the advisory locks above) must key-share-lock that row, so it
  -- waits until this transaction ends, and the backup below holds every such row the routine will re-point. The routine
  -- re-takes this lock at its step 9 (row locks are re-entrant). A wait past lock_timeout, or a deadlock with such a writer,
  -- aborts the whole migration with nothing changed; it is safe to run again.
  PERFORM 1 FROM public.detachments WHERE id = c_src FOR UPDATE;

  -- Backup: every row in every table that references src through a single-column foreign key ...
  FOR v_fk IN
    SELECT c.conrelid::regclass AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'public.detachments'::regclass AND cardinality(c.conkey) = 1
     ORDER BY 1, 2
  LOOP
    EXECUTE format(
      'INSERT INTO public.detachment_merge_backup_20270225 (table_name, column_name, row_data)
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
      'INSERT INTO public.detachment_merge_backup_20270225 (table_name, column_name, row_data)
         SELECT %L, %L, to_jsonb(t) FROM %s t WHERE t.%I = $1',
      v_fk.tbl, v_fk.col, v_fk.tbl, v_fk.col)
    USING c_src;
  END LOOP;
  INSERT INTO public.detachment_merge_backup_20270225 (table_name, column_name, row_data)
    VALUES ('detachments', 'id', to_jsonb(v_src)),
           ('detachments', 'id (kept store, before the store number + pin carry-over)', to_jsonb(v_dst));

  -- Identity of every row allowed at the kept store afterwards: what was already there, plus what the backup holds.
  SELECT coalesce(array_agg(id::text), '{}') INTO v_so_ok   FROM public.guard_soundoffs WHERE detachment_id = c_dst;
  SELECT coalesce(array_agg(id::text), '{}') INTO v_dtr_ok  FROM public.dtr_entries     WHERE detachment_id = c_dst;
  SELECT coalesce(array_agg(id::text), '{}') INTO v_idof_ok FROM public.idof_entries    WHERE detachment_id = c_dst;
  -- A movement that also names src counts only through the backup (it may have arrived after the backup ran).
  SELECT coalesce(array_agg(id::text), '{}') INTO v_mov_ok  FROM public.guard_movement_reports
   WHERE (detachment_id = c_dst OR prior_detachment_id = c_dst OR borrowed_to_detachment_id = c_dst)
     AND detachment_id IS DISTINCT FROM c_src AND prior_detachment_id IS DISTINCT FROM c_src
     AND borrowed_to_detachment_id IS DISTINCT FROM c_src;
  v_so_ok   := v_so_ok   || coalesce((SELECT array_agg(b.row_data->>'id') FROM public.detachment_merge_backup_20270225 b
                                       WHERE b.table_name = 'guard_soundoffs'), '{}');
  v_dtr_ok  := v_dtr_ok  || coalesce((SELECT array_agg(b.row_data->>'id') FROM public.detachment_merge_backup_20270225 b
                                       WHERE b.table_name = 'dtr_entries'), '{}');
  v_idof_ok := v_idof_ok || coalesce((SELECT array_agg(b.row_data->>'id') FROM public.detachment_merge_backup_20270225 b
                                       WHERE b.table_name = 'idof_entries'), '{}');
  v_mov_ok  := v_mov_ok  || coalesce((SELECT array_agg(b.row_data->>'id') FROM public.detachment_merge_backup_20270225 b
                                       WHERE b.table_name = 'guard_movement_reports'), '{}');

  SELECT count(*) INTO v_so_before   FROM public.guard_soundoffs WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_dtr_before  FROM public.dtr_entries     WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_idof_before FROM public.idof_entries    WHERE detachment_id IN (c_src, c_dst);
  SELECT count(*) INTO v_mov_before  FROM public.guard_movement_reports
   WHERE detachment_id IN (c_src, c_dst) OR prior_detachment_id IN (c_src, c_dst)
      OR borrowed_to_detachment_id IN (c_src, c_dst);

  PERFORM public.merge_detachment(c_src, c_dst);

  -- The checks above read both stores without a lock; the routine locks both rows only at its step 9. So re-check under that
  -- lock before the carry-over: the source values must be the ones the routine read (its merge record's snapshot, taken from the
  -- locked row), and the kept store's number and pin must be unchanged since they were read (its row is locked by this transaction
  -- now). An admin edit committed in between aborts the whole merge instead of being overwritten.
  SELECT m.src_snapshot INTO v_snap FROM public.detachment_merges m
   WHERE m.merge_txid = txid_current() AND m.src_id = c_src AND m.dst_id = c_dst;
  IF v_snap IS NULL
     OR v_snap->>'detachment_id' IS DISTINCT FROM c_store_no
     OR (v_snap->>'latitude')::double precision IS DISTINCT FROM c_lat
     OR (v_snap->>'longitude')::double precision IS DISTINCT FROM c_lng
     OR v_snap->>'geocode_source' IS DISTINCT FROM 'manual' THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: the duplicate store''s number or pin changed while the merge waited - nothing changed';
  END IF;
  SELECT * INTO v_dst_now FROM public.detachments WHERE id = c_dst FOR UPDATE;
  IF (v_dst_now.detachment_id, v_dst_now.latitude, v_dst_now.longitude, v_dst_now.geocode_source,
      v_dst_now.geocode_precision, v_dst_now.geocode_query, v_dst_now.geocoded_at, v_dst_now.geocode_stale)
     IS DISTINCT FROM
     (v_dst.detachment_id, v_dst.latitude, v_dst.longitude, v_dst.geocode_source,
      v_dst.geocode_precision, v_dst.geocode_query, v_dst.geocoded_at, v_dst.geocode_stale) THEN
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: the kept store''s number or pin changed while the merge waited - nothing changed';
  END IF;

  -- Store number + pin carry-over (src is gone now, so the unique store number is free).
  UPDATE public.detachments
     SET detachment_id     = c_store_no,
         latitude          = c_lat,
         longitude         = c_lng,
         geocode_precision = 'manual',
         geocode_source    = 'manual',
         geocoded_at       = now(),
         geocode_stale     = false,
         geocode_query     = NULL
   WHERE id = c_dst;

  -- After-checks: collect every failure, raise once (rolls the whole merge back).
  IF EXISTS (SELECT 1 FROM public.detachments WHERE id = c_src) THEN
    v_problems := v_problems || format('the duplicate store %s still exists', c_src);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachments WHERE id = c_dst) THEN
    v_problems := v_problems || format('the kept store %s is gone', c_dst);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachments
                  WHERE id = c_dst AND detachment_id = c_store_no AND latitude = c_lat AND longitude = c_lng
                    AND geocode_source = 'manual' AND geocode_precision = 'manual' AND geocode_stale = false) THEN
    v_problems := v_problems || format('the kept store does not carry store number %s and the hand-placed pin', c_store_no);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.detachment_merges m
                  WHERE m.merge_txid = txid_current() AND m.src_id = c_src AND m.dst_id = c_dst
                    AND m.src_name = c_src_name AND m.dst_name = c_dst_name) THEN
    v_problems := v_problems || format('no merge record of this run names %s -> %s', c_src_name, c_dst_name);
  END IF;
  IF (SELECT count(*) FROM public.guard_soundoffs WHERE detachment_id = c_dst) < v_so_before THEN
    v_problems := v_problems || format('sound-offs at the kept store fewer than the %s before the merge', v_so_before);
  END IF;
  -- Drift by identity: a row at the kept store that was neither there before nor backed up arrived between the
  -- backup and the move. DTR is the one exception: moving a sound-off re-derives its guard-day cell (trigger
  -- trg_rederive_dtr_after_update), which can give a cell a new id, so a new DTR id is allowed only for a guard
  -- this run locked (no one else could file for that guard in between).
  SELECT count(*) INTO v_n FROM public.guard_soundoffs t WHERE t.detachment_id = c_dst AND NOT (t.id::text = ANY (v_so_ok));
  IF v_n > 0 THEN
    v_problems := v_problems || format('%s sound-off(s) reached the kept store that the backup does not hold', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM public.dtr_entries t
   WHERE t.detachment_id = c_dst AND NOT (t.id::text = ANY (v_dtr_ok)) AND NOT (t.guard_id = ANY (v_locked));
  IF v_n > 0 THEN
    v_problems := v_problems || format('%s DTR entr(ies) of an unlocked guard reached the kept store that the backup does not hold', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM public.idof_entries t WHERE t.detachment_id = c_dst AND NOT (t.id::text = ANY (v_idof_ok));
  IF v_n > 0 THEN
    v_problems := v_problems || format('%s IDOF line(s) reached the kept store that the backup does not hold', v_n);
  END IF;
  SELECT count(*) INTO v_n FROM public.guard_movement_reports t
   WHERE (t.detachment_id = c_dst OR t.prior_detachment_id = c_dst OR t.borrowed_to_detachment_id = c_dst)
     AND NOT (t.id::text = ANY (v_mov_ok));
  IF v_n > 0 THEN
    v_problems := v_problems || format('%s movement(s) reached the kept store that the backup does not hold', v_n);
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
    RAISE EXCEPTION 'merge_skechers_robinsons_place_abucay_tacloban: % after-check(s) did not hold, nothing changed: %', cardinality(v_problems), array_to_string(v_problems, '; ');
  END IF;

  RAISE NOTICE 'merge_skechers_robinsons_place_abucay_tacloban: merged % into % (sound-offs %, DTR %, IDOF %, movements %), store number % and pin carried over',
    c_src, c_dst, v_so_before, v_dtr_before, v_idof_before, v_mov_before, c_store_no;
END
$merge_skechers_abucay$;
