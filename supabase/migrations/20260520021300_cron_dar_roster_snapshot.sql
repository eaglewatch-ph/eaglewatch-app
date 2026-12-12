-- 20260520_021300_cron_dar_roster_snapshot.sql
-- Nightly job (00:30 PHT = 16:30 UTC) populates detachment_roster_snapshots
-- with placeholder regular/reliever counts. Schema currently has no
-- regular/reliever marker, so we count on_duty guards at the detachment
-- as regulars and leave reliever_count=0 until P3 adds the real marker.
-- equitable_n will therefore be 0 until then — that's the expected
-- placeholder state per the spec ("Deferred to P3").

CREATE OR REPLACE FUNCTION public.compute_dar_roster_snapshot(p_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
      AND e.status = 'on_duty'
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
$$;

GRANT EXECUTE ON FUNCTION public.compute_dar_roster_snapshot(date) TO authenticated;

-- pg_cron nightly schedule (16:30 UTC = 00:30 PHT). pg_cron is confirmed
-- enabled in this DB.
SELECT cron.schedule(
  'compute_dar_roster_snapshot_nightly',
  '30 16 * * *',
  $$ SELECT public.compute_dar_roster_snapshot((now() AT TIME ZONE 'Asia/Manila')::date); $$
);
