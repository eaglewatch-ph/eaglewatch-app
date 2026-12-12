-- 20260521000100_allowance_tiers.sql
-- Versioned tier schedule. Each version is a snapshot of (threshold, amount,
-- per_guard_addl) rows valid from `effective_from` until `effective_to`
-- (NULL = current). Allowance Standard reads against the version active
-- on the as-of date being queried.

CREATE TABLE public.allowance_tiers (
  version         int  NOT NULL,
  effective_from  date NOT NULL,
  effective_to    date NULL,
  threshold       int  NOT NULL,
  amount          numeric NOT NULL,
  per_guard_addl  numeric NOT NULL DEFAULT 100,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES auth.users(id),
  PRIMARY KEY (version, threshold)
);

-- Index for the "active version on date X" lookup
CREATE INDEX idx_allowance_tiers_date_range
  ON public.allowance_tiers (effective_from, effective_to);

-- RLS: authenticated read, admin write
ALTER TABLE public.allowance_tiers ENABLE ROW LEVEL SECURITY;

CREATE POLICY "allowance_tiers: authenticated read"
  ON public.allowance_tiers FOR SELECT TO authenticated USING (true);

CREATE POLICY "allowance_tiers: admin write"
  ON public.allowance_tiers FOR ALL TO authenticated
  USING ((SELECT auth.jwt() ->> 'role') = 'admin')
  WITH CHECK ((SELECT auth.jwt() ->> 'role') = 'admin');

-- Only one open-ended version at a time
CREATE UNIQUE INDEX uniq_allowance_tiers_open_version
  ON public.allowance_tiers (version) WHERE effective_to IS NULL;
