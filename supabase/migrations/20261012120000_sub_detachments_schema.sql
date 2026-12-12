-- 20261012120000_sub_detachments_schema.sql
-- Main + sub-detachments (spec docs/superpowers/specs/2026-10-09-sub-detachments-design.md §5.1–§5.2).
-- A detachment may sit under ONE main detachment (one level, same company and area, admin-set). Staffing
-- screens pool a main with its subs; billing is untouched. This file adds the columns, the integrity
-- trigger, the per-pool snapshot columns (filled by 20261012120100) and the pooled coverage-health state.
--
-- Admin-only columns: nothing new here. INSERT on detachments is admin-only ("detachments: admin write",
-- 002_master_lists.sql:148) and trg_detachments_guard_sa_columns (20261010090000) refuses every direct
-- non-admin UPDATE except the four duty-window columns — which covers both new columns
-- (supabase/tests/detachments_sa_column_guard.test.sql asserts it).
--
-- Backward compatible with the code already deployed: new nullable / defaulted columns only, NO FK on
-- demand_snapshots.pool_detachment_id or detachment_coverage_health.pooled_into_detachment_id (a second FK to
-- detachments would make the unqualified embed in lib/guard-requests/decision-support.ts:46 ambiguous), and
-- the self-FK on detachments is invisible to embeds from other tables.
--
-- Rollback: docs/runbooks/2026-10-12-sub-detachments-rollback.sql (owner's go only).

-- ── 1. Columns ─────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS parent_detachment_id uuid NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_main_office boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.detachments.parent_detachment_id IS
  'Main detachment this one is a sub of (one level, same client and area). Staffing figures pool a main with its subs.';
COMMENT ON COLUMN public.detachments.is_main_office IS
  'The Eaglewatch main office (at most one). SAs count as on duty only here. Never part of a main/sub group.';

CREATE INDEX IF NOT EXISTS detachments_parent_detachment_id_idx
  ON public.detachments (parent_detachment_id) WHERE parent_detachment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS detachments_one_main_office
  ON public.detachments ((true)) WHERE is_main_office;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'detachments_parent_not_self'
                   AND conrelid = 'public.detachments'::regclass) THEN
    ALTER TABLE public.detachments
      ADD CONSTRAINT detachments_parent_not_self CHECK (parent_detachment_id IS NULL OR parent_detachment_id <> id);
  END IF;
END $$;

ALTER TABLE public.demand_snapshots
  ADD COLUMN IF NOT EXISTS pool_detachment_id        uuid    NULL,
  ADD COLUMN IF NOT EXISTS pool_on_duty              integer NULL,
  ADD COLUMN IF NOT EXISTS pool_incoming             integer NULL,
  ADD COLUMN IF NOT EXISTS pool_reg_ds               integer NULL,
  ADD COLUMN IF NOT EXISTS pool_reg_ns               integer NULL,
  ADD COLUMN IF NOT EXISTS pool_aug_ds               integer NULL,
  ADD COLUMN IF NOT EXISTS pool_aug_ns               integer NULL,
  ADD COLUMN IF NOT EXISTS pool_week_peak_ds         integer NULL,
  ADD COLUMN IF NOT EXISTS pool_week_peak_ns         integer NULL,
  ADD COLUMN IF NOT EXISTS pool_week_red             integer NULL,
  ADD COLUMN IF NOT EXISTS pool_today_red            integer NULL,
  ADD COLUMN IF NOT EXISTS pool_k                    numeric NULL,
  ADD COLUMN IF NOT EXISTS pool_reliever_demand_frac numeric NULL,
  ADD COLUMN IF NOT EXISTS pool_member_count         integer NULL;

COMMENT ON COLUMN public.demand_snapshots.pool_detachment_id IS
  'Stamped pool main at compute time (no FK: a historical id, not a relationship). NULL = legacy row written before 2026-10-12 pooling; read legacy columns with legacy meaning.';
COMMENT ON COLUMN public.demand_snapshots.pool_reg_ds IS
  'Pool permanent requirement today, day shift: max(0, signed permanent DS summed across members). Pool columns are filled on the pool main''s row only (and on every unlinked detachment''s own row); NULL on subs.';
COMMENT ON COLUMN public.demand_snapshots.pool_aug_ds IS
  'Pool augmentation today, day shift (signed): max(0, permDS + tempDS) - pool_reg_ds.';

