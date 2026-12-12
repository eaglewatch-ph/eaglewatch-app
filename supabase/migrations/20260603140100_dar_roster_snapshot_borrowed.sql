-- 20260603_140100_dar_roster_snapshot_borrowed.sql
-- Spec B (Borrowed) · PR B1 — on-duty counting harmonization.
--
-- The nightly DAR roster-snapshot cron counts on-duty guards per detachment as
-- the placeholder "regular_count". Include borrowed (employees.status='borrowed') so a borrowed-in
-- guard (working at this detachment) is pre-loaded into the detachment's DAR
-- roster. ONLY change vs the live def is the on-duty filter:
--   e.status = 'on_duty'  ->  e.status IN ('on_duty','borrowed')
-- (still guarded by employee_type='guard', so SAs are not counted).
--
-- Body reproduced verbatim from the live def; SECURITY DEFINER + search_path
-- preserved. The pg_cron schedule is unchanged (it calls this function by
-- name) so it is intentionally NOT re-declared here. The revoke/grant block
-- reproduces the live locked-down ACL on a fresh apply.

CREATE OR REPLACE FUNCTION public.compute_dar_roster_snapshot(p_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_det record;
  v_reg int;
BEGIN
  FOR v_det IN
    SELECT id FROM detachments
    WHERE status IN ('operational','single_post')
  LOOP
    SELECT count(*) INTO v_reg
    FROM employees e
    WHERE e.detachment_id = v_det.id
      AND e.status IN ('on_duty','borrowed')
      AND e.employee_type = 'guard';

    INSERT INTO detachment_roster_snapshots
      (detachment_id, snapshot_date, regular_count, reliever_count, equitable_n)
    VALUES
      (v_det.id, p_date, COALESCE(v_reg, 0), 0, 0)
    ON CONFLICT (detachment_id, snapshot_date) DO UPDATE SET
      regular_count  = EXCLUDED.regular_count,
      reliever_count = EXCLUDED.reliever_count,
      equitable_n    = EXCLUDED.equitable_n,
      computed_at    = now();
  END LOOP;
END;
$function$;

-- Preserve locked-down ACL (live state: service_role only; the original
-- authenticated grant was revoked by advisor hardening).
revoke execute on function public.compute_dar_roster_snapshot(date) from public, anon, authenticated;
grant  execute on function public.compute_dar_roster_snapshot(date) to service_role;
