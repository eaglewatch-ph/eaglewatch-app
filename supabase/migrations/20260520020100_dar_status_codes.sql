-- 20260520_020100_dar_status_codes.sql
-- Reference table of DAR cell status codes. Drives label, color,
-- and whether the cell counts toward present/MD-BDO calculations.

CREATE TABLE public.dar_status_codes (
  code              text PRIMARY KEY,
  label             text NOT NULL,
  counts_as_present boolean NOT NULL DEFAULT false,
  counts_for_md_bdo boolean NOT NULL DEFAULT false,
  display_color     text NOT NULL,            -- tailwind class root, e.g. "emerald"
  ordinal           int  NOT NULL DEFAULT 0
);

ALTER TABLE public.dar_status_codes ENABLE ROW LEVEL SECURITY;

CREATE POLICY dar_status_codes_read_all
  ON public.dar_status_codes FOR SELECT TO authenticated USING (true);

CREATE POLICY dar_status_codes_admin_write
  ON public.dar_status_codes FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT ON public.dar_status_codes TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.dar_status_codes TO authenticated;

INSERT INTO public.dar_status_codes (code, label, counts_as_present, counts_for_md_bdo, display_color, ordinal) VALUES
  ('present',  'Present',                  true,  true,  'emerald', 10),
  ('day_off',  'Day Off',                  false, true,  'slate',   20),
  ('AUGMENT',  'Augmentation',             true,  false, 'sky',     30),
  ('BORROWED', 'Borrowed (covering)',      true,  false, 'sky',     40),
  ('VL',       'Vacation Leave',           false, false, 'amber',   50),
  ('EL',       'Emergency Leave',          false, false, 'amber',   60),
  ('SL',       'Sick Leave',               false, false, 'amber',   70),
  ('PL',       'Paternity/Maternity Lv.',  false, false, 'amber',   80),
  ('ML',       'Mourning Leave',           false, false, 'amber',   90),
  ('TRN',      'Training',                 false, false, 'violet', 100),
  ('EDL',      'Educational Leave',        false, false, 'violet', 110),
  ('201L',     '201-file Leave',           false, false, 'violet', 120),
  ('AWOL',     'AWOL',                     false, false, 'rose',   130),
  ('SUSP',     'Suspended',                false, false, 'rose',   140),
  ('UI',       'Under Investigation',      false, false, 'rose',   150),
  ('RTB',      'Returned to Bench',        false, false, 'zinc',   160);
