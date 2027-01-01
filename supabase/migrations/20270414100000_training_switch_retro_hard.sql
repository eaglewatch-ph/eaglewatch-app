-- supabase/migrations/20270414100000_training_switch_retro_hard.sql
--
-- training_switch_retro_hard: switches retro enforcement to hard, only while what the app counted the restricted guards
-- on is still true.
--   * The app counts who hard mode would restrict, the admin confirms, then this writes. In soft mode, enforcing a
--     training or removing an exemption asks nothing, so one landing between the count and the write would restrict
--     guards nobody confirmed.
--   * Why the locks: the two app_settings rows are held until the write commits, so another save of the mode or grace
--     period, or a training_write_retro_lock call, waits. The curricula and exemption rows, and the module rows of the
--     enforced active curricula, are held the same way, so none of them is changed or removed under this call. Every
--     value is read AFTER the locks, in later statements, so a save that this call waited for is seen (READ COMMITTED).
--   * A missing settings row cannot be locked, so both rows are first written, when absent, with what the live gate reads
--     for a missing row (training_gate_inputs: mode 'soft', grace 14). Both are locked or nothing is written.
--   * A refusal leaves no rows behind: the seeding and the checks are one inner block, every refusal raises the private
--     SQLSTATE EWK01, and the block's handler rolls the block back and returns false. Any other error still surfaces.
--   * Returns false, writing nothing, when: a row could not be locked; the saved mode or grace period is not the
--     expected one; an enforced, active curriculum is not in p_counted_curricula; an exemption of p_counted_exemptions
--     is gone; or a module of an enforced, active curriculum that the gate looks at (required, published, with a
--     refresher interval) is not in p_counted_modules ([{"id", "curriculum_id", "value", "unit"}]) with the same
--     curriculum and interval. Changes that only loosen (a curriculum no longer enforced, an exemption added, a module
--     that lost its interval, was unpublished or is no longer required) do not refuse.
--   * Limit: guards' own enrolments, training progress and postings are not compared.
--
-- SECURITY INVOKER, search_path pinned. Only the service role calls it (setRetroEnforcementMode, after its own checks);
-- no session role may execute it.
CREATE OR REPLACE FUNCTION public.training_switch_retro_hard(
  p_expected_mode text, p_expected_grace int, p_counted_curricula uuid[], p_counted_exemptions uuid[], p_counted_modules jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode text;
  v_grace int;
  v_locked int;
BEGIN
  -- a NULL list must never mean "nothing to compare"
  IF p_counted_curricula IS NULL OR p_counted_exemptions IS NULL OR jsonb_typeof(p_counted_modules) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Give the counted curricula, exemptions and modules' USING ERRCODE = '22023';
  END IF;

  -- a block of its own, so that a refusal (EWK01) also rolls back the rows seeded here
  BEGIN
    -- the defaults of a missing row, so there is a row to lock; same key order as the lock
    INSERT INTO public.app_settings (key, value)
    VALUES ('training.retro_enforcement_mode', 'soft'), ('training.retro_grace_days', '14')
    ON CONFLICT (key) DO NOTHING;

    -- settings first, as training_write_retro_lock does, so the two cannot deadlock
    PERFORM 1 FROM public.app_settings s
      WHERE s.key IN ('training.retro_enforcement_mode', 'training.retro_grace_days')
      ORDER BY s.key
        FOR UPDATE;
    -- a row deleted since the insert above is not locked, so a save of it would not wait
    GET DIAGNOSTICS v_locked = ROW_COUNT;
    IF v_locked <> 2 THEN
      RAISE SQLSTATE 'EWK01';
    END IF;

    PERFORM 1 FROM public.training_curricula c ORDER BY c.id FOR SHARE;
    PERFORM 1 FROM public.training_retro_exemptions e ORDER BY e.id FOR SHARE;
    -- curricula before modules: the order in which deleting a curriculum takes them. Drafts too, so publishing one waits.
    PERFORM 1 FROM public.training_modules m
      WHERE m.curriculum_id IN (SELECT c.id FROM public.training_curricula c WHERE c.retro_enforced AND c.active)
      ORDER BY m.id
        FOR SHARE;

    SELECT
      max(s.value) FILTER (WHERE s.key = 'training.retro_enforcement_mode'),
      (max(s.value) FILTER (WHERE s.key = 'training.retro_grace_days'))::int
      INTO v_mode, v_grace
      FROM public.app_settings s
     WHERE s.key IN ('training.retro_enforcement_mode', 'training.retro_grace_days');

    IF v_mode IS DISTINCT FROM p_expected_mode OR v_grace IS DISTINCT FROM p_expected_grace THEN
      RAISE SQLSTATE 'EWK01';
    END IF;

    -- enforced or reactivated after the count
    IF EXISTS (
      SELECT 1 FROM public.training_curricula c
       WHERE c.retro_enforced AND c.active AND array_position(p_counted_curricula, c.id) IS NULL
    ) THEN
      RAISE SQLSTATE 'EWK01';
    END IF;

    -- removed after the count
    IF EXISTS (
      SELECT 1 FROM unnest(p_counted_exemptions) AS counted(id)
       WHERE NOT EXISTS (SELECT 1 FROM public.training_retro_exemptions e WHERE e.id = counted.id)
    ) THEN
      RAISE SQLSTATE 'EWK01';
    END IF;

    -- published, made required, moved, given an interval or another one after the count (the filter of training_gate_inputs)
    IF EXISTS (
      SELECT 1 FROM public.training_modules m
        JOIN public.training_curricula c ON c.id = m.curriculum_id AND c.retro_enforced AND c.active
       WHERE m.is_required AND m.status = 'published' AND m.refresher_interval_value IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset(p_counted_modules) AS counted(id uuid, curriculum_id uuid, value int, unit text)
            WHERE counted.id = m.id AND counted.curriculum_id = m.curriculum_id
              AND counted.value = m.refresher_interval_value
              AND counted.unit IS NOT DISTINCT FROM m.refresher_interval_unit)
    ) THEN
      RAISE SQLSTATE 'EWK01';
    END IF;

    UPDATE public.app_settings SET value = 'hard', updated_at = now() WHERE key = 'training.retro_enforcement_mode';
    RETURN true;
  EXCEPTION WHEN SQLSTATE 'EWK01' THEN
    RETURN false;
  END;
END
$$;

REVOKE EXECUTE ON FUNCTION public.training_switch_retro_hard(text, int, uuid[], uuid[], jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.training_switch_retro_hard(text, int, uuid[], uuid[], jsonb) TO service_role;
