-- 20270420100000_single_post_soundoffs_skip_trash.sql
-- The single-post reconciliation read sound-offs that are in the Trash (guard_soundoffs.deleted_at IS NOT NULL), so a removed report
-- still counted as backing evidence for billed hours. v_single_post_soundoffs now reads live rows only.
--
-- The view body is 20261121100000_historical_served_stores.sql section 3d restated verbatim (same column list and order,
-- security_invoker, grants) plus `WHERE s.deleted_at IS NULL`. No data change. Nothing else re-defines the view.

CREATE OR REPLACE VIEW public.v_single_post_soundoffs
WITH (security_invoker = true) AS
SELECT
  s.id, s.guard_id, e.full_name AS guard_name,
  s.detachment_id, s.type, s.shift, s.hours_rendered,
  s.photo_url, s.latitude, s.longitude, s.submitted_at, s.submitted_by,
  w.wd AS work_date
FROM public.guard_soundoffs s
CROSS JOIN LATERAL (SELECT public.soundoff_work_date(s.guard_id, s.type, s.submitted_at) AS wd) w
JOIN public.detachments det ON det.id = s.detachment_id
  AND (det.status = 'single_post'
       OR (det.status = 'terminated'
           AND det.end_date IS NOT NULL
           AND w.wd <= det.end_date
           AND public.detachment_served_on(det.id, det.status, det.end_date, w.wd)
           AND public.detachment_status_on(det.id, w.wd) = 'single_post'))
LEFT JOIN public.employees e ON e.id = s.guard_id
WHERE s.deleted_at IS NULL;

REVOKE ALL ON public.v_single_post_soundoffs FROM anon, authenticated;
GRANT SELECT ON public.v_single_post_soundoffs TO service_role;

-- ---- Postcondition (typed; no data) ---------------------------------------------------------------------------------------------
DO $$
DECLARE
  v_view regclass := 'public.v_single_post_soundoffs'::regclass;
  v_opts text[];
BEGIN
  SELECT c.reloptions INTO v_opts FROM pg_class c WHERE c.oid = v_view;
  IF v_opts IS NULL OR NOT ('security_invoker=true' = ANY (v_opts)) THEN
    RAISE EXCEPTION 'v_single_post_soundoffs lost security_invoker';
  END IF;
  IF has_table_privilege('anon', v_view, 'select') OR has_table_privilege('authenticated', v_view, 'select')
     OR NOT has_table_privilege('service_role', v_view, 'select') THEN
    RAISE EXCEPTION 'v_single_post_soundoffs grants are wrong (service_role only)';
  END IF;
  IF pg_get_viewdef(v_view) NOT LIKE '%deleted_at IS NULL%' THEN
    RAISE EXCEPTION 'v_single_post_soundoffs does not skip sound-offs in the Trash';
  END IF;
END $$;  -- replay-ok: pure catalog assertion (privileges, settings, definition), no data rows involved
