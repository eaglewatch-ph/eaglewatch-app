-- Termination-date guard — spec docs/superpowers/specs/2026-10-07-termination-date-guard-design.md.
-- Part 1: pre-check, history + closures tables, the guard trigger, the history trigger, the CHECK.
-- Part 2 (same file, Task 2): set_detachment_status / save_detachment_lifecycle / undo_detachment_status_batch.
-- Neither new table has a foreign key to detachments on purpose: deleteDetachment refuses on ANY FK dependent
-- (detachment_dependents walks the FK catalog) and the history logs every INSERT.

-- 0. Pre-check: the CHECK below needs every active store to be undated (prod 2026-10-07: 0 rows).
-- replay-ok: raises only when an ACTIVE store carries an end_date; a from-zero replay has none.
DO $$
DECLARE v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM public.detachments WHERE status <> 'terminated' AND end_date IS NOT NULL;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'detachment_termination_guard: % active store(s) carry an end_date — clear them before applying', v_n;
  END IF;
END $$;

-- 1. "Today" in Manila, one definition for the trigger and the RPCs. The instant→PHT-day conversion is its own
--    IMMUTABLE function so the SQL arms can test fixed instants either side of Manila midnight.
CREATE OR REPLACE FUNCTION public.pht_date_of(p_at timestamptz)
RETURNS date LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT (p_at AT TIME ZONE 'Asia/Manila')::date $$;
REVOKE ALL ON FUNCTION public.pht_date_of(timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pht_date_of(timestamptz) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.detachment_today_pht()
RETURNS date LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$ SELECT public.pht_date_of(now()) $$;
REVOKE ALL ON FUNCTION public.detachment_today_pht() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detachment_today_pht() TO authenticated, service_role;

-- 2. Append-only history (written only by the AFTER trigger below).
CREATE TABLE IF NOT EXISTS public.detachment_status_history (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id uuid NOT NULL,
  changed_at    timestamptz NOT NULL DEFAULT now(),
  changed_by    uuid,
  old_status    text,
  new_status    text NOT NULL,
  old_end_date  date,
  new_end_date  date,
  batch_id      uuid,
  kind          text NOT NULL DEFAULT 'change'
    CONSTRAINT detachment_status_history_kind_check CHECK (kind IN ('change', 'correction', 'reopen', 'undo'))
);
CREATE INDEX IF NOT EXISTS detachment_status_history_det_idx ON public.detachment_status_history (detachment_id, id);
CREATE INDEX IF NOT EXISTS detachment_status_history_batch_idx ON public.detachment_status_history (batch_id) WHERE batch_id IS NOT NULL;
ALTER TABLE public.detachment_status_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "detachment_status_history: admin read" ON public.detachment_status_history;
CREATE POLICY "detachment_status_history: admin read" ON public.detachment_status_history
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
REVOKE ALL ON public.detachment_status_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.detachment_status_history TO authenticated;
GRANT ALL ON public.detachment_status_history TO service_role;

-- 3. Closed periods of reopened stores (written by the RPCs in part 2).
CREATE TABLE IF NOT EXISTS public.detachment_closures (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  detachment_id uuid NOT NULL,
  closed_from   date NOT NULL,
  closed_to     date NOT NULL,
  batch_id      uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  CONSTRAINT detachment_closures_range CHECK (closed_to >= closed_from)
);
CREATE INDEX IF NOT EXISTS detachment_closures_det_idx ON public.detachment_closures (detachment_id);
CREATE INDEX IF NOT EXISTS detachment_closures_batch_idx ON public.detachment_closures (batch_id);
ALTER TABLE public.detachment_closures ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "detachment_closures: read" ON public.detachment_closures;
CREATE POLICY "detachment_closures: read" ON public.detachment_closures
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()));
DROP POLICY IF EXISTS "detachment_closures: admin insert" ON public.detachment_closures;
CREATE POLICY "detachment_closures: admin insert" ON public.detachment_closures
  FOR INSERT TO authenticated WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
