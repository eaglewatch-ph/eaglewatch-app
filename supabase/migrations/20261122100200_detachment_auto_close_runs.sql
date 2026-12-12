-- Auto-close PR 2b, step 10 (owner decision): save each nightly auto-close run, so an admin can see "Last night: N closed, M held" on the
-- Anomalies drill page instead of only the cron-health heartbeat.
--
-- detachment_auto_close_runs: one row per nightly run, written by the runner (lib/detachments/auto-close-record.ts) as service_role AFTER
-- the run finished; a failed insert is logged and never fails the run. Counts only, no store names and no personal data.
--   run_date        the PHT date the run judged ("today")
--   closed_count    stores closed this run
--   held_count      stores held (at the scan or at the commit)
--   held_by_reason  {hold_key: count} merged over both
--   failures        the run's error count
--   skipped         NULL, or 'disabled' when the kill switch (detachment_auto_close_enabled = false) kept the run from closing anything
--   degraded        the run reported itself degraded (cron-health shows why)
-- Read by the admin tier (same predicate as detachment_auto_closures); no session role can write it. ROLLBACK: DROP TABLE
-- public.detachment_auto_close_runs; the runner and page then log and show "No run recorded yet".

CREATE TABLE IF NOT EXISTS public.detachment_auto_close_runs (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ran_at          timestamptz NOT NULL DEFAULT now(),
  run_date        date NOT NULL,
  closed_count    integer NOT NULL DEFAULT 0 CONSTRAINT detachment_auto_close_runs_closed_nonneg CHECK (closed_count >= 0),
  held_count      integer NOT NULL DEFAULT 0 CONSTRAINT detachment_auto_close_runs_held_nonneg CHECK (held_count >= 0),
  held_by_reason  jsonb   NOT NULL DEFAULT '{}'::jsonb CONSTRAINT detachment_auto_close_runs_held_by_reason_object CHECK (jsonb_typeof(held_by_reason) = 'object'),
  failures        integer NOT NULL DEFAULT 0 CONSTRAINT detachment_auto_close_runs_failures_nonneg CHECK (failures >= 0),
  skipped         text    CONSTRAINT detachment_auto_close_runs_skipped_check CHECK (skipped IS NULL OR skipped = 'disabled'),
  degraded        boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS detachment_auto_close_runs_ran_at_idx ON public.detachment_auto_close_runs (ran_at DESC);
ALTER TABLE public.detachment_auto_close_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "detachment_auto_close_runs: admin read" ON public.detachment_auto_close_runs;
CREATE POLICY "detachment_auto_close_runs: admin read" ON public.detachment_auto_close_runs
  FOR SELECT TO authenticated USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
-- service_role is revoked too: a default ACL may have handed it ALL (incl. DELETE/TRUNCATE) at CREATE; it gets exactly what it needs.
REVOKE ALL ON public.detachment_auto_close_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.detachment_auto_close_runs TO authenticated;
GRANT SELECT, INSERT ON public.detachment_auto_close_runs TO service_role;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_t text := 'public.detachment_auto_close_runs';
  v_pol text;
  r record;
BEGIN
  IF to_regclass(v_t) IS NULL THEN
    problems := problems || format('table %s is missing', v_t);
  ELSE
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_t::regclass) THEN problems := problems || format('RLS is off on %s', v_t); END IF;
    SELECT pg_get_expr(polqual, polrelid) INTO v_pol FROM pg_policy
      WHERE polrelid = v_t::regclass AND polname = 'detachment_auto_close_runs: admin read' AND polcmd = 'r';
    IF v_pol IS NULL THEN
      problems := problems || format('read policy missing on %s', v_t);
    ELSIF v_pol NOT LIKE '%is_active_user%' OR v_pol NOT LIKE '%is_admin_tier%' THEN
      problems := problems || format('read policy on %s is not active-user AND admin-tier: %s', v_t, v_pol);
    END IF;
    IF (SELECT count(*) FROM pg_policy WHERE polrelid = v_t::regclass) <> 1 THEN problems := problems || format('%s should carry exactly one policy', v_t); END IF;
    IF NOT has_table_privilege('authenticated', v_t, 'SELECT') THEN problems := problems || format('authenticated lacks SELECT on %s', v_t); END IF;
    IF has_table_privilege('authenticated', v_t, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN problems := problems || format('authenticated can write %s', v_t); END IF;
    IF has_table_privilege('anon', v_t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN problems := problems || format('anon has a privilege on %s', v_t); END IF;
    IF NOT has_table_privilege('service_role', v_t, 'SELECT, INSERT') THEN problems := problems || format('service_role lacks SELECT/INSERT on %s', v_t); END IF;
    IF has_table_privilege('service_role', v_t, 'UPDATE, DELETE, TRUNCATE') THEN problems := problems || format('service_role can UPDATE/DELETE/TRUNCATE %s', v_t); END IF;
    FOR r IN SELECT a.grantee FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = v_t::regclass AND a.grantee = 0 LOOP
      problems := problems || format('PUBLIC holds a privilege on %s', v_t);
    END LOOP;
  END IF;
  IF to_regclass('public.detachment_auto_close_runs_ran_at_idx') IS NULL THEN problems := problems || format('ran_at index is missing'); END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'detachment_auto_close_runs: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
