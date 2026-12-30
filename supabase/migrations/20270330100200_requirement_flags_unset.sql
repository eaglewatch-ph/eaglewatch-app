-- pipeline: apply-after-deploy
-- Client requirements, part C of 3 (after the deploy): a stored false on the two flags only meant "never ticked", so it becomes NULL =
-- "same as client". Terminated rows too: a reopened site must not show a No nobody chose. Left alone: a lady-guard false that the sheet
-- import wrote (master_sheet_import_log). Then the save function is opened to signed-in users (its own gate decides who), so no client
-- default can exist before this conversion.
-- No RAISE: an old app instance may still write false for a few minutes, harmless while no client row exists.

SET LOCAL lock_timeout = '5s';

DO $do$
DECLARE
  v_lady integer;
  v_iot  integer;
BEGIN
  -- ONE update, so the row triggers fire once per detachment.
  WITH x AS (
    SELECT d.id,
           d.lady_guard_required IS FALSE
             AND NOT EXISTS (SELECT 1 FROM public.master_sheet_import_log l
                              WHERE l.detachment_id = d.id AND l.field = 'lady_guard_required' AND l.new_value = 'false'::jsonb) AS lady,
           d.iot_required IS FALSE AS iot
      FROM public.detachments d
  ), u AS (
    -- The row's own value is checked again: a Yes saved while this update waited for the row must survive.
    UPDATE public.detachments d SET
           lady_guard_required = CASE WHEN x.lady AND d.lady_guard_required IS FALSE THEN NULL ELSE d.lady_guard_required END,
           iot_required        = CASE WHEN x.iot AND d.iot_required IS FALSE THEN NULL ELSE d.iot_required END
      FROM x
     WHERE d.id = x.id AND (x.lady OR x.iot)
    RETURNING x.lady, x.iot
  )
  SELECT count(*) FILTER (WHERE u.lady), count(*) FILTER (WHERE u.iot) INTO v_lady, v_iot FROM u;
  RAISE NOTICE 'requirement flags false -> NULL: lady_guard_required %, iot_required %', v_lady, v_iot;
END
$do$;

GRANT EXECUTE ON FUNCTION public.save_client_requirements(uuid, integer, jsonb, boolean) TO authenticated;
