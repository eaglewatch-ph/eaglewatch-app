-- Audit log for supervisor_profiles. Mirrors the guard_movement_audit
-- pattern (20260513000000): trigger-driven snapshots + changed_keys
-- array, no FK to the source row so history survives the parent row
-- being deleted.

CREATE TABLE IF NOT EXISTS public.supervisor_profile_audit (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid        NOT NULL,
  op              text        NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  changed_by      uuid,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  old_row         jsonb,
  new_row         jsonb,
  changed_fields  text[]
);

CREATE INDEX IF NOT EXISTS idx_supervisor_profile_audit_employee
  ON public.supervisor_profile_audit (employee_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.snapshot_supervisor_profile()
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
    INSERT INTO public.supervisor_profile_audit (employee_id, op, changed_by, new_row)
    VALUES (NEW.employee_id, 'insert', auth.uid(), v_new);
    RETURN NEW;

  ELSIF (TG_OP = 'UPDATE') THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_keys := ARRAY(SELECT jsonb_object_keys(v_new));
    v_diff := ARRAY[]::text[];
    FOREACH v_key IN ARRAY v_keys LOOP
      IF (v_new -> v_key) IS DISTINCT FROM (v_old -> v_key)
         AND v_key NOT IN ('updated_at', 'updated_by') THEN
        v_diff := array_append(v_diff, v_key);
      END IF;
    END LOOP;
    -- Skip no-op updates (only updated_at/updated_by changed)
    IF array_length(v_diff, 1) IS NULL THEN RETURN NEW; END IF;
    INSERT INTO public.supervisor_profile_audit (
      employee_id, op, changed_by, old_row, new_row, changed_fields
    ) VALUES (
      NEW.employee_id, 'update', auth.uid(), v_old, v_new, v_diff
    );
    RETURN NEW;

  ELSIF (TG_OP = 'DELETE') THEN
    v_old := to_jsonb(OLD);
    INSERT INTO public.supervisor_profile_audit (employee_id, op, changed_by, old_row)
    VALUES (OLD.employee_id, 'delete', auth.uid(), v_old);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_supervisor_profile_audit ON public.supervisor_profiles;
CREATE TRIGGER trg_supervisor_profile_audit
AFTER INSERT OR UPDATE OR DELETE ON public.supervisor_profiles
FOR EACH ROW EXECUTE FUNCTION public.snapshot_supervisor_profile();

ALTER TABLE public.supervisor_profile_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY "supervisor_profile_audit: admin read"
  ON public.supervisor_profile_audit FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
