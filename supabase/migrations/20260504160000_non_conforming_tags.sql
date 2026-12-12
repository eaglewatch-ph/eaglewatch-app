-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Non-Conforming Tags feature: lookup table + tags table + audit log + has_blocking_tag helper.

-- =========================================================================
-- 1. Lookup: non_conforming_tag_labels
-- =========================================================================
CREATE TABLE public.non_conforming_tag_labels (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label       text NOT NULL UNIQUE,
  sort_order  int  NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.non_conforming_tag_labels ENABLE ROW LEVEL SECURITY;
CREATE POLICY "nctl: authenticated read"
  ON public.non_conforming_tag_labels FOR SELECT TO authenticated USING (true);
CREATE POLICY "nctl: admin write"
  ON public.non_conforming_tag_labels FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

INSERT INTO public.non_conforming_tag_labels (label, sort_order) VALUES
  ('No ATM', 10), ('No ID', 20), ('Expired License', 30),
  ('Expired Medical', 40), ('Lacking 1 Set Uniform', 50),
  ('High Blood', 60), ('Overweight', 70),
  ('Expired 201 Files (NBI)', 80),
  ('Expired 201 Files (Police Clearance)', 90),
  ('Expired 201 Files (Brgy. Clearance)', 100),
  ('No Medical', 110), ('No License (TRT)', 120), ('No License (CSA)', 130),
  ('Expired 201 (NBI, Police & Brgy)', 140), ('Mismatch', 150),
  ('Orals', 160), ('No Diploma', 170),
  ('Key Pad / Cannot Install Viber', 180),
  ('No PPE', 190), ('Reapply - Undesirable', 200);

-- =========================================================================
-- 2. Main: non_conforming_tags
-- =========================================================================
CREATE TABLE public.non_conforming_tags (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id                 uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  label_id                    uuid NOT NULL REFERENCES public.non_conforming_tag_labels(id),
  target_date                 date,
  action_taken                text,
  person_responsible          text,
  remarks                     text,
  blocks_assignment_orders    boolean NOT NULL DEFAULT false,
  tag_date                    date NOT NULL DEFAULT current_date,
  tagged_by                   uuid NOT NULL REFERENCES auth.users(id),
  resolved_at                 timestamptz,
  resolved_by                 uuid REFERENCES auth.users(id),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_nct_employee_active
  ON public.non_conforming_tags (employee_id)
  WHERE resolved_at IS NULL;

CREATE INDEX idx_nct_blocking_active
  ON public.non_conforming_tags (employee_id)
  WHERE resolved_at IS NULL AND blocks_assignment_orders = true;

ALTER TABLE public.non_conforming_tags ENABLE ROW LEVEL SECURITY;
CREATE POLICY "nct: authenticated read"
  ON public.non_conforming_tags FOR SELECT TO authenticated USING (true);
CREATE POLICY "nct: admin write"
  ON public.non_conforming_tags FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

CREATE OR REPLACE FUNCTION public.touch_non_conforming_tags_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_nct_touch_updated_at
  BEFORE UPDATE ON public.non_conforming_tags
  FOR EACH ROW EXECUTE FUNCTION public.touch_non_conforming_tags_updated_at();

-- =========================================================================
-- 3. Helper: has_blocking_tag(p_employee_id) for assignment-order enforcement
-- =========================================================================
CREATE OR REPLACE FUNCTION public.has_blocking_tag(p_employee_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.non_conforming_tags
     WHERE employee_id = p_employee_id
       AND blocks_assignment_orders = true
       AND resolved_at IS NULL
  );
$$;
GRANT EXECUTE ON FUNCTION public.has_blocking_tag(uuid) TO authenticated;

-- =========================================================================
-- 4. Audit log: non_conforming_tag_audits + trigger
-- =========================================================================
CREATE TABLE public.non_conforming_tag_audits (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tag_id        uuid NOT NULL REFERENCES public.non_conforming_tags(id) ON DELETE CASCADE,
  action        text NOT NULL CHECK (action IN ('create','update','resolve','reopen','delete')),
  changed_by    uuid REFERENCES auth.users(id),
  changed_at    timestamptz NOT NULL DEFAULT now(),
  before_data   jsonb,
  after_data    jsonb
);

CREATE INDEX idx_nct_audits_tag ON public.non_conforming_tag_audits (tag_id, changed_at DESC);

ALTER TABLE public.non_conforming_tag_audits ENABLE ROW LEVEL SECURITY;
CREATE POLICY "ncta: authenticated read"
  ON public.non_conforming_tag_audits FOR SELECT TO authenticated USING (true);
-- No write policy — only the trigger writes (SECURITY DEFINER).

CREATE OR REPLACE FUNCTION public.log_non_conforming_tag_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_action text;
  v_actor  uuid := auth.uid();
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_action := 'create';
    INSERT INTO public.non_conforming_tag_audits (tag_id, action, changed_by, after_data)
      VALUES (NEW.id, v_action, COALESCE(NEW.tagged_by, v_actor), to_jsonb(NEW));
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.resolved_at IS NULL AND NEW.resolved_at IS NOT NULL THEN
      v_action := 'resolve';
    ELSIF OLD.resolved_at IS NOT NULL AND NEW.resolved_at IS NULL THEN
      v_action := 'reopen';
    ELSE
      v_action := 'update';
    END IF;
    INSERT INTO public.non_conforming_tag_audits (tag_id, action, changed_by, before_data, after_data)
      VALUES (NEW.id, v_action, COALESCE(NEW.resolved_by, v_actor), to_jsonb(OLD), to_jsonb(NEW));
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_action := 'delete';
    INSERT INTO public.non_conforming_tag_audits (tag_id, action, changed_by, before_data)
      VALUES (OLD.id, v_action, v_actor, to_jsonb(OLD));
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_non_conforming_tag_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.non_conforming_tags
  FOR EACH ROW EXECUTE FUNCTION public.log_non_conforming_tag_audit();
