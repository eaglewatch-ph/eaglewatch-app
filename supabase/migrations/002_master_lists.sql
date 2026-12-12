-- ============================================================
-- 002_master_lists.sql
-- Master list tables for Eaglewatch
-- Apply in Supabase Dashboard → SQL Editor
-- ============================================================

-- -------------------------------------------------------
-- clients
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.clients (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
CREATE POLICY "clients: authenticated read"  ON public.clients FOR SELECT TO authenticated USING (true);
CREATE POLICY "clients: admin write"         ON public.clients FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- store_types
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.store_types (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL,
  client_id  uuid        REFERENCES public.clients(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.store_types ENABLE ROW LEVEL SECURITY;
CREATE POLICY "store_types: authenticated read" ON public.store_types FOR SELECT TO authenticated USING (true);
CREATE POLICY "store_types: admin write"        ON public.store_types FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- batches (payroll periods)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.batches (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_number   integer     NOT NULL UNIQUE,
  period_number  text        NOT NULL,  -- MMYY e.g. "0126"
  cutoff_start   date        NOT NULL,
  cutoff_end     date        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY "batches: authenticated read" ON public.batches FOR SELECT TO authenticated USING (true);
CREATE POLICY "batches: admin write"        ON public.batches FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Seed current active periods as of 2026-04-14
-- Period code format: MMYY where MM = period number (01-24), YY = 2-digit year
INSERT INTO public.batches (batch_number, period_number, cutoff_start, cutoff_end) VALUES
  (1,  '0726', '2026-04-01', '2026-04-15'),
  (2,  '0726', '2026-04-01', '2026-04-15'),
  (3,  '0726', '2026-04-03', '2026-04-17'),
  (4,  '0726', '2026-04-04', '2026-04-18'),
  (5,  '0726', '2026-04-05', '2026-04-19'),
  (6,  '0726', '2026-04-06', '2026-04-20'),
  (7,  '0826', '2026-04-07', '2026-04-21'),
  (8,  '0826', '2026-04-08', '2026-04-22'),
  (9,  '0826', '2026-04-09', '2026-04-23'),
  (10, '0826', '2026-04-10', '2026-04-24'),
  (11, '0826', '2026-04-11', '2026-04-25'),
  (12, '0826', '2026-04-12', '2026-04-26'),
  (13, '0826', '2026-04-13', '2026-04-27'),
  (14, '0826', '2026-04-14', '2026-04-28'),
  (15, '0726', '2026-03-30', '2026-04-14')
ON CONFLICT (batch_number) DO NOTHING;

-- -------------------------------------------------------
-- detachments
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.detachments (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  status      text        NOT NULL DEFAULT 'operational'
                          CHECK (status IN ('operational','single_post','sub_detachment')),
  region      text,
  area        text        NOT NULL,
  client_id   uuid        REFERENCES public.clients(id) ON DELETE SET NULL,
  batch_id    uuid        REFERENCES public.batches(id) ON DELETE SET NULL,

  -- current counts
  ds_count        integer NOT NULL DEFAULT 0,
  ns_count        integer NOT NULL DEFAULT 0,
  out_count       integer NOT NULL DEFAULT 0,
  augment_count   integer NOT NULL DEFAULT 0,
  reliever_ratio  text    NOT NULL DEFAULT '5:1'
                          CHECK (reliever_ratio IN ('4:1','5:1','6:1')),

  -- weekly authorized maximums — Day Shift (DS)
  auth_ds_mon integer NOT NULL DEFAULT 0,
  auth_ds_tue integer NOT NULL DEFAULT 0,
  auth_ds_wed integer NOT NULL DEFAULT 0,
  auth_ds_thu integer NOT NULL DEFAULT 0,
  auth_ds_fri integer NOT NULL DEFAULT 0,
  auth_ds_sat integer NOT NULL DEFAULT 0,
  auth_ds_sun integer NOT NULL DEFAULT 0,

  -- weekly authorized maximums — Night Shift (NS)
  auth_ns_mon integer NOT NULL DEFAULT 0,
  auth_ns_tue integer NOT NULL DEFAULT 0,
  auth_ns_wed integer NOT NULL DEFAULT 0,
  auth_ns_thu integer NOT NULL DEFAULT 0,
  auth_ns_fri integer NOT NULL DEFAULT 0,
  auth_ns_sat integer NOT NULL DEFAULT 0,
  auth_ns_sun integer NOT NULL DEFAULT 0,

  -- weekly reductions — DS
  red_ds_mon integer NOT NULL DEFAULT 0,
  red_ds_tue integer NOT NULL DEFAULT 0,
  red_ds_wed integer NOT NULL DEFAULT 0,
  red_ds_thu integer NOT NULL DEFAULT 0,
  red_ds_fri integer NOT NULL DEFAULT 0,
  red_ds_sat integer NOT NULL DEFAULT 0,
  red_ds_sun integer NOT NULL DEFAULT 0,

  -- weekly reductions — NS
  red_ns_mon integer NOT NULL DEFAULT 0,
  red_ns_tue integer NOT NULL DEFAULT 0,
  red_ns_wed integer NOT NULL DEFAULT 0,
  red_ns_thu integer NOT NULL DEFAULT 0,
  red_ns_fri integer NOT NULL DEFAULT 0,
  red_ns_sat integer NOT NULL DEFAULT 0,
  red_ns_sun integer NOT NULL DEFAULT 0,

  -- guard requirements
  height_req      text,
  education_req   text,
  uniform_type    text,
  iot_required    boolean NOT NULL DEFAULT false,
  additional_req  text,

  -- deployment
  primary_contact           text,
  ojt_days                  integer,
  final_interview_done      boolean  NOT NULL DEFAULT false,
  client_email_recipients   text[]   NOT NULL DEFAULT '{}',
  remarks                   text,

  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "detachments: authenticated read" ON public.detachments FOR SELECT TO authenticated USING (true);
CREATE POLICY "detachments: admin write"        ON public.detachments FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- stores (single post stores)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stores (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text        NOT NULL,
  area            text        NOT NULL,
  client_id       uuid        REFERENCES public.clients(id) ON DELETE SET NULL,
  store_type_id   uuid        REFERENCES public.store_types(id) ON DELETE SET NULL,
  detachment_id   uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  batch_id        uuid        REFERENCES public.batches(id) ON DELETE SET NULL,

  ds_count        integer NOT NULL DEFAULT 0,
  ns_count        integer NOT NULL DEFAULT 0,
  augment_count   integer NOT NULL DEFAULT 0,

  -- weekly authorized maximums — DS
  auth_ds_mon integer NOT NULL DEFAULT 0,
  auth_ds_tue integer NOT NULL DEFAULT 0,
  auth_ds_wed integer NOT NULL DEFAULT 0,
  auth_ds_thu integer NOT NULL DEFAULT 0,
  auth_ds_fri integer NOT NULL DEFAULT 0,
  auth_ds_sat integer NOT NULL DEFAULT 0,
  auth_ds_sun integer NOT NULL DEFAULT 0,

  -- weekly authorized maximums — NS
  auth_ns_mon integer NOT NULL DEFAULT 0,
  auth_ns_tue integer NOT NULL DEFAULT 0,
  auth_ns_wed integer NOT NULL DEFAULT 0,
  auth_ns_thu integer NOT NULL DEFAULT 0,
  auth_ns_fri integer NOT NULL DEFAULT 0,
  auth_ns_sat integer NOT NULL DEFAULT 0,
  auth_ns_sun integer NOT NULL DEFAULT 0,

  status                    text    NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active','inactive')),
  client_email_recipients   text[]  NOT NULL DEFAULT '{}',
  remarks                   text,
  created_at                timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
CREATE POLICY "stores: authenticated read" ON public.stores FOR SELECT TO authenticated USING (true);
CREATE POLICY "stores: admin write"        ON public.stores FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- supervisors
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.supervisors (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  detachment_id   uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  gss_number      text,
  full_name       text        NOT NULL,
  position        text,
  license_task_number   text,
  license_expiry_date   date,
  training_01b6_batch       text,
  training_01b6_win_batch   text,
  training_01b6_jgss_batch  text,
  training_bsoc_batch       text,
  training_cut_batch        text,
  date_changed_order        date,
  probation_order_date      date,
  interview_date            date,
  supervisor_training_date  date,
  remarks   text,
  rate      numeric(10,2),
  status    text    NOT NULL DEFAULT 'active'
            CHECK (status IN ('active','inactive')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.supervisors ENABLE ROW LEVEL SECURITY;
CREATE POLICY "supervisors: authenticated read" ON public.supervisors FOR SELECT TO authenticated USING (true);
CREATE POLICY "supervisors: admin write"        ON public.supervisors FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- security_assistants
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.security_assistants (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  full_name        text        NOT NULL,
  area             text        NOT NULL,
  google_form_name text,   -- exact name as it appears in 7th Day Duty Google Form dropdown
  status           text    NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','inactive')),
  created_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.security_assistants ENABLE ROW LEVEL SECURITY;
CREATE POLICY "security_assistants: authenticated read" ON public.security_assistants FOR SELECT TO authenticated USING (true);
CREATE POLICY "security_assistants: admin write"        ON public.security_assistants FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- sa_store_assignments  (many SAs ↔ many stores)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sa_store_assignments (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id      uuid        NOT NULL REFERENCES public.security_assistants(id) ON DELETE CASCADE,
  store_id   uuid        NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(sa_id, store_id)
);
ALTER TABLE public.sa_store_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sa_assignments: authenticated read" ON public.sa_store_assignments FOR SELECT TO authenticated USING (true);
CREATE POLICY "sa_assignments: admin write"        ON public.sa_store_assignments FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- guards
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guards (
  id              uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid    REFERENCES auth.users(id) ON DELETE SET NULL,
  full_name       text    NOT NULL,
  gss_number      text,
  store_id        uuid    REFERENCES public.stores(id) ON DELETE SET NULL,
  detachment_id   uuid    REFERENCES public.detachments(id) ON DELETE SET NULL,
  position        text,
  shift           text    CHECK (shift IN ('DS','NS')),
  contact_number  text,
  status          text    NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active','absent','leave','reliever','day_off','on_hold')),
  created_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.guards ENABLE ROW LEVEL SECURITY;
CREATE POLICY "guards: authenticated read" ON public.guards FOR SELECT TO authenticated USING (true);
CREATE POLICY "guards: admin write"        ON public.guards FOR ALL    TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- app_settings  (key/value store for SMS, Viber config)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.app_settings (
  key        text        PRIMARY KEY,
  value      text        NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "app_settings: admin only" ON public.app_settings FOR ALL TO authenticated
  USING   ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

INSERT INTO public.app_settings (key, value) VALUES
  ('sms_enabled',              'false'),
  ('sms_api_key',              ''),
  ('sms_sender_name',          'EAGLEWATCH'),
  ('sms_seventh_day_recipient','09000004673'),
  ('viber_enabled',            'false'),
  ('viber_bot_token',          ''),
  ('viber_seventh_day_group_id','')
ON CONFLICT (key) DO NOTHING;
