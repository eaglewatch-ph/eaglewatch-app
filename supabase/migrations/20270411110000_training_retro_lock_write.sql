-- supabase/migrations/20270411110000_training_retro_lock_write.sql
--
-- training_write_retro_lock: the two writes that can lock guards out (a new grace period, enforcing a curriculum), done
-- only while the saved retro mode and grace period are still the ones the app decided on.
--   * The app decides from a read whether an admin must confirm, then writes. Another admin saving in between made the
--     stale write restrict guards unasked: a longer grace period shortened, or a curriculum enforced after a switch to hard.
--   * Why the lock: it holds both app_settings rows until the write commits. Every other writer of these two rows is a
--     plain UPDATE / UPSERT on the row, so it waits. The values are read AFTER the lock, in a later statement, so a save
--     that this call waited for is seen (READ COMMITTED).
--   * A missing row cannot be locked, so both rows are first written, when absent, with what the live gate reads for a
--     missing row (training_gate_inputs: mode 'soft', grace 14). A first save made at the same time waits for this call,
--     or this call waits for it and reads it.
--   * Both rows are locked or nothing is written: a row deleted between that first write and the lock is not held.
--   * Exactly one of p_grace (0 to 365) and p_curriculum_id is given. Returns false, changing no setting and no
--     curriculum, when a row could not be locked or either saved value is no longer the expected one. An unknown
--     curriculum raises P0002.
--
-- SECURITY INVOKER, search_path pinned. Only the service role calls it (setRetroGraceDays and setCurriculumRetroEnforced,
-- after their own checks); no session role may execute it.
CREATE OR REPLACE FUNCTION public.training_write_retro_lock(
  p_expected_mode text, p_expected_grace int, p_grace int, p_curriculum_id uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode text;
  v_grace int;
  v_locked int;
BEGIN
  IF (p_grace IS NULL) = (p_curriculum_id IS NULL) THEN
    RAISE EXCEPTION 'Give a grace period or a curriculum, one of the two' USING ERRCODE = '22023';
  END IF;
  IF p_grace NOT BETWEEN 0 AND 365 THEN
    RAISE EXCEPTION 'The grace period must be 0 to 365 days' USING ERRCODE = '22023';
  END IF;

  -- the defaults of a missing row, so there is a row to lock; same key order as the lock
  INSERT INTO public.app_settings (key, value)
  VALUES ('training.retro_enforcement_mode', 'soft'), ('training.retro_grace_days', '14')
  ON CONFLICT (key) DO NOTHING;

  -- one fixed order, so two callers cannot deadlock
  PERFORM 1 FROM public.app_settings s
    WHERE s.key IN ('training.retro_enforcement_mode', 'training.retro_grace_days')
    ORDER BY s.key
      FOR UPDATE;
  -- a row deleted since the insert above is not locked, so a save of it would not wait
  GET DIAGNOSTICS v_locked = ROW_COUNT;
  IF v_locked <> 2 THEN
    RETURN false;
  END IF;

  SELECT
    max(s.value) FILTER (WHERE s.key = 'training.retro_enforcement_mode'),
    (max(s.value) FILTER (WHERE s.key = 'training.retro_grace_days'))::int
    INTO v_mode, v_grace
    FROM public.app_settings s
   WHERE s.key IN ('training.retro_enforcement_mode', 'training.retro_grace_days');

  IF v_mode IS DISTINCT FROM p_expected_mode OR v_grace IS DISTINCT FROM p_expected_grace THEN
    RETURN false;
  END IF;

  IF p_grace IS NOT NULL THEN
    INSERT INTO public.app_settings (key, value, updated_at)
    VALUES ('training.retro_grace_days', p_grace::text, now())
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
  ELSE
    UPDATE public.training_curricula SET retro_enforced = true WHERE id = p_curriculum_id;
    -- not "false": that answer means the settings changed
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No such curriculum' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN true;
END
$$;

REVOKE EXECUTE ON FUNCTION public.training_write_retro_lock(text, int, int, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.training_write_retro_lock(text, int, int, uuid) TO service_role;