ALTER TABLE public.detachment_coverage_health
  ADD COLUMN IF NOT EXISTS pooled_into_detachment_id uuid NULL;

DO $$
DECLARE
  v_con text;
BEGIN
  -- The original inline CHECK (health in green/amber/red/grey) is unnamed; find it by definition.
  FOR v_con IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.detachment_coverage_health'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%health%' AND pg_get_constraintdef(oid) NOT LIKE '%pooled_into%'
  LOOP
    EXECUTE format('ALTER TABLE public.detachment_coverage_health DROP CONSTRAINT %I', v_con);
  END LOOP;
  ALTER TABLE public.detachment_coverage_health
    ADD CONSTRAINT detachment_coverage_health_health_check
      CHECK (health IN ('green', 'amber', 'red', 'grey', 'pooled'));
  -- ONE-WAY on purpose: a 'pooled' row must name its main, but a non-pooled row may still carry a stale
  -- pooled_into_detachment_id. Readers use pooled_into_detachment_id ONLY when health = 'pooled'. A two-way CHECK would make
  -- the previous refresh code (which upserts only detachment_id, authorized, on_duty, health, computed_at and leaves
  -- pooled_into untouched) fail its whole hourly upsert on any row that was 'pooled' — and "revert the code, keep the
  -- migration" must stay safe (spec §12). The new refresh code clears pooled_into_detachment_id itself.
  ALTER TABLE public.detachment_coverage_health DROP CONSTRAINT IF EXISTS detachment_coverage_health_pooled_shape;
  ALTER TABLE public.detachment_coverage_health
    ADD CONSTRAINT detachment_coverage_health_pooled_shape
      CHECK (health <> 'pooled' OR pooled_into_detachment_id IS NOT NULL);
END $$;

-- ── 1b. Bulk status order ──────────────────────────────────────────────────────────────────────────────────
-- set_detachment_status (20261007140000) updates one row per iteration, ORDER BY d.id. With the integrity trigger below, a bulk
-- call naming a main AND its sub would fail whenever the "wrong" one sorts first: terminating the main before its sub (mainEnds),
-- or reactivating the sub before its main (parentNotLive). The restatement below is that function VERBATIM (same signature,
-- SECURITY INVOKER, every SET carried forward — CREATE OR REPLACE replaces the whole proconfig) with ONLY the loop's ORDER BY
-- changed: when terminating, subs first; otherwise mains first; then d.id. The up-front FOR UPDATE lock order is unchanged.
-- undo_detachment_status_batch has the same shape (it restores one row per iteration) and gets the same treatment right after.
CREATE OR REPLACE FUNCTION public.set_detachment_status(
  p_ids uuid[], p_status text, p_end_date date DEFAULT NULL,
  p_reopen text DEFAULT NULL, p_reopened_on date DEFAULT NULL, p_expected_status text DEFAULT NULL)
