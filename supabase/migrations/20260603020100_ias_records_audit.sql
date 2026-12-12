-- 20260603_020100_ias_records_audit.sql
-- Trigger-driven snapshot audit for ias_records. Mirrors supervisor_profile_audit
-- (20260514011000). No FK to ias_records so history survives a (hypothetical) delete.
CREATE TABLE IF NOT EXISTS public.ias_records_audit (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  ias_record_id  uuid        NOT NULL,
  op             text        NOT NULL CHECK (op IN ('insert','update','delete')),
  changed_by     uuid,
  changed_at     timestamptz NOT NULL DEFAULT now(),
  old_row        jsonb,
  new_row        jsonb,
  changed_fields text[]
);

CREATE INDEX IF NOT EXISTS idx_ias_records_audit_record
  ON public.ias_records_audit (ias_record_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.snapshot_ias_record()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_old jsonb; v_new jsonb; v_keys text[]; v_diff text[]; v_key text;
BEGIN
  IF (TG_OP = 'INSERT') THEN
    v_new := to_jsonb(NEW);
    INSERT INTO public.ias_records_audit (ias_record_id, op, changed_by, new_row)
    VALUES (NEW.id, 'insert', auth.uid(), v_new);
    RETURN NEW;
  ELSIF (TG_OP = 'UPDATE') THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    v_keys := ARRAY(SELECT jsonb_object_keys(v_new));
    v_diff := ARRAY[]::text[];
    FOREACH v_key IN ARRAY v_keys LOOP
      IF (v_new -> v_key) IS DISTINCT FROM (v_old -> v_key)
         AND v_key NOT IN ('updated_at','updated_by') THEN
        v_diff := array_append(v_diff, v_key);
      END IF;
    END LOOP;
    IF array_length(v_diff, 1) IS NULL THEN RETURN NEW; END IF;
    INSERT INTO public.ias_records_audit (ias_record_id, op, changed_by, old_row, new_row, changed_fields)
    VALUES (NEW.id, 'update', auth.uid(), v_old, v_new, v_diff);
    RETURN NEW;
  ELSIF (TG_OP = 'DELETE') THEN
    v_old := to_jsonb(OLD);
    INSERT INTO public.ias_records_audit (ias_record_id, op, changed_by, old_row)
    VALUES (OLD.id, 'delete', auth.uid(), v_old);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_ias_records_audit ON public.ias_records;
CREATE TRIGGER trg_ias_records_audit
AFTER INSERT OR UPDATE OR DELETE ON public.ias_records
FOR EACH ROW EXECUTE FUNCTION public.snapshot_ias_record();

ALTER TABLE public.ias_records_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY "ias_records_audit: admin read"
  ON public.ias_records_audit FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Post-2026-10-30 GRANT rule (future-proof; RLS still restricts SELECT to admins).
GRANT SELECT ON public.ias_records_audit TO authenticated;
GRANT ALL    ON public.ias_records_audit TO service_role;
