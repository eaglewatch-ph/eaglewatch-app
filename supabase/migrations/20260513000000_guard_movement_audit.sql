-- ================================================================
-- Guard Movement Audit Log
--
-- Captures every INSERT / UPDATE / DELETE on guard_movement_reports
-- so the detail page can render a chronological timeline (who
-- created, who edited what, who acknowledged, when). Dates on these
-- records carry legal weight (AWOL / dismissal), so we want a
-- separate, immutable history independent of the live row.
--
-- Design notes:
--   * Trigger-driven so every code path (admin, supervisor, bulk,
--     deep-link, future unified submit) is captured automatically —
--     no app-side bookkeeping per entry point.
--   * No FK on movement_id. Audit rows must survive deletion of the
--     parent so the history is preserved for disputes.
--   * Stores full old/new JSONB snapshots + a `changed_fields` array
--     so the UI can render diffs without re-scanning JSONB.
--   * `changed_by` reads auth.uid() inside the SECURITY DEFINER
--     trigger. Matches the existing employees_status_audit pattern.
--     NULL means a service-role / system write (e.g. cron, backfill).
-- ================================================================

CREATE TABLE IF NOT EXISTS public.guard_movement_audit (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id     uuid        NOT NULL,
  op              text        NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  changed_by      uuid,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  old_row         jsonb,
  new_row         jsonb,
  changed_fields  text[]
);

CREATE INDEX IF NOT EXISTS idx_guard_movement_audit_movement
  ON public.guard_movement_audit (movement_id, changed_at DESC);

CREATE INDEX IF NOT EXISTS idx_guard_movement_audit_actor
  ON public.guard_movement_audit (changed_by, changed_at DESC);

-- Trigger function: captures op, who, when, full snapshots, and the
-- list of column names that actually changed on UPDATE. Returns NEW
-- on insert/update and OLD on delete so the source row write proceeds.
CREATE OR REPLACE FUNCTION public.snapshot_guard_movement()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_keys text[];
  v_diff text[];
  v_key text;
BEGIN
  IF (TG_OP = 'INSERT') THEN
    v_new := to_jsonb(NEW);
    INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, new_row)
    VALUES (NEW.id, 'insert', auth.uid(), v_new);
    RETURN NEW;

  ELSIF (TG_OP = 'UPDATE') THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    -- Compute changed keys: keys whose value differs between old and new.
    v_keys := ARRAY(SELECT jsonb_object_keys(v_new));
    v_diff := ARRAY[]::text[];
    FOREACH v_key IN ARRAY v_keys LOOP
      IF (v_old -> v_key) IS DISTINCT FROM (v_new -> v_key) THEN
        v_diff := v_diff || v_key;
      END IF;
    END LOOP;
    -- Skip writes where no column actually changed (e.g. touch-only).
    IF cardinality(v_diff) > 0 THEN
      INSERT INTO public.guard_movement_audit
        (movement_id, op, changed_by, old_row, new_row, changed_fields)
      VALUES
        (NEW.id, 'update', auth.uid(), v_old, v_new, v_diff);
    END IF;
    RETURN NEW;

  ELSIF (TG_OP = 'DELETE') THEN
    v_old := to_jsonb(OLD);
    INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, old_row)
    VALUES (OLD.id, 'delete', auth.uid(), v_old);
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_movement_audit ON public.guard_movement_reports;
CREATE TRIGGER trg_guard_movement_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.snapshot_guard_movement();

-- RLS: admin-only SELECT, mirroring employees_status_audit. Writes
-- only happen through the trigger (which runs as SECURITY DEFINER and
-- bypasses RLS), so no INSERT/UPDATE/DELETE policies are needed.
ALTER TABLE public.guard_movement_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "guard_movement_audit: admin select" ON public.guard_movement_audit;
CREATE POLICY "guard_movement_audit: admin select"
  ON public.guard_movement_audit FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