RETURNS TABLE (batch_id uuid, changed int, unchanged int, stale int)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch uuid := gen_random_uuid();
  v_today date := public.detachment_today_pht();
  v_prev_batch text := coalesce(current_setting('eaglewatch.status_batch', true), '');
  v_prev_kind  text := coalesce(current_setting('eaglewatch.status_kind', true), '');
  v_prev_react text := coalesce(current_setting('eaglewatch.reactivation', true), '');
  v_changed int := 0; v_unchanged int := 0; v_stale int := 0;
  v_n int; v_names text; v_kind text;
  r record;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('operational', 'single_post', 'terminated') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('Invalid store status: %s', coalesce(p_status, 'null'));
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN QUERY SELECT v_batch, 0, 0, 0; RETURN;
  END IF;
  IF cardinality(p_ids) > 2000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Too many stores (max 2000).';
  END IF;
  IF p_status = 'terminated' THEN
    IF p_end_date IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Set a termination date (the store''s last day served).';
    END IF;
    IF p_reopen IS NOT NULL OR p_reopened_on IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Reopen options apply only when reactivating.';
    END IF;
  ELSE
    IF p_end_date IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A termination date applies only when terminating.';
    END IF;
    IF p_reopen IS NOT NULL AND p_reopen NOT IN ('mistake', 'reopened') THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('Invalid reactivation choice: %s', p_reopen);
    END IF;
    IF (p_reopen = 'reopened') IS DISTINCT FROM (p_reopened_on IS NOT NULL) AND (p_reopen IS NOT NULL OR p_reopened_on IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A reopening needs its date (and only a reopening has one).';
    END IF;
    IF p_reopened_on IS NOT NULL AND p_reopened_on > v_today THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The reopening date can''t be after today.';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.clients c WHERE c.gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  PERFORM 1 FROM public.detachments d WHERE d.id = ANY (p_ids) ORDER BY d.id FOR UPDATE;

  -- Pre-checks look only at ELIGIBLE rows (status changes AND matches p_expected_status): a stale or
  -- already-at-target row must come back as stale/unchanged, never as a transition error.
  IF p_status = 'terminated' THEN
    SELECT count(*) INTO v_n FROM public.detachments d
      WHERE d.id = ANY (p_ids) AND d.status <> 'terminated' AND d.start_date > p_end_date
        AND (p_expected_status IS NULL OR d.status = p_expected_status);
    IF v_n > 0 THEN
      SELECT string_agg(s.name, ', ') INTO v_names FROM (
        SELECT d.name FROM public.detachments d
        WHERE d.id = ANY (p_ids) AND d.status <> 'terminated' AND d.start_date > p_end_date
          AND (p_expected_status IS NULL OR d.status = p_expected_status)
        ORDER BY d.name LIMIT 5) s;
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = format(
        '%s store(s) start after %s: %s%s — pick a later termination date.',
        v_n, p_end_date, v_names, CASE WHEN v_n > 5 THEN ', …' ELSE '' END);
    END IF;
  ELSE
    IF p_reopen IS NULL AND EXISTS (SELECT 1 FROM public.detachments d
        WHERE d.id = ANY (p_ids) AND d.status = 'terminated' AND d.end_date IS NOT NULL
          AND (p_expected_status IS NULL OR d.status = p_expected_status)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Use Reactivate to say whether the termination was a mistake or the store reopened.';
    END IF;
    IF p_reopen = 'reopened' AND EXISTS (SELECT 1 FROM public.detachments d
        WHERE d.id = ANY (p_ids) AND d.status = 'terminated' AND d.end_date >= p_reopened_on
          AND (p_expected_status IS NULL OR d.status = p_expected_status)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The reopening date must be after the store''s termination date.';
    END IF;
  END IF;

  BEGIN
    PERFORM set_config('eaglewatch.status_batch', v_batch::text, true);
    -- Main/sub order (20261012120000): ending a group goes sub-first, bringing one back goes main-first, then by id — so a bulk call
    -- naming a main AND its sub passes the pool integrity trigger whatever the uuids sort like. The up-front lock above stays
    -- ORDER BY d.id (one lock order everywhere).
    FOR r IN SELECT d.id, d.status, d.end_date FROM public.detachments d WHERE d.id = ANY (p_ids)
             ORDER BY CASE WHEN p_status = 'terminated' THEN (d.parent_detachment_id IS NULL)
                           ELSE (d.parent_detachment_id IS NOT NULL) END, d.id LOOP
      -- Stale FIRST: a pill opened on Operational whose store another admin already moved (even to the same
      -- target) is stale, not a silent success.
      IF p_expected_status IS NOT NULL AND r.status IS DISTINCT FROM p_expected_status THEN v_stale := v_stale + 1; CONTINUE; END IF;
      IF r.status = p_status THEN v_unchanged := v_unchanged + 1; CONTINUE; END IF;
      v_kind := CASE
        WHEN p_status <> 'terminated' AND r.status = 'terminated' AND r.end_date IS NOT NULL
          THEN CASE p_reopen WHEN 'mistake' THEN 'correction' ELSE 'reopen' END
        ELSE 'change' END;
      PERFORM set_config('eaglewatch.status_kind', v_kind, true);
      PERFORM set_config('eaglewatch.reactivation', coalesce(p_reopen, ''), true);
      IF p_status = 'terminated' THEN
        UPDATE public.detachments d SET status = p_status, end_date = p_end_date WHERE d.id = r.id;
      ELSE
        UPDATE public.detachments d SET status = p_status WHERE d.id = r.id;   -- the guard clears end_date
      END IF;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only admins can change a store''s status or termination date.';
      END IF;
      IF p_reopen = 'reopened' AND r.status = 'terminated' AND r.end_date IS NOT NULL
         AND p_reopened_on - 1 >= r.end_date + 1 THEN
        INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id, created_by)
        VALUES (r.id, r.end_date + 1, p_reopened_on - 1, v_batch, auth.uid());
      END IF;
      v_changed := v_changed + 1;
    END LOOP;
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
    RAISE;
  END;
  RETURN QUERY SELECT v_batch, v_changed, v_unchanged, v_stale;
END $$;
REVOKE ALL ON FUNCTION public.set_detachment_status(uuid[], text, date, text, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_detachment_status(uuid[], text, date, text, date, text) TO authenticated, service_role;
-- Undo restores rows in the same direction-aware order: see the comment inside the loop.
CREATE OR REPLACE FUNCTION public.undo_detachment_status_batch(p_batch_id uuid)
RETURNS TABLE (restored int, skipped int, details jsonb)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new_batch uuid := gen_random_uuid();
  v_prev_batch   text := coalesce(current_setting('eaglewatch.status_batch', true), '');
  v_prev_kind    text := coalesce(current_setting('eaglewatch.status_kind', true), '');
  v_prev_react   text := coalesce(current_setting('eaglewatch.reactivation', true), '');
  v_prev_restore text := coalesce(current_setting('eaglewatch.restore_undated', true), '');
  v_restored int := 0; v_skipped int := 0;
  v_details jsonb := '[]'::jsonb;
  v_found boolean;
  h record; cur record;
BEGIN
  IF p_batch_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'This change can no longer be undone.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id AND x.kind = 'undo') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'An undo can''t be undone.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id
             AND (x.changed_by IS DISTINCT FROM auth.uid() OR x.changed_at < now() - interval '1 day' OR x.old_status IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'This change can no longer be undone.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.clients c WHERE c.gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  PERFORM 1 FROM public.detachments d
    WHERE d.id IN (SELECT x.detachment_id FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id)
    ORDER BY d.id FOR UPDATE;

  BEGIN
    PERFORM set_config('eaglewatch.status_batch', v_new_batch::text, true);
    PERFORM set_config('eaglewatch.status_kind', 'undo', true);
    -- Main/sub order (20261012120000): rows whose RESTORED state is not live (old_status terminated, or an old end date before today)
    -- go subs first; rows restored to a live state go mains first; then detachment_id. So undoing a bulk end or a bulk reactivation
    -- of a main AND its sub passes the pool integrity trigger whatever the uuids sort like. The inner DISTINCT ON is unchanged; the
    -- up-front lock above stays ORDER BY d.id (one lock order everywhere).
    FOR h IN SELECT s.*
             FROM (SELECT DISTINCT ON (x.detachment_id) x.*
                   FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id
                   ORDER BY x.detachment_id, x.id DESC) s
             LEFT JOIN public.detachments pd ON pd.id = s.detachment_id
             ORDER BY CASE WHEN (s.old_status = 'terminated' OR s.old_end_date < public.detachment_today_pht())
                           THEN (pd.parent_detachment_id IS NULL)
                           ELSE (pd.parent_detachment_id IS NOT NULL) END, s.detachment_id LOOP
      SELECT d.status, d.end_date, d.start_date INTO cur FROM public.detachments d WHERE d.id = h.detachment_id;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'store no longer exists');
        CONTINUE;
      END IF;
      -- A legacy store's FIRST date (terminated, NULL → terminated, date) can't be undone: putting the NULL back
      -- on a terminated row is exactly what the guard forbids (restore_undated only applies from an active row).
      -- A dated → dated correction IS undoable (the guard's date rules still judge the restored date).
      IF h.old_status = 'terminated' AND h.new_status = 'terminated' AND h.old_end_date IS NULL THEN
        v_skipped := v_skipped + 1;
        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'a first termination date can''t be undone — correct it instead');
        CONTINUE;
      END IF;
      IF EXISTS (SELECT 1 FROM public.detachment_status_history y WHERE y.detachment_id = h.detachment_id AND y.id > h.id)
         OR (cur.status, cur.end_date) IS DISTINCT FROM (h.new_status, h.new_end_date) THEN
        v_skipped := v_skipped + 1;
        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'changed since');
        CONTINUE;
      END IF;
      IF h.old_end_date IS NOT NULL AND cur.start_date IS NOT NULL AND h.old_end_date < cur.start_date THEN
        v_skipped := v_skipped + 1;
        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'start date now after that termination date');
        CONTINUE;
      END IF;
      -- Undoing a dated termination is a reactivation of a dated store: it IS the "mistake" case.
      PERFORM set_config('eaglewatch.reactivation',
        CASE WHEN h.new_status = 'terminated' AND h.new_end_date IS NOT NULL AND h.old_status <> 'terminated' THEN 'mistake' ELSE '' END, true);
      PERFORM set_config('eaglewatch.restore_undated',
        CASE WHEN h.old_status = 'terminated' AND h.old_end_date IS NULL THEN 'on' ELSE '' END, true);
      UPDATE public.detachments d SET status = h.old_status, end_date = h.old_end_date WHERE d.id = h.detachment_id;
      v_found := FOUND;  -- read it NOW: the PERFORMs below reset FOUND
      PERFORM set_config('eaglewatch.restore_undated', '', true);
      PERFORM set_config('eaglewatch.reactivation', '', true);
      -- A 0-row UPDATE (RLS hid the row from this caller) is NOT a restore: skip it, keep its closure, don't count it.
      IF NOT v_found THEN
        v_skipped := v_skipped + 1;
        v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', false, 'reason', 'not visible');
        CONTINUE;
      END IF;
      DELETE FROM public.detachment_closures c WHERE c.batch_id = p_batch_id AND c.detachment_id = h.detachment_id;
      v_restored := v_restored + 1;
      v_details := v_details || jsonb_build_object('detachment_id', h.detachment_id, 'restored', true, 'reason', NULL);
    END LOOP;
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
    PERFORM set_config('eaglewatch.restore_undated', v_prev_restore, true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
    PERFORM set_config('eaglewatch.restore_undated', v_prev_restore, true);
    RAISE;
  END;
  RETURN QUERY SELECT v_restored, v_skipped, v_details;
END $$;
REVOKE ALL ON FUNCTION public.undo_detachment_status_batch(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.undo_detachment_status_batch(uuid) TO authenticated, service_role;

-- ── 2. Integrity trigger ────────────────────────────────────────────────────────────────────────────────
-- ORDER: BEFORE triggers fire alphabetically. This one is named trg_detachments_pool_integrity so it fires AFTER
-- detachments_termination_guard, which normalises NEW first (a reactivation through set_detachment_status updates
-- status only and that guard clears end_date) — validating before it would read a stale end_date and let a
-- reactivated sub through under a terminated main. It also sorts after trg_detachments_guard_sa_columns.
-- SECURITY INVOKER: only admins can change the watched columns (SA column guard + admin-only INSERT), and an
-- admin's session passes RLS for the FOR UPDATE lock. It ONLY refuses — it never rewrites NEW, so it cannot
-- trip trg_detachments_guard_sa_columns' trigger-order note. Locking the parent row serialises concurrent
-- reciprocal links (A→B vs B→A) and a link racing a termination of the same main: one fails, never both
-- succeed (scripts/test-sub-detachment-races.mjs). Trigger queries take a fresh snapshot per statement
-- (READ COMMITTED, volatile function), so the waiter sees the winner's committed row.
CREATE OR REPLACE FUNCTION public.detachments_pool_integrity()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_today      date := public.detachment_today_pht();
  v_parent     public.detachments%ROWTYPE;
  v_new_live   boolean := NEW.status <> 'terminated' AND (NEW.end_date IS NULL OR NEW.end_date >= v_today);
  v_old_live   boolean;
  v_relevant   boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_relevant := NEW.parent_detachment_id IS DISTINCT FROM OLD.parent_detachment_id
               OR NEW.client_id            IS DISTINCT FROM OLD.client_id
               OR NEW.area                 IS DISTINCT FROM OLD.area
               OR NEW.status               IS DISTINCT FROM OLD.status
               OR NEW.end_date             IS DISTINCT FROM OLD.end_date
               OR NEW.is_main_office       IS DISTINCT FROM OLD.is_main_office;
    IF NOT v_relevant THEN
      RETURN NEW;
    END IF;
    v_old_live := OLD.status <> 'terminated' AND (OLD.end_date IS NULL OR OLD.end_date >= v_today);
  END IF;

  -- (a) NEW is a sub.
  IF NEW.parent_detachment_id IS NOT NULL THEN
    IF NEW.parent_detachment_id = NEW.id THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A detachment can''t be its own main detachment.';
    END IF;
    SELECT * INTO v_parent FROM public.detachments WHERE id = NEW.parent_detachment_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'The chosen main detachment no longer exists.';
    END IF;
    IF v_parent.parent_detachment_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The chosen main detachment is itself a sub-detachment — pick its main detachment instead.';
    END IF;
    IF NEW.is_main_office OR v_parent.is_main_office THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The Eaglewatch main office can''t be part of a main/sub group.';
    END IF;
    IF v_parent.client_id IS DISTINCT FROM NEW.client_id OR v_parent.area IS DISTINCT FROM NEW.area THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A sub-detachment must have the same company and area as its main detachment.';
    END IF;
    IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.detachments c WHERE c.parent_detachment_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This detachment has its own sub-detachments, so it can''t become a sub-detachment.';
    END IF;
    IF v_new_live AND NOT (v_parent.status <> 'terminated' AND (v_parent.end_date IS NULL OR v_parent.end_date >= v_today)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.';
    END IF;
  END IF;

  -- (b) NEW is a main (has subs). Only an UPDATE can have subs already.
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.detachments c WHERE c.parent_detachment_id = NEW.id) THEN
    IF NEW.client_id IS DISTINCT FROM OLD.client_id OR NEW.area IS DISTINCT FROM OLD.area THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unlink this detachment''s sub-detachments before changing its company or area.';
    END IF;
    IF NEW.is_main_office THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The Eaglewatch main office can''t be part of a main/sub group.';
    END IF;
    IF v_old_live AND NOT v_new_live AND EXISTS (
         SELECT 1 FROM public.detachments c
          WHERE c.parent_detachment_id = NEW.id
            AND c.status <> 'terminated' AND (c.end_date IS NULL OR c.end_date >= v_today)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Terminate or unlink its live sub-detachments before ending this main detachment.';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.detachments_pool_integrity() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachments_pool_integrity() TO service_role;

DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_detachments_pool_integrity ON public.detachments;
  CREATE TRIGGER trg_detachments_pool_integrity
    BEFORE INSERT OR UPDATE OF parent_detachment_id, client_id, area, status, end_date, is_main_office
    ON public.detachments
    FOR EACH ROW EXECUTE FUNCTION public.detachments_pool_integrity();
END $$;

-- ── 3. Postcondition ────────────────────────────────────────────────────────────────────────────────────
-- replay-ok: schema postcondition, not a prod-keyed repair
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                   AND table_name = 'detachments' AND column_name = 'parent_detachment_id') THEN
    problems := problems || 'detachments.parent_detachment_id missing'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                   AND table_name = 'demand_snapshots' AND column_name = 'pool_reliever_demand_frac') THEN
    problems := problems || 'demand_snapshots pool columns missing'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_detachments_pool_integrity'
                   AND tgrelid = 'public.detachments'::regclass) THEN
    problems := problems || 'trigger trg_detachments_pool_integrity missing'::text;
  END IF;
  IF (SELECT max(tgname) FROM pg_trigger WHERE tgrelid = 'public.detachments'::regclass AND NOT tgisinternal
        AND tgname IN ('trg_detachments_pool_integrity', 'detachments_termination_guard')) <> 'trg_detachments_pool_integrity' THEN
    problems := problems || 'pool integrity must sort after detachments_termination_guard'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.confrelid
              WHERE c.conrelid = 'public.demand_snapshots'::regclass AND c.contype = 'f'
                AND t.relname = 'detachments'
                AND pg_get_constraintdef(c.oid) LIKE '%pool_detachment_id%') THEN
    problems := problems || 'demand_snapshots.pool_detachment_id must have NO FK (embed ambiguity)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.set_detachment_status(uuid[], text, date, text, date, text)'::regprocedure
                   AND p.prosrc LIKE '%CASE WHEN p_status = ''terminated'' THEN (d.parent_detachment_id IS NULL)%'
                   AND p.proconfig @> ARRAY['search_path=public, pg_temp']::text[]) THEN
    problems := problems || 'set_detachment_status lost the main/sub loop order or its search_path pin'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.undo_detachment_status_batch(uuid)'::regprocedure
                   AND p.prosrc LIKE '%ORDER BY CASE WHEN (s.old_status = ''terminated'' OR s.old_end_date < public.detachment_today_pht())%'
                   AND p.proconfig @> ARRAY['search_path=public, pg_temp']::text[]) THEN
    problems := problems || 'undo_detachment_status_batch lost the main/sub loop order or its search_path pin'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sub_detachments_schema postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify$;