DROP POLICY IF EXISTS "detachment_closures: admin delete" ON public.detachment_closures;
CREATE POLICY "detachment_closures: admin delete" ON public.detachment_closures
  FOR DELETE TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
REVOKE ALL ON public.detachment_closures FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.detachment_closures TO authenticated;
GRANT ALL ON public.detachment_closures TO service_role;

-- 4. BEFORE guard (spec §3.3). SECURITY INVOKER: auth.uid()/is_admin() are the caller's.
CREATE OR REPLACE FUNCTION public.detachments_termination_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_insert  boolean := TG_OP = 'INSERT';
  v_today   date := public.detachment_today_pht();
  v_intent  text := coalesce(current_setting('eaglewatch.reactivation', true), '');
  v_restore boolean := coalesce(current_setting('eaglewatch.restore_undated', true), '') = 'on';
  v_old_status text;
  v_old_end    date;
  v_old_start  date;
  v_touched boolean;
  v_end_changed boolean;
  v_start_changed boolean;
BEGIN
  IF NOT v_insert THEN
    v_old_status := OLD.status; v_old_end := OLD.end_date; v_old_start := OLD.start_date;
  END IF;
  v_end_changed   := v_insert OR NEW.end_date IS DISTINCT FROM v_old_end;
  v_start_changed := v_insert OR NEW.start_date IS DISTINCT FROM v_old_start;
  v_touched := CASE WHEN v_insert THEN NEW.status = 'terminated' OR NEW.end_date IS NOT NULL
                    ELSE NEW.status IS DISTINCT FROM v_old_status OR v_end_changed END;

  -- 1. Authority: only an active admin (or the server / SQL, which has no uid) changes status or end_date.
  IF v_touched AND auth.uid() IS NOT NULL AND NOT (public.is_active_user() AND public.is_admin()) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only admins can change a store''s status or termination date.';
  END IF;

  -- 2. Reactivation always clears the date; a DATED one needs the stated intent (set only by the RPCs).
  IF NOT v_insert AND v_old_status = 'terminated' AND NEW.status <> 'terminated' THEN
    IF v_old_end IS NOT NULL AND v_intent NOT IN ('mistake', 'reopened') THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Use Reactivate to say whether the termination was a mistake or the store reopened.';
    END IF;
    NEW.end_date := NULL;
    v_end_changed := v_old_end IS NOT NULL;
  END IF;

  -- 3. An active store never holds a date.
  IF NEW.status <> 'terminated' AND NEW.end_date IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'An active store can''t have a termination date.';
  END IF;

  -- 4. Becoming terminated (or erasing a date) needs a date — except undo restoring a legacy undated termination.
  IF NEW.status = 'terminated' AND NEW.end_date IS NULL
     AND (v_insert OR v_old_status IS DISTINCT FROM 'terminated' OR v_old_end IS NOT NULL)
     AND NOT (NOT v_insert AND v_old_status IS DISTINCT FROM 'terminated' AND v_restore) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Set a termination date (the store''s last day served).';
  END IF;

  -- 5. Date rules — never skipped.
  IF NEW.end_date IS NOT NULL AND (v_end_changed OR v_start_changed) THEN
    IF NOT isfinite(NEW.end_date) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The termination date must be a real date.';
    END IF;
    IF v_end_changed AND NEW.end_date > v_today THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The termination date can''t be after today.';
    END IF;
    IF NEW.start_date IS NOT NULL AND NEW.end_date < NEW.start_date THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The termination date can''t be before the store''s start date.';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.detachments_termination_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS detachments_termination_guard ON public.detachments;
CREATE TRIGGER detachments_termination_guard
  BEFORE INSERT OR UPDATE OF status, end_date, start_date ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.detachments_termination_guard();

