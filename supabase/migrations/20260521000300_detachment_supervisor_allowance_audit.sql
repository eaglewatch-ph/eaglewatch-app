-- 20260521000300_detachment_supervisor_allowance_audit.sql
-- Mirrors supervisor_profile_audit pattern. Trigger captures INSERT/UPDATE/DELETE.

CREATE TABLE public.detachment_supervisor_allowance_audit (
  id              bigserial PRIMARY KEY,
  detachment_id   uuid NOT NULL,
  employee_id     uuid NOT NULL,
  op              text NOT NULL CHECK (op IN ('INSERT','UPDATE','DELETE')),
  changed_at      timestamptz NOT NULL DEFAULT now(),
  changed_by      uuid REFERENCES auth.users(id),
  old_row         jsonb,
  new_row         jsonb,
  changed_fields  text[]
);

CREATE INDEX idx_dsa_audit_detachment_time
  ON public.detachment_supervisor_allowance_audit (detachment_id, changed_at DESC);
CREATE INDEX idx_dsa_audit_employee_time
  ON public.detachment_supervisor_allowance_audit (employee_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.tg_dsa_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_changed text[] := ARRAY[]::text[];
  v_actor   uuid;
BEGIN
  v_actor := auth.uid();

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.detachment_supervisor_allowance_audit
      (detachment_id, employee_id, op, changed_by, new_row)
    VALUES (NEW.detachment_id, NEW.employee_id, 'INSERT', v_actor, to_jsonb(NEW));
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.client_subsidized   IS DISTINCT FROM OLD.client_subsidized   THEN v_changed := array_append(v_changed, 'client_subsidized'); END IF;
    IF NEW.agency_subsidized   IS DISTINCT FROM OLD.agency_subsidized   THEN v_changed := array_append(v_changed, 'agency_subsidized'); END IF;
    IF NEW.count_override      IS DISTINCT FROM OLD.count_override      THEN v_changed := array_append(v_changed, 'count_override'); END IF;
    IF NEW.standard_override   IS DISTINCT FROM OLD.standard_override   THEN v_changed := array_append(v_changed, 'standard_override'); END IF;
    INSERT INTO public.detachment_supervisor_allowance_audit
      (detachment_id, employee_id, op, changed_by, old_row, new_row, changed_fields)
    VALUES (NEW.detachment_id, NEW.employee_id, 'UPDATE', v_actor, to_jsonb(OLD), to_jsonb(NEW), v_changed);
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.detachment_supervisor_allowance_audit
      (detachment_id, employee_id, op, changed_by, old_row)
    VALUES (OLD.detachment_id, OLD.employee_id, 'DELETE', v_actor, to_jsonb(OLD));
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_dsa_audit ON public.detachment_supervisor_allowance;
CREATE TRIGGER trg_dsa_audit
AFTER INSERT OR UPDATE OR DELETE ON public.detachment_supervisor_allowance
FOR EACH ROW EXECUTE FUNCTION public.tg_dsa_audit();

ALTER TABLE public.detachment_supervisor_allowance_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY "dsa_audit: admin read"
  ON public.detachment_supervisor_allowance_audit FOR SELECT TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text]);
-- No write policies — only the SECURITY DEFINER trigger writes here.
