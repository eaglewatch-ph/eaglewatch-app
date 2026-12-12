-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- ================================================================
-- Migration 000: bootstrap out-of-band tables
--
-- These six tables exist on the live EWI database but were created
-- out-of-band (Supabase dashboard SQL editor) in the project's early
-- days, before migration discipline — so no migration file creates
-- them. Later migrations (018, 025, the 2026-05-09 perf sweep, etc.)
-- reference / index / add policies to them, which is fine on live but
-- breaks a clean `supabase db reset` from zero.
--
-- This file recreates them with their CURRENT live column shape so the
-- migration chain can replay into a fresh local / CI database. It runs
-- first (the `000` prefix sorts before `001_foundation.sql`).
--
-- Intentional simplifications vs live (this DB only ever backs the e2e
-- suite — it is never prod):
--   * NO foreign-key constraints (the referenced tables are created by
--     later migrations; omitting FKs avoids ordering hell, and the test
--     fixtures don't depend on FK enforcement).
--   * RLS left disabled here. Later migrations that ENABLE RLS + add
--     policies (branch_guard_slots, guard_slot_history) still apply on
--     top; the rest stay open, which is what a service-role-seeded test
--     DB wants.
--
-- Column definitions captured from EWI live (information_schema) on
-- 2026-06-04. Uses CREATE TABLE IF NOT EXISTS so it is a no-op should a
-- future migration ever take ownership of one of these tables.
-- ================================================================

-- Disable SQL-function body validation for the whole replay. Several
-- migrations create LANGUAGE sql functions whose bodies reference tables
-- created by LATER-timestamped migrations (e.g. get_orphan_storage_paths
-- @ 20260518010001 reads public.guard_requests, created later). On live
-- these were applied out of filename order / with body-checking off, so it
-- never mattered; a clean in-order replay otherwise fails at CREATE FUNCTION.
-- ALTER DATABASE makes it the default for every subsequent migration
-- session; the plain SET covers the current one. Test DB only — never prod.
ALTER DATABASE postgres SET check_function_bodies = off;
SET check_function_bodies = off;

CREATE TABLE IF NOT EXISTS public.idof_entries (
  id                uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  detachment_id     uuid NOT NULL,
  post_assignment   text NOT NULL DEFAULT 'General'::text,
  request_type      text NOT NULL,
  shift             text NOT NULL,
  post_type         text NOT NULL DEFAULT 'permanent'::text,
  request_date      date,
  start_date        date NOT NULL DEFAULT CURRENT_DATE,
  end_date          date,
  hours_per_day     numeric NOT NULL DEFAULT 12.00,
  idof_number       text,
  idof_type         text,
  mon_count         integer NOT NULL DEFAULT 0,
  tue_count         integer NOT NULL DEFAULT 0,
  wed_count         integer NOT NULL DEFAULT 0,
  thu_count         integer NOT NULL DEFAULT 0,
  fri_count         integer NOT NULL DEFAULT 0,
  sat_count         integer NOT NULL DEFAULT 0,
  sun_count         integer NOT NULL DEFAULT 0,
  attachment_url    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  holiday_count     integer,
  flag_missing_data_reason text,
  mon_ds_count      integer NOT NULL DEFAULT 0,
  tue_ds_count      integer NOT NULL DEFAULT 0,
  wed_ds_count      integer NOT NULL DEFAULT 0,
  thu_ds_count      integer NOT NULL DEFAULT 0,
  fri_ds_count      integer NOT NULL DEFAULT 0,
  sat_ds_count      integer NOT NULL DEFAULT 0,
  sun_ds_count      integer NOT NULL DEFAULT 0,
  mon_ns_count      integer NOT NULL DEFAULT 0,
  tue_ns_count      integer NOT NULL DEFAULT 0,
  wed_ns_count      integer NOT NULL DEFAULT 0,
  thu_ns_count      integer NOT NULL DEFAULT 0,
  fri_ns_count      integer NOT NULL DEFAULT 0,
  sat_ns_count      integer NOT NULL DEFAULT 0,
  sun_ns_count      integer NOT NULL DEFAULT 0,
  remarks           text,
  photo_urls        text[] NOT NULL DEFAULT '{}'::text[]
  -- NOTE: updated_at intentionally omitted — migration
  -- 20260520030100_idof_entries_updated_at adds it (no IF NOT EXISTS),
  -- so creating it here would collide on a clean replay.
);

CREATE TABLE IF NOT EXISTS public.payroll_periods (
  id                  uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  period_code         text NOT NULL,
  start_date          date NOT NULL,
  end_date            date NOT NULL,
  dmc_submission_date date,
  payroll_release_date date,
  batch_id            uuid NOT NULL,
  status              text NOT NULL DEFAULT 'open'::text,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.branch_guard_slots (
  id            uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  detachment_id uuid NOT NULL,
  slot_number   integer NOT NULL,
  guard_name    text,
  guard_phone   text,
  employee_id   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.guard_slot_history (
  id              uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  detachment_id   uuid NOT NULL,
  slot_number     integer NOT NULL,
  action          text NOT NULL,
  old_employee_id uuid,
  old_guard_name  text,
  old_guard_phone text,
  new_employee_id uuid,
  new_guard_name  text,
  new_guard_phone text,
  changed_by      uuid,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  notes           text
);

CREATE TABLE IF NOT EXISTS public.notification_settings (
  id         uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  type       text NOT NULL,
  emails     text NOT NULL DEFAULT ''::text,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.temp_out_guards (
  id            uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  detachment_id uuid,
  guard_name    text NOT NULL,
  guard_phone   text,
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  start_date    date,
  end_date      date
);

-- PostgREST exposure + service-role full access (matches the new-table
-- GRANT template every other migration in this repo carries).
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.idof_entries,
  public.payroll_periods,
  public.branch_guard_slots,
  public.guard_slot_history,
  public.notification_settings,
  public.temp_out_guards
  TO authenticated;
GRANT ALL ON
  public.idof_entries,
  public.payroll_periods,
  public.branch_guard_slots,
  public.guard_slot_history,
  public.notification_settings,
  public.temp_out_guards
  TO service_role;

-- ================================================================
-- Out-of-band FUNCTIONS
--
-- Seven functions exist on live but are created by no migration (same
-- early-out-of-band story as the tables above). Later migrations attach
-- TRIGGERS to some of them (e.g. trg_compute_inspection_score in
-- 20260508120000), which fails on a clean replay if the function is
-- absent. Definitions captured verbatim from EWI live (pg_get_functiondef)
-- on 2026-06-04.
--
-- `check_function_bodies = off` for this block so the two LANGUAGE sql
-- functions (uir_monthly_counts*) can be created here, before the tables
-- they query (guard_uirs) are created by later migrations. plpgsql bodies
-- are never validated at creation, so the rest are fine regardless.
--
-- NOTE: rls_auto_enable is an EVENT TRIGGER function on live that
-- auto-enables RLS on every newly-created table. We recreate the function
-- for fidelity but deliberately do NOT recreate the event trigger — on a
-- service-role-seeded test DB we want migration-created tables to stay
-- readable rather than get RLS slammed on without matching policies.
-- ================================================================
SET check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.compute_inspection_score()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  ratings numeric[];
  total   numeric := 0;
  cnt     int := 0;
  r       numeric;
BEGIN
  ratings := ARRAY[
    NEW.bearing_rating, NEW.uniform_appearance_rating,
    NEW.alertness_rating, NEW.politeness_rating,
    NEW.cellphone_compliance_rating, NEW.uir_rating,
    NEW.critical_incident_rating
  ];
  FOREACH r IN ARRAY ratings LOOP
    IF r IS NOT NULL THEN
      total := total + r;
      cnt   := cnt + 1;
    END IF;
  END LOOP;
  IF cnt > 0 THEN
    NEW.overall_score := ROUND((total / cnt)::numeric, 1);
  ELSE
    NEW.overall_score := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.merge_detachment(src uuid, dst uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF src = dst THEN RAISE EXCEPTION 'src and dst are equal'; END IF;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): drop conflicts first
  DELETE FROM branch_guard_slots WHERE detachment_id = src
    AND slot_number IN (SELECT slot_number FROM branch_guard_slots WHERE detachment_id = dst);
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;
  -- detachment_supervisors has UNIQUE(detachment_id, employee_id): drop conflicts first
  DELETE FROM detachment_supervisors WHERE detachment_id = src
    AND employee_id IN (SELECT employee_id FROM detachment_supervisors WHERE detachment_id = dst);
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src;
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_mounting_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_det      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  DELETE FROM detachments WHERE id = src;
END $function$;

CREATE OR REPLACE FUNCTION public.rls_auto_enable()
 RETURNS event_trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_incident_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr text;
  n   int;
BEGIN
  yr := TO_CHAR(NEW.incident_date, 'YYYY');
  SELECT COALESCE(MAX(CAST(SPLIT_PART(incident_ref, '-', 3) AS int)), 0) + 1
    INTO n
    FROM sa_critical_incidents
   WHERE incident_ref LIKE 'INC-' || yr || '-%';
  NEW.incident_ref := 'INC-' || yr || '-' || LPAD(n::text, 3, '0');
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_inspection_ref()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  yr   text;
  seq  int;
BEGIN
  IF NEW.inspection_ref IS NOT NULL THEN
    RETURN NEW;
  END IF;
  yr := to_char(NOW() AT TIME ZONE 'Asia/Manila', 'YYYY');
  SELECT COALESCE(MAX(
    CAST(NULLIF(split_part(inspection_ref, '-', 3), '') AS int)
  ), 0) + 1
  INTO seq
  FROM sa_inspections_sp
  WHERE inspection_ref LIKE 'INS-' || yr || '-%';
  NEW.inspection_ref := 'INS-' || yr || '-' || LPAD(seq::text, 3, '0');
  RETURN NEW;
END;
$function$;

-- get_employee_status_counts is created for real at 20260604142000, but
-- advisor_function_hardening (20260601140000) ALTERs + REVOKE/GRANTs it 3
-- days earlier (forward reference — on live, applied out of filename order).
-- Create it here so the hardening migration finds it; 20260604142000 then
-- CREATE OR REPLACEs it (idempotent).
CREATE OR REPLACE FUNCTION public.get_employee_status_counts()
returns table(status text, total bigint, non_confirming bigint)
language plpgsql stable security definer set search_path to 'public','extensions','pg_temp'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return query
  select e.status::text, count(*)::bigint, count(*) filter (where e.is_non_confirming)::bigint
  from public.employees e group by e.status;
end;
$function$;

CREATE OR REPLACE FUNCTION public.uir_monthly_counts(p_store_ids uuid[], p_start timestamp with time zone, p_end timestamp with time zone)
 RETURNS TABLE(month date, review_status text, cnt bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT date_trunc('month', g.created_at)::date AS month,
         g.review_status,
         count(*)::bigint AS cnt
  FROM public.guard_uirs g
  WHERE g.created_at >= p_start
    AND g.created_at <  p_end
    AND (p_store_ids IS NULL OR g.store_id = ANY(p_store_ids))
  GROUP BY 1, 2
  ORDER BY 1, 2;
$function$;

CREATE OR REPLACE FUNCTION public.uir_monthly_counts_by_risk(p_store_ids uuid[], p_start timestamp with time zone, p_end timestamp with time zone)
 RETURNS TABLE(month date, risk_category text, cnt bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  SELECT date_trunc('month', g.created_at)::date AS month,
         COALESCE(g.risk_category, 'unknown') AS risk_category,
         count(*)::bigint AS cnt
  FROM public.guard_uirs g
  WHERE g.created_at >= p_start
    AND g.created_at <  p_end
    AND (p_store_ids IS NULL OR g.store_id = ANY(p_store_ids))
  GROUP BY 1, 2
  ORDER BY 1, 2;
$function$;
-- check_function_bodies intentionally left OFF (see ALTER DATABASE at top).

-- ================================================================
-- Out-of-band STORAGE: the public `photos` bucket.
--
-- Like the tables/functions above, the `photos` bucket and its RLS policies
-- were created out-of-band on the live DB (Supabase dashboard) — no migration
-- ever created them, so a from-zero replay (db reset / CI) lacks them and any
-- photo upload (guard-request letter/ticket, sound-off photos, etc.) fails
-- with "Bucket not found". Re-create it here so the local/CI stack matches
-- prod. Public bucket (getPublicUrl), bucket-wide authenticated INSERT — the
-- behavior lib/storage/upload-photo.ts documents. Idempotent + no-op on prod.
-- NOTE: no is_active_user() here — this 000 migration runs before that helper
-- is defined (RLS#1, dated 20260604).
INSERT INTO storage.buckets (id, name, public)
VALUES ('photos', 'photos', true)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS photos_authenticated_insert ON storage.objects;
CREATE POLICY photos_authenticated_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'photos');

DROP POLICY IF EXISTS photos_public_select ON storage.objects;
CREATE POLICY photos_public_select ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'photos');
