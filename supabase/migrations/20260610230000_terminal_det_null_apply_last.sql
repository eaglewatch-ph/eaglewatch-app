-- Bug ③ Option-2, stage 3 of 3 — ⚠️ APPLY MANUALLY LAST, after the
-- effective-detachment code (view/RPC/COALESCE surfaces) is deployed and
-- verified in production, and the owner has confirmed. CI replay on the empty
-- e2e stack is a harmless no-op.
--
-- 1) Pre-flight: no terminal employee may lose last-detachment info — every
--    terminal-with-det row must already resolve the same detachment via the
--    pinned latest-closed-episode lookup (backfilled by 20260610170000).
DO $$
DECLARE v_lost int;
BEGIN
  SELECT count(*) INTO v_lost
  FROM public.employees e
  WHERE e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND e.detachment_id IS NOT NULL
    AND e.detachment_id IS DISTINCT FROM (
      SELECT ep.detachment_id
      FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = e.id
        AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
      ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
      LIMIT 1);
  IF v_lost > 0 THEN
    RAISE EXCEPTION 'terminal_det_null: % terminal employees would lose their last detachment (backfill incomplete — run 20260610170000 first)', v_lost;
  END IF;
END $$;

-- 2) Keep the invariant self-maintaining: when a guard goes terminal, the
--    lifecycle trigger already stamps NEW.detachment_id onto the closing
--    episode — now ALSO clear the live column. (Verified: the movement flow
--    never cleared it — all guards terminated via movements in the 30 days
--    before 2026-06-10 still carried detachment_id.)
--    Safe: a detachment_id-only UPDATE fires no employee triggers, and this
--    trigger itself only fires ON UPDATE OF status → no recursion.
CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, v_today_pht),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, COALESCE(NEW.start_date, v_today_pht), 'movement');
  END IF;

  RETURN NEW;
END;
$function$;

-- 3) The null itself (backup taken by 20260610170000 into
--    _backup_terminal_det_cleanup_employees).
UPDATE public.employees
SET detachment_id = NULL
WHERE status IN ('dismissed','backout','resigned','awol_permanent','deceased')
  AND detachment_id IS NOT NULL;

-- 4) Post-assert: nothing terminal still carries a det.
DO $$
DECLARE v_left int;
BEGIN
  SELECT count(*) INTO v_left FROM public.employees
  WHERE status IN ('dismissed','backout','resigned','awol_permanent','deceased')
    AND detachment_id IS NOT NULL;
  IF v_left > 0 THEN
    RAISE EXCEPTION 'terminal_det_null: % terminal employees still carry detachment_id', v_left;
  END IF;
END $$;