-- 5. AFTER history logger (definer: the table has no write policy — repo's definer-trigger pattern).
CREATE OR REPLACE FUNCTION public.detachments_log_status_history()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.end_date IS NOT DISTINCT FROM OLD.end_date THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.detachment_status_history
    (detachment_id, changed_by, old_status, new_status, old_end_date, new_end_date, batch_id, kind)
  VALUES (
    NEW.id, auth.uid(),
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.end_date END, NEW.end_date,
    nullif(current_setting('eaglewatch.status_batch', true), '')::uuid,
    coalesce(nullif(current_setting('eaglewatch.status_kind', true), ''), 'change'));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.detachments_log_status_history() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS detachments_status_history_log ON public.detachments;
CREATE TRIGGER detachments_status_history_log
  AFTER INSERT OR UPDATE OF status, end_date ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public.detachments_log_status_history();

-- 6. CHECK backstop (idempotent, like 20261006150000).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.detachments'::regclass
                 AND conname = 'detachments_active_has_no_end_date') THEN
    ALTER TABLE public.detachments ADD CONSTRAINT detachments_active_has_no_end_date
      CHECK (status = 'terminated' OR end_date IS NULL);
  END IF;
END $$;

-- ── Part 2: RPCs (spec §3.5, §3.5b, §3.6) ─────────────────────────────────────────────
-- Lock order everywhere: the store-group advisory lock FIRST (as store_groups_lock_first /
-- renumber_store_groups do — 20261005120000:366,669), THEN detachment rows ordered by id.
-- Settings are saved on entry and restored on success AND on exception (renumber_store_groups:334).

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
    FOR r IN SELECT d.id, d.status, d.end_date FROM public.detachments d WHERE d.id = ANY (p_ids) ORDER BY d.id LOOP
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

CREATE OR REPLACE FUNCTION public.save_detachment_lifecycle(
  p_id uuid, p_status text, p_start_date date, p_end_date date,
  p_reopen text, p_reopened_on date,
  p_expected_status text, p_expected_start_date date, p_expected_end_date date)
