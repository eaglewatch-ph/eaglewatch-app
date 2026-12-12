-- Admin-editable signatory list rendered on every Promotion Order
-- (HTML preview + PDF download). Previously hardcoded in two files —
-- now data-driven so personnel changes don't require code edits.
-- Seeded with the current 5 signatories.

CREATE TABLE IF NOT EXISTS public.promotion_order_signatories (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  role_label    text        NOT NULL,    -- "Prepared By", "Recommended By", etc.
  name          text        NOT NULL,
  title         text        NOT NULL,    -- "Deployment Manager", "President", ...
  sort_order    int         NOT NULL DEFAULT 0,
  active        boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid
);

CREATE INDEX IF NOT EXISTS idx_promotion_order_signatories_order
  ON public.promotion_order_signatories (sort_order, created_at)
  WHERE active = true;

ALTER TABLE public.promotion_order_signatories ENABLE ROW LEVEL SECURITY;

CREATE POLICY "po_signatories: authenticated read"
  ON public.promotion_order_signatories FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "po_signatories: admin write"
  ON public.promotion_order_signatories FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Seed: the 5 signatories from the original Ayala North Exchange sample.
-- The names were removed from this seed on 2026-10-12 for privacy (blank on
-- purpose); production keeps the real names in its database.
INSERT INTO public.promotion_order_signatories (role_label, name, title, sort_order)
VALUES
  ('Prepared By',    '',   'Deployment Manager',   10),
  ('Recommended By', '',   'Operations Manager',   20),
  ('Noted By',       '',   'Accounting Manager',   30),
  ('Approved By',    '',   'Comptroller',          40),
  ('Approved By',    '',   'President',            50);