RETURNS TABLE (batch_id uuid, outcome text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch uuid := gen_random_uuid();
  v_today date := public.detachment_today_pht();
  v_prev_batch text := coalesce(current_setting('eaglewatch.status_batch', true), '');
  v_prev_kind  text := coalesce(current_setting('eaglewatch.status_kind', true), '');
  v_prev_react text := coalesce(current_setting('eaglewatch.reactivation', true), '');
  v_target_end date;
  v_dated_reactivation boolean;
  r record;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('operational', 'single_post', 'terminated') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('Invalid store status: %s', coalesce(p_status, 'null'));
  END IF;
  IF p_status <> 'terminated' AND p_end_date IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A termination date applies only when terminating.';
  END IF;
  IF p_reopen IS NOT NULL AND p_reopen NOT IN ('mistake', 'reopened') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('Invalid reactivation choice: %s', p_reopen);
  END IF;
  v_target_end := CASE WHEN p_status = 'terminated' THEN p_end_date END;

  IF EXISTS (SELECT 1 FROM public.clients c WHERE c.gapless_store_groups) THEN
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  END IF;
  SELECT d.status, d.start_date, d.end_date INTO r FROM public.detachments d WHERE d.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Store not found.';
  END IF;
  IF (r.status, r.start_date, r.end_date) IS DISTINCT FROM (p_expected_status, p_expected_start_date, p_expected_end_date) THEN
    RETURN QUERY SELECT NULL::uuid, 'stale'::text; RETURN;
  END IF;
  IF (r.status, r.start_date, r.end_date) IS NOT DISTINCT FROM (p_status, p_start_date, v_target_end) THEN
    RETURN QUERY SELECT NULL::uuid, 'unchanged'::text; RETURN;
  END IF;

  v_dated_reactivation := r.status = 'terminated' AND r.end_date IS NOT NULL AND p_status <> 'terminated';
  IF v_dated_reactivation THEN
    IF p_reopen IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = 'Use Reactivate to say whether the termination was a mistake or the store reopened.';
    END IF;
    IF (p_reopen = 'reopened') IS DISTINCT FROM (p_reopened_on IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A reopening needs its date (and only a reopening has one).';
    END IF;
    IF p_reopened_on IS NOT NULL AND p_reopened_on > v_today THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The reopening date can''t be after today.';
    END IF;
    IF p_reopened_on IS NOT NULL AND p_reopened_on <= r.end_date THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The reopening date must be after the store''s termination date.';
    END IF;
  END IF;

  BEGIN
    PERFORM set_config('eaglewatch.status_batch', v_batch::text, true);
    PERFORM set_config('eaglewatch.status_kind',
      CASE WHEN v_dated_reactivation THEN CASE p_reopen WHEN 'mistake' THEN 'correction' ELSE 'reopen' END ELSE 'change' END, true);
    PERFORM set_config('eaglewatch.reactivation', CASE WHEN v_dated_reactivation THEN p_reopen ELSE '' END, true);
    UPDATE public.detachments d SET status = p_status, start_date = p_start_date, end_date = v_target_end WHERE d.id = p_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Only admins can change a store''s status or termination date.';
    END IF;
    IF v_dated_reactivation AND p_reopen = 'reopened' AND p_reopened_on - 1 >= r.end_date + 1 THEN
      INSERT INTO public.detachment_closures (detachment_id, closed_from, closed_to, batch_id, created_by)
      VALUES (p_id, r.end_date + 1, p_reopened_on - 1, v_batch, auth.uid());
    END IF;
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('eaglewatch.status_batch', v_prev_batch, true);
    PERFORM set_config('eaglewatch.status_kind', v_prev_kind, true);
    PERFORM set_config('eaglewatch.reactivation', v_prev_react, true);
    RAISE;
  END;
  -- A start_date-only edit changes neither status nor end_date → no history row → no undo for it.
  RETURN QUERY SELECT CASE WHEN EXISTS (SELECT 1 FROM public.detachment_status_history h WHERE h.batch_id = v_batch)
                           THEN v_batch END, 'saved'::text;
END $$;
REVOKE ALL ON FUNCTION public.save_detachment_lifecycle(uuid, text, date, date, text, date, text, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_detachment_lifecycle(uuid, text, date, date, text, date, text, date, date) TO authenticated, service_role;

-- ONE result row (counts + jsonb details): PostgREST caps a function's result at max_rows = 1000
-- (supabase/config.toml), and a batch can hold 2000 stores — per-store rows would be silently truncated.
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
    FOR h IN SELECT DISTINCT ON (x.detachment_id) x.*
             FROM public.detachment_status_history x WHERE x.batch_id = p_batch_id
             ORDER BY x.detachment_id, x.id DESC LOOP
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

-- Postcondition: every object exists with the intended shape (fails the apply loudly otherwise).
DO $$
DECLARE v_missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.detachment_status_history') IS NULL THEN v_missing := v_missing || 'detachment_status_history'::text; END IF;
  IF to_regclass('public.detachment_closures') IS NULL THEN v_missing := v_missing || 'detachment_closures'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'detachments_termination_guard' AND tgrelid = 'public.detachments'::regclass) THEN v_missing := v_missing || 'trigger guard'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'detachments_status_history_log' AND tgrelid = 'public.detachments'::regclass) THEN v_missing := v_missing || 'trigger history'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'detachments_active_has_no_end_date') THEN v_missing := v_missing || 'check'::text; END IF;
  IF to_regprocedure('public.set_detachment_status(uuid[],text,date,text,date,text)') IS NULL THEN v_missing := v_missing || 'set_detachment_status'::text; END IF;
  IF to_regprocedure('public.save_detachment_lifecycle(uuid,text,date,date,text,date,text,date,date)') IS NULL THEN v_missing := v_missing || 'save_detachment_lifecycle'::text; END IF;
  IF to_regprocedure('public.undo_detachment_status_batch(uuid)') IS NULL THEN v_missing := v_missing || 'undo_detachment_status_batch'::text; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.detachment_status_history'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.detachment_closures'::regclass) THEN v_missing := v_missing || 'rls'::text; END IF;
  IF cardinality(v_missing) > 0 THEN
    RAISE EXCEPTION 'detachment_termination_guard postcondition failed: %', array_to_string(v_missing, ', ');
  END IF;
END $$;
