-- Applicants line, database part. Applicants sign up on their own phone and get a number for the day; Human Resources calls the numbers to
-- tables and records statuses and interview notes; a room screen shows who is called. All additive: nothing calls it until the pages ship.
--
-- SHAPE. Seven tables of records plus one settings row. No session writes any of them: every change goes through a SECURITY DEFINER function
-- under ONE advisory lock. Human Resources functions (EXECUTE authenticated) check the section rights; the public ones (EXECUTE service_role)
-- are run by the app server only. Expected refusals come back as {"result": "<code>"}; only missing rights raise (42501).
--
-- THE DAY ends at 23:55 Manila by the clock. Each writer reads the clock once, right after it gets the lock, and uses that instant for
-- everything it writes. From 23:55:00 nobody gets a number and no line changes.
--
-- EMERGENCY STOP, no migration and no data lost: UPDATE public.applicant_line_settings SET paused = true, rev = rev + 1;
-- (false starts again). Nobody gets a new number; calling, statuses and the nightly close keep working.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. can_view_admin_section: canViewSection(access, p_key) for the caller, with the admin tier inside
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The body of can_edit_admin_section (20270121130000) with the 'read' restriction in place of 'write'. NULL key: false.
CREATE OR REPLACE FUNCTION public.can_view_admin_section(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT COALESCE(
    p_key IS NOT NULL
    AND (SELECT public.is_active_user())
    AND (SELECT public.is_admin_tier())
    AND EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = p_key AND r.restricted_action IN ('all', 'read'))
           )
         )
    ),
    false)
$fn$;
COMMENT ON FUNCTION public.can_view_admin_section(text) IS
  'Mirror of canViewSection(access, p_key) for the caller (auth.uid()), admin tier included: active, admin tier, and a super_admin / department_manager, else a classification with no all/read restriction on p_key. NULL key: false.';
REVOKE ALL ON FUNCTION public.can_view_admin_section(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_view_admin_section(text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. helpers that need no table (owner only)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The one clock of the line. Tests and the race script replace it.
CREATE OR REPLACE FUNCTION public._applicant_clock()
RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$ SELECT clock_timestamp() $fn$;
REVOKE ALL ON FUNCTION public._applicant_clock() FROM PUBLIC, anon, authenticated, service_role;

-- Every writer's first step: the one lock, THEN one clock reading. The caller passes the result on; nothing under it reads a clock again.
CREATE OR REPLACE FUNCTION public._applicant_begin()
RETURNS timestamptz LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('applicants_line', 0));
  RETURN public._applicant_clock();
END
$fn$;
REVOKE ALL ON FUNCTION public._applicant_begin() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._applicant_day(p_now timestamptz)
RETURNS date LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$ SELECT (p_now AT TIME ZONE 'Asia/Manila')::date $fn$;
REVOKE ALL ON FUNCTION public._applicant_day(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- A day is open while p_now < _applicant_cutoff(day).
CREATE OR REPLACE FUNCTION public._applicant_cutoff(p_day date)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$ SELECT (p_day + time '23:55') AT TIME ZONE 'Asia/Manila' $fn$;
REVOKE ALL ON FUNCTION public._applicant_cutoff(date) FROM PUBLIC, anon, authenticated, service_role;

-- A name as a matching key: decomposed, accents (the combining marks U+0300 to U+036F) dropped, lower-case letters and digits only.
CREATE OR REPLACE FUNCTION public._applicant_key(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT lower(regexp_replace(regexp_replace(normalize(p_text, NFKD), '[' || chr(768) || '-' || chr(879) || ']', '', 'g'), '[^[:alnum:]]', '', 'g'))
$fn$;
REVOKE ALL ON FUNCTION public._applicant_key(text) FROM PUBLIC, anon, authenticated, service_role;

-- The last ten digits of a Philippine mobile number, or NULL when they are not one.
CREATE OR REPLACE FUNCTION public._applicant_cell_key(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT CASE WHEN d.k ~ '^9[0-9]{9}$' THEN d.k END FROM (SELECT right(regexp_replace(p_text, '[^0-9]', '', 'g'), 10) AS k) d
$fn$;
REVOKE ALL ON FUNCTION public._applicant_cell_key(text) FROM PUBLIC, anon, authenticated, service_role;

-- p_len characters of p_alphabet, each from the random head of a fresh UUID.
CREATE OR REPLACE FUNCTION public._applicant_random(p_len int, p_alphabet text)
RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
  SELECT string_agg(substr(p_alphabet, 1 + (('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint % length(p_alphabet))::int, 1), '')
    FROM generate_series(1, p_len)
$fn$;
REVOKE ALL ON FUNCTION public._applicant_random(int, text) FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. tables
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Time columns have no default on purpose: a writer passes its one instant.
CREATE TABLE public.applicants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source          text NOT NULL CHECK (source IN ('walk_in', 'hr', 'website', 'available_posts')),
  first_name      text NOT NULL CHECK (char_length(first_name) BETWEEN 1 AND 60),
  last_name       text NOT NULL CHECK (char_length(last_name) BETWEEN 1 AND 60),
  name_key        text NOT NULL,
  cell            text,
  cell_key        text CHECK (cell_key ~ '^9[0-9]{9}$'),
  position        text NOT NULL CHECK (position IN ('security_guard', 'supervisor', 'security_assistant', 'office')),
  stage           text NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout')),
  stage_reason    text CHECK (char_length(stage_reason) <= 500),
  lacking         text[] NOT NULL DEFAULT '{}' CHECK (lacking <@ ARRAY['security_license', 'nbi_clearance', 'police_clearance', 'barangay_clearance',
                                                                     'drug_test', 'neuro_psych', 'medical_cert', 'chest_xray', 'training_sbr']::text[]),
  proposed_post   text CHECK (char_length(proposed_post) <= 200),
  last_visit_date date,
  -- goes up with every change to the person or their visits; every Human Resources write sends the value it saw
  rev             int NOT NULL DEFAULT 1,
  search_name     text GENERATED ALWAYS AS (lower(first_name || ' ' || last_name)) STORED,
  created_by      uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
CREATE UNIQUE INDEX applicants_name_cell_uq ON public.applicants (name_key, cell_key) WHERE cell_key IS NOT NULL;
CREATE INDEX applicants_name_key_idx ON public.applicants (name_key);
CREATE INDEX applicants_cell_key_idx ON public.applicants (cell_key);
CREATE INDEX applicants_stage_idx ON public.applicants (stage, last_visit_date DESC, id);

CREATE TABLE public.applicant_visits (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_id     uuid NOT NULL REFERENCES public.applicants (id) ON DELETE CASCADE,
  visit_date       date NOT NULL,
  number           int NOT NULL CHECK (number > 0),
  line_state       text NOT NULL DEFAULT 'waiting' CHECK (line_state IN ('waiting', 'called', 'with_interviewer', 'done', 'not_here', 'left')),
  table_no         smallint CHECK (table_no BETWEEN 1 AND 20),
  second_interview boolean NOT NULL DEFAULT false,
  came_back        boolean NOT NULL DEFAULT false,
  signed_up_at     timestamptz NOT NULL,
  called_at        timestamptz,
  started_at       timestamptz,
  finished_at      timestamptz,
  called_by        uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  stage_at_close   text,
  updated_at       timestamptz NOT NULL,
  UNIQUE (id, applicant_id),
  UNIQUE (visit_date, number),
  UNIQUE (applicant_id, visit_date),
  CHECK (line_state NOT IN ('called', 'with_interviewer') OR table_no IS NOT NULL)
);
CREATE UNIQUE INDEX applicant_visits_busy_table_uq ON public.applicant_visits (visit_date, table_no) WHERE line_state IN ('called', 'with_interviewer');

CREATE TABLE public.applicant_interviews (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  visit_id         uuid NOT NULL REFERENCES public.applicant_visits (id) ON DELETE CASCADE,
  interviewer_id   uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  training         text CHECK (char_length(training) <= 2000),
  impression       text CHECK (char_length(impression) <= 2000),
  top_subjects     text[] CHECK (cardinality(top_subjects) <= 3),
  recommendation   text CHECK (recommendation IN ('pass', 'complete_requirements', 'further_evaluation', 'fail')),
  uniform_complete boolean,
  rev              int NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  UNIQUE (visit_id, interviewer_id)
);

CREATE TABLE public.applicant_events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  applicant_id    uuid NOT NULL REFERENCES public.applicants (id) ON DELETE CASCADE,
  visit_id        uuid,
  kind            text NOT NULL CHECK (kind IN ('created', 'signed_up', 'stage', 'details')),
  from_stage      text CHECK (from_stage IN ('new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout')),
  to_stage        text CHECK (to_stage IN ('new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout')),
  reason          text,
  lacking         text[],
  proposed_post   text,
  consent_version text,
  -- NULL: a phone, the app, or a deleted account
  actor_id        uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  at              timestamptz NOT NULL,
  FOREIGN KEY (visit_id, applicant_id) REFERENCES public.applicant_visits (id, applicant_id) ON DELETE CASCADE,
  CHECK (kind NOT IN ('signed_up', 'details') OR (from_stage IS NULL AND to_stage IS NULL)),
  CHECK (kind = 'signed_up' OR consent_version IS NULL)
);
CREATE INDEX applicant_events_applicant_idx ON public.applicant_events (applicant_id, id);

-- One row per successful "add by HR", so that a retry gets the first answer.
CREATE TABLE public.applicant_hr_requests (
  request_id   uuid PRIMARY KEY,
  actor_id     uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  args_hash    text NOT NULL,
  applicant_id uuid NOT NULL REFERENCES public.applicants (id) ON DELETE CASCADE,
  visit_id     uuid NOT NULL REFERENCES public.applicant_visits (id) ON DELETE CASCADE,
  rev          int NOT NULL,
  at           timestamptz NOT NULL
);

-- A phone. visit_id = the last visit this phone gave a valid room code for.
CREATE TABLE public.applicant_sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  applicant_id     uuid NOT NULL REFERENCES public.applicants (id) ON DELETE CASCADE,
  visit_id         uuid REFERENCES public.applicant_visits (id) ON DELETE SET NULL,
  token_hash       text NOT NULL UNIQUE,
  typed_first_name text NOT NULL,
  created_at       timestamptz NOT NULL,
  last_used_at     timestamptz NOT NULL
);
CREATE INDEX applicant_sessions_applicant_idx ON public.applicant_sessions (applicant_id);

CREATE TABLE public.applicant_daily_counts (
  count_date date NOT NULL,
  stage      text NOT NULL CHECK (stage IN ('new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout')),
  seen_count int NOT NULL,
  open_count int NOT NULL,
  counted_at timestamptz NOT NULL,
  PRIMARY KEY (count_date, stage)
);

CREATE TABLE public.applicant_line_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  table_count smallint NOT NULL DEFAULT 9 CHECK (table_count BETWEEN 1 AND 20),
  screen_key  text,
  code_day    date,
  code        text,
  paused      boolean NOT NULL DEFAULT false,
  rev         int NOT NULL DEFAULT 1
);
INSERT INTO public.applicant_line_settings (id, screen_key)
VALUES (true, public._applicant_random(8, 'abcdefghjkmnpqrstuvwxyz23456789'))
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. rights on the tables: Human Resources reads; nobody signed in writes; phones, request keys and settings are closed
-- ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.applicants              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_visits        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_interviews    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_events        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_daily_counts  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_hr_requests   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_sessions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.applicant_line_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.applicants, public.applicant_visits, public.applicant_interviews, public.applicant_events, public.applicant_daily_counts,
  public.applicant_hr_requests, public.applicant_sessions, public.applicant_line_settings FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.applicants             TO authenticated;
GRANT SELECT ON TABLE public.applicant_visits       TO authenticated;
GRANT SELECT ON TABLE public.applicant_interviews   TO authenticated;
GRANT SELECT ON TABLE public.applicant_events       TO authenticated;
GRANT SELECT ON TABLE public.applicant_daily_counts TO authenticated;
GRANT ALL ON TABLE public.applicants             TO service_role;
GRANT ALL ON TABLE public.applicant_visits       TO service_role;
GRANT ALL ON TABLE public.applicant_interviews   TO service_role;
GRANT ALL ON TABLE public.applicant_events       TO service_role;
GRANT ALL ON TABLE public.applicant_daily_counts TO service_role;

-- table-grant-ok: applicant_sessions — phone token hashes; only the SECURITY DEFINER functions of this file touch it, no session holds any right
-- table-grant-ok: applicant_hr_requests — retry keys of "add by HR"; only that SECURITY DEFINER function touches it, no session holds any right
-- table-grant-ok: applicant_line_settings — room code and screen key; only the SECURITY DEFINER functions of this file touch it, no session holds any right
GRANT ALL ON TABLE public.applicant_sessions      TO service_role;
GRANT ALL ON TABLE public.applicant_hr_requests   TO service_role;
GRANT ALL ON TABLE public.applicant_line_settings TO service_role;

CREATE POLICY "applicants: hr read" ON public.applicants FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_view_admin_section('human-resources')));
CREATE POLICY "applicant_visits: hr read" ON public.applicant_visits FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_view_admin_section('human-resources')));
CREATE POLICY "applicant_interviews: hr read" ON public.applicant_interviews FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_view_admin_section('human-resources')));
CREATE POLICY "applicant_events: hr read" ON public.applicant_events FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_view_admin_section('human-resources')));
CREATE POLICY "applicant_daily_counts: hr read" ON public.applicant_daily_counts FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_view_admin_section('human-resources')));

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. helpers over the tables (owner only)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Today's room code, made on the first use of a Manila day and never equal to the one before it. The caller holds the lock.
CREATE OR REPLACE FUNCTION public._applicant_room_code(p_now timestamptz)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_day      date := public._applicant_day(p_now);
  v_code_day date;
  v_code     text;
  v_new      text;
BEGIN
  SELECT s.code_day, s.code INTO v_code_day, v_code FROM public.applicant_line_settings s WHERE s.id;
  IF v_code_day IS DISTINCT FROM v_day OR v_code IS NULL THEN
    LOOP
      v_new := public._applicant_random(4, '0123456789');
      EXIT WHEN v_new IS DISTINCT FROM v_code;
    END LOOP;
    UPDATE public.applicant_line_settings s SET code_day = v_day, code = v_new, rev = s.rev + 1 WHERE s.id;
    v_code := v_new;
  END IF;
  RETURN v_code;
END
$fn$;
REVOKE ALL ON FUNCTION public._applicant_room_code(timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Reading Human Resources. A class can be barred from reading but not from writing, and the write functions return data: both checks matter.
CREATE OR REPLACE FUNCTION public._applicant_require_view()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  IF NOT COALESCE(public.is_active_user() AND public.is_admin_tier() AND public.can_view_admin_section('human-resources'), false) THEN
    RAISE EXCEPTION 'Human Resources access required' USING ERRCODE = '42501';
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION public._applicant_require_view() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public._applicant_require_edit()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  PERFORM public._applicant_require_view();
  PERFORM public._gm_require('section:human-resources', NULL, NULL);
END
$fn$;
REVOKE ALL ON FUNCTION public._applicant_require_edit() FROM PUBLIC, anon, authenticated, service_role;

-- The person's number for the day of p_now: the one they hold, else the next one. A new visit after an earlier one turns
-- requirement_completion into returned, and marks a settled status (passed, endorsed, failed, backout) as come back. The caller holds the lock.
CREATE OR REPLACE FUNCTION public._applicant_take_number(p_applicant uuid, p_now timestamptz, OUT o_visit_id uuid, OUT o_number int)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_day   date := public._applicant_day(p_now);
  v_stage text;
  v_again boolean;
BEGIN
  SELECT v.id, v.number INTO o_visit_id, o_number FROM public.applicant_visits v WHERE v.applicant_id = p_applicant AND v.visit_date = v_day;
  IF FOUND THEN
    RETURN;
  END IF;
  SELECT a.stage INTO v_stage FROM public.applicants a WHERE a.id = p_applicant FOR UPDATE;
  v_again := EXISTS (SELECT 1 FROM public.applicant_visits v WHERE v.applicant_id = p_applicant AND v.visit_date < v_day);
  SELECT COALESCE(max(v.number), 0) + 1 INTO o_number FROM public.applicant_visits v WHERE v.visit_date = v_day;
  INSERT INTO public.applicant_visits (applicant_id, visit_date, number, came_back, signed_up_at, updated_at)
  VALUES (p_applicant, v_day, o_number, v_again AND v_stage IN ('passed', 'endorsed', 'failed', 'backout'), p_now, p_now)
  RETURNING id INTO o_visit_id;
  UPDATE public.applicants a
     SET stage = CASE WHEN v_again AND a.stage = 'requirement_completion' THEN 'returned' ELSE a.stage END,
         last_visit_date = v_day, rev = a.rev + 1, updated_at = p_now
   WHERE a.id = p_applicant;
  -- the lacking list stays: it is what Human Resources checks now that the person is back
  IF v_again AND v_stage = 'requirement_completion' THEN
    INSERT INTO public.applicant_events (applicant_id, visit_id, kind, from_stage, to_stage, actor_id, at)
    VALUES (p_applicant, o_visit_id, 'stage', 'requirement_completion', 'returned', (SELECT auth.uid()), p_now);
  END IF;
END
$fn$;
REVOKE ALL ON FUNCTION public._applicant_take_number(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. Human Resources functions (EXECUTE authenticated)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.applicant_add_by_hr(
  p_request_id uuid, p_existing uuid, p_first text, p_last text, p_cell text, p_position text, p_adult boolean, p_consent_version text,
  p_force_new boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_uid       uuid := (SELECT auth.uid());
  v_now       timestamptz;
  v_hash      text;
  v_prior     public.applicant_hr_requests;
  v_first     text := btrim(p_first);
  v_last      text := btrim(p_last);
  -- every kind of white space counts as blank, the no-break space too
  v_consent   text := regexp_replace(p_consent_version, '^[[:space:]' || chr(160) || ']+|[[:space:]' || chr(160) || ']+$', '', 'g');
  v_cell      text := NULLIF(btrim(p_cell), '');
  v_cell_key  text := public._applicant_cell_key(p_cell);
  v_name_key  text;
  v_force     boolean := COALESCE(p_force_new, false);
  v_matches   jsonb;
  v_exact     boolean;
  v_applicant uuid;
  v_visit     uuid;
  v_number    int;
  v_rev       int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  IF p_request_id IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;

  -- a retry gets the first answer, whatever the time or the paused switch say now
  v_hash := encode(sha256(convert_to(jsonb_build_array(p_existing, p_first, p_last, p_cell, p_position, p_adult, p_consent_version, v_force)::text, 'UTF8')), 'hex');
  SELECT * INTO v_prior FROM public.applicant_hr_requests r WHERE r.request_id = p_request_id;
  IF FOUND THEN
    IF v_prior.actor_id IS DISTINCT FROM v_uid OR v_prior.args_hash <> v_hash THEN
      RETURN jsonb_build_object('result', 'invalid');
    END IF;
    RETURN (SELECT jsonb_build_object('result', 'ok', 'applicant_id', v.applicant_id, 'visit_id', v.id, 'number', v.number, 'day', v.visit_date,
                     'rev', v_prior.rev)
              FROM public.applicant_visits v
             WHERE v.id = v_prior.visit_id);
  END IF;

  IF (SELECT s.paused FROM public.applicant_line_settings s WHERE s.id) OR v_now >= public._applicant_cutoff(public._applicant_day(v_now)) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF p_adult IS NOT TRUE OR COALESCE(v_consent, '') = ''
     OR COALESCE(p_position, '') NOT IN ('security_guard', 'supervisor', 'security_assistant', 'office')
     OR (p_existing IS NOT NULL AND v_force) THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF COALESCE(char_length(v_first), 0) NOT BETWEEN 1 AND 60 OR COALESCE(char_length(v_last), 0) NOT BETWEEN 1 AND 60
     OR public._applicant_key(v_first) = '' OR public._applicant_key(v_last) = '' THEN
    RETURN jsonb_build_object('result', 'bad_name');
  END IF;
  IF v_cell IS NOT NULL AND v_cell_key IS NULL THEN
    RETURN jsonb_build_object('result', 'bad_cell');
  END IF;
  v_name_key := public._applicant_key(v_first) || '|' || public._applicant_key(v_last);

  -- the matches: the same name with the same cell number, or with no cell number on either side
  IF p_existing IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.applicants a
                    WHERE a.id = p_existing AND a.name_key = v_name_key AND (v_cell_key IS NULL OR a.cell_key IS NULL OR a.cell_key = v_cell_key)) THEN
      RETURN jsonb_build_object('result', 'changed');
    END IF;
    v_applicant := p_existing;
  ELSE
    v_exact := EXISTS (SELECT 1 FROM public.applicants a WHERE a.name_key = v_name_key AND a.cell_key = v_cell_key);
    SELECT jsonb_agg(jsonb_build_object('id', m.id, 'name', m.first_name || ' ' || m.last_name, 'position', m.position, 'last_visit_date', m.last_visit_date)
                     ORDER BY m.exact DESC, m.last_visit_date DESC NULLS LAST, m.id)
      INTO v_matches
      FROM (SELECT a.id, a.first_name, a.last_name, a.position, a.last_visit_date, COALESCE(a.cell_key = v_cell_key, false) AS exact
              FROM public.applicants a
             WHERE a.name_key = v_name_key AND (v_cell_key IS NULL OR a.cell_key IS NULL OR a.cell_key = v_cell_key)
             ORDER BY exact DESC, a.last_visit_date DESC NULLS LAST, a.id
             LIMIT 5) m;
    IF v_matches IS NOT NULL AND (v_exact OR NOT v_force) THEN
      RETURN jsonb_build_object('result', 'exists', 'matches', v_matches, 'can_add_new', NOT v_exact);
    END IF;
    INSERT INTO public.applicants (source, first_name, last_name, name_key, cell, cell_key, position, created_by, created_at, updated_at)
    VALUES ('hr', v_first, v_last, v_name_key, '0' || v_cell_key, v_cell_key, p_position, v_uid, v_now, v_now)
    RETURNING id INTO v_applicant;
    INSERT INTO public.applicant_events (applicant_id, kind, to_stage, actor_id, at) VALUES (v_applicant, 'created', 'new', v_uid, v_now);
  END IF;

  SELECT t.o_visit_id, t.o_number INTO v_visit, v_number FROM public._applicant_take_number(v_applicant, v_now) t;
  INSERT INTO public.applicant_events (applicant_id, visit_id, kind, consent_version, actor_id, at)
  VALUES (v_applicant, v_visit, 'signed_up', v_consent, v_uid, v_now);
  SELECT a.rev INTO v_rev FROM public.applicants a WHERE a.id = v_applicant;
  INSERT INTO public.applicant_hr_requests (request_id, actor_id, args_hash, applicant_id, visit_id, rev, at)
  VALUES (p_request_id, v_uid, v_hash, v_applicant, v_visit, v_rev, v_now);
  RETURN jsonb_build_object('result', 'ok', 'applicant_id', v_applicant, 'visit_id', v_visit, 'number', v_number, 'day', public._applicant_day(v_now),
    'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_add_by_hr(uuid, uuid, text, text, text, text, boolean, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_add_by_hr(uuid, uuid, text, text, text, text, boolean, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_call_next(p_table int)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_day       date;
  v_busy      int;
  v_visit     uuid;
  v_number    int;
  v_applicant uuid;
  v_rev       int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  IF p_table IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF v_now >= public._applicant_cutoff(v_day) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF p_table < 1 OR p_table > (SELECT s.table_count FROM public.applicant_line_settings s WHERE s.id) THEN
    RETURN jsonb_build_object('result', 'bad_table');
  END IF;
  SELECT v.number INTO v_busy FROM public.applicant_visits v
   WHERE v.visit_date = v_day AND v.table_no = p_table AND v.line_state IN ('called', 'with_interviewer');
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'table_busy', 'number', v_busy);
  END IF;
  -- a second interview goes to another interviewer: skip the person at the table they last sat at
  SELECT v.id, v.number, v.applicant_id INTO v_visit, v_number, v_applicant FROM public.applicant_visits v
   WHERE v.visit_date = v_day AND v.line_state = 'waiting' AND NOT (v.second_interview AND v.table_no IS NOT DISTINCT FROM p_table)
   ORDER BY v.number
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'no_one_waiting', 'skipped_second_interview',
      (SELECT count(*) FROM public.applicant_visits v
        WHERE v.visit_date = v_day AND v.line_state = 'waiting' AND v.second_interview AND v.table_no IS NOT DISTINCT FROM p_table));
  END IF;
  UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now WHERE a.id = v_applicant RETURNING a.rev INTO v_rev;
  UPDATE public.applicant_visits v
     SET line_state = 'called', table_no = p_table, called_at = v_now, called_by = (SELECT auth.uid()), started_at = NULL, finished_at = NULL, updated_at = v_now
   WHERE v.id = v_visit;
  RETURN jsonb_build_object('result', 'ok', 'visit_id', v_visit, 'number', v_number, 'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_call_next(int) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_call_next(int) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_call_one(p_visit uuid, p_rev int, p_table int)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_day       date;
  v_applicant uuid;
  v_rev       int;
  v_visit     public.applicant_visits;
  v_busy      int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  SELECT v.applicant_id INTO v_applicant FROM public.applicant_visits v WHERE v.id = p_visit;
  IF v_applicant IS NULL OR p_rev IS NULL OR p_table IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  SELECT a.rev INTO v_rev FROM public.applicants a WHERE a.id = v_applicant FOR UPDATE;
  SELECT * INTO v_visit FROM public.applicant_visits v WHERE v.id = p_visit FOR UPDATE;
  IF v_now >= public._applicant_cutoff(v_day) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF v_visit.visit_date <> v_day THEN
    RETURN jsonb_build_object('result', 'not_today');
  END IF;
  IF p_table < 1 OR p_table > (SELECT s.table_count FROM public.applicant_line_settings s WHERE s.id) THEN
    RETURN jsonb_build_object('result', 'bad_table');
  END IF;
  IF v_rev <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  -- from the line, or "call again" at the table already called to
  IF NOT (v_visit.line_state IN ('waiting', 'not_here') OR (v_visit.line_state = 'called' AND v_visit.table_no = p_table)) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;
  SELECT v.number INTO v_busy FROM public.applicant_visits v
   WHERE v.visit_date = v_day AND v.table_no = p_table AND v.line_state IN ('called', 'with_interviewer') AND v.id <> p_visit;
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'table_busy', 'number', v_busy);
  END IF;
  UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now WHERE a.id = v_applicant RETURNING a.rev INTO v_rev;
  UPDATE public.applicant_visits v
     SET line_state = 'called', table_no = p_table, called_at = v_now, called_by = (SELECT auth.uid()), started_at = NULL, finished_at = NULL, updated_at = v_now
   WHERE v.id = p_visit;
  RETURN jsonb_build_object('result', 'ok', 'visit_id', p_visit, 'number', v_visit.number, 'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_call_one(uuid, int, int) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_call_one(uuid, int, int) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_line_move(p_visit uuid, p_rev int, p_to text, p_second_interview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_day       date;
  v_applicant uuid;
  v_rev       int;
  v_stage     text;
  v_visit     public.applicant_visits;
  v_second    boolean := COALESCE(p_second_interview, false);
  v_allowed   boolean;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  SELECT v.applicant_id INTO v_applicant FROM public.applicant_visits v WHERE v.id = p_visit;
  IF v_applicant IS NULL OR p_rev IS NULL
     OR COALESCE(p_to, '') NOT IN ('waiting', 'called', 'with_interviewer', 'done', 'not_here', 'left')
     OR (v_second AND p_to <> 'waiting') THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  SELECT a.rev, a.stage INTO v_rev, v_stage FROM public.applicants a WHERE a.id = v_applicant FOR UPDATE;
  SELECT * INTO v_visit FROM public.applicant_visits v WHERE v.id = p_visit FOR UPDATE;
  IF v_now >= public._applicant_cutoff(v_day) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF v_visit.visit_date <> v_day THEN
    RETURN jsonb_build_object('result', 'not_today');
  END IF;
  IF v_rev <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  v_allowed := CASE v_visit.line_state
    WHEN 'called' THEN p_to IN ('with_interviewer', 'not_here', 'waiting', 'done')
    WHEN 'with_interviewer' THEN p_to IN ('done', 'waiting')
    WHEN 'not_here' THEN p_to = 'waiting'
    WHEN 'done' THEN p_to = 'waiting' AND v_stage IN ('new', 'requirement_completion', 'returned', 'passed')
    ELSE false
  END;
  IF NOT v_allowed THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;
  UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now WHERE a.id = v_applicant RETURNING a.rev INTO v_rev;
  -- table_no is kept while waiting: it is what a second interview must not go back to
  UPDATE public.applicant_visits v
     SET line_state = p_to,
         second_interview = CASE WHEN p_to = 'waiting' THEN v_second ELSE v.second_interview END,
         started_at = CASE p_to WHEN 'with_interviewer' THEN v_now WHEN 'waiting' THEN NULL ELSE v.started_at END,
         finished_at = CASE p_to WHEN 'done' THEN v_now WHEN 'waiting' THEN NULL ELSE v.finished_at END,
         updated_at = v_now
   WHERE v.id = p_visit;
  RETURN jsonb_build_object('result', 'ok', 'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_move(uuid, int, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_move(uuid, int, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_set_stage(p_applicant uuid, p_rev int, p_to text, p_reason text, p_lacking text[], p_detachment uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now         timestamptz;
  v_day         date;
  v_a           public.applicants;
  -- every kind of white space counts as blank, the no-break space too
  v_reason      text := NULLIF(regexp_replace(p_reason, '^[[:space:]' || chr(160) || ']+|[[:space:]' || chr(160) || ']+$', '', 'g'), '');
  v_lacking     text[] := '{}';
  v_post        text;
  v_post_status text;
  v_visit       uuid;
  v_line        text;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  IF p_applicant IS NULL OR p_rev IS NULL
     OR COALESCE(p_to, '') NOT IN ('new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout')
     OR char_length(v_reason) > 500
     OR NOT (COALESCE(p_lacking, '{}') <@ ARRAY['security_license', 'nbi_clearance', 'police_clearance', 'barangay_clearance',
                                                'drug_test', 'neuro_psych', 'medical_cert', 'chest_xray', 'training_sbr']::text[]) THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  -- lock order: site, applicant, visit
  IF p_to = 'endorsed' AND p_detachment IS NOT NULL THEN
    SELECT left(d.name, 200), d.status INTO v_post, v_post_status FROM public.detachments d WHERE d.id = p_detachment FOR SHARE;
  END IF;
  SELECT * INTO v_a FROM public.applicants a WHERE a.id = p_applicant FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF v_a.rev <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM
    -- stage-moves:start
    (VALUES
      ('new', 'requirement_completion'),
      ('new', 'passed'),
      ('new', 'failed'),
      ('new', 'backout'),
      ('requirement_completion', 'requirement_completion'),
      ('requirement_completion', 'passed'),
      ('requirement_completion', 'failed'),
      ('requirement_completion', 'backout'),
      ('returned', 'requirement_completion'),
      ('returned', 'passed'),
      ('returned', 'failed'),
      ('returned', 'backout'),
      ('passed', 'endorsed'),
      ('passed', 'requirement_completion'),
      ('passed', 'failed'),
      ('passed', 'backout'),
      ('endorsed', 'passed'),
      ('endorsed', 'backout'),
      ('failed', 'passed'),
      ('failed', 'new'),
      ('backout', 'passed'),
      ('backout', 'new')
    )
    -- stage-moves:end
    AS m (from_stage, to_stage)
    WHERE m.from_stage = v_a.stage AND m.to_stage = p_to) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;
  IF v_reason IS NULL AND (p_to IN ('failed', 'backout') OR v_a.stage IN ('failed', 'backout') OR (v_a.stage = 'endorsed' AND p_to = 'passed')) THEN
    RETURN jsonb_build_object('result', 'reason_required');
  END IF;
  IF p_to = 'requirement_completion' THEN
    v_lacking := ARRAY(SELECT DISTINCT k FROM unnest(p_lacking) AS k ORDER BY k);
    IF cardinality(v_lacking) = 0 THEN
      RETURN jsonb_build_object('result', 'lacking_required');
    END IF;
  END IF;
  IF p_to = 'endorsed' THEN
    IF v_a.position NOT IN ('security_guard', 'supervisor') THEN
      RETURN jsonb_build_object('result', 'not_allowed');
    END IF;
    IF p_detachment IS NULL THEN
      RETURN jsonb_build_object('result', 'post_required');
    END IF;
    IF COALESCE(v_post_status, '') NOT IN ('operational', 'single_post') THEN
      RETURN jsonb_build_object('result', 'bad_post');
    END IF;
  END IF;

  UPDATE public.applicants a
     SET stage = p_to, stage_reason = v_reason, lacking = v_lacking, proposed_post = v_post, rev = a.rev + 1, updated_at = v_now
   WHERE a.id = p_applicant;
  SELECT v.id, v.line_state INTO v_visit, v_line FROM public.applicant_visits v WHERE v.applicant_id = p_applicant AND v.visit_date = v_day FOR UPDATE;
  -- any status ends today's open visit, except reopening to New; after 23:55 the visit is left to the close
  IF v_line IN ('waiting', 'called', 'with_interviewer', 'not_here') AND p_to <> 'new' AND v_now < public._applicant_cutoff(v_day) THEN
    UPDATE public.applicant_visits v SET line_state = 'done', finished_at = v_now, updated_at = v_now WHERE v.id = v_visit;
  END IF;
  INSERT INTO public.applicant_events (applicant_id, visit_id, kind, from_stage, to_stage, reason, lacking, proposed_post, actor_id, at)
  VALUES (p_applicant, v_visit, 'stage', v_a.stage, p_to, v_reason, NULLIF(v_lacking, '{}'), v_post, (SELECT auth.uid()), v_now);
  RETURN jsonb_build_object('result', 'ok', 'rev', v_a.rev + 1);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_set_stage(uuid, int, text, text, text[], uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_set_stage(uuid, int, text, text, text[], uuid) TO authenticated;

-- One interviewer's notes on one visit (p_rev 0 = new). Never touches the line, a status, a count or the applicant's rev.
CREATE OR REPLACE FUNCTION public.applicant_save_interview(
  p_visit uuid, p_rev int, p_training text, p_top_subjects text[], p_impression text, p_recommendation text, p_uniform_complete boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_now timestamptz;
  v_id  uuid;
  v_rev int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  -- on its own and first: array_position below raises on a nested array
  IF array_ndims(p_top_subjects) > 1 THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF p_rev IS NULL OR NOT EXISTS (SELECT 1 FROM public.applicant_visits v WHERE v.id = p_visit)
     OR char_length(p_training) > 2000 OR char_length(p_impression) > 2000
     OR cardinality(p_top_subjects) > 3 OR array_position(p_top_subjects, NULL) IS NOT NULL
     OR p_recommendation NOT IN ('pass', 'complete_requirements', 'further_evaluation', 'fail') THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  SELECT i.id, i.rev INTO v_id, v_rev FROM public.applicant_interviews i WHERE i.visit_id = p_visit AND i.interviewer_id = v_uid FOR UPDATE;
  IF COALESCE(v_rev, 0) <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.applicant_interviews (visit_id, interviewer_id, training, top_subjects, impression, recommendation, uniform_complete, created_at, updated_at)
    VALUES (p_visit, v_uid, p_training, p_top_subjects, p_impression, p_recommendation, p_uniform_complete, v_now, v_now);
  ELSE
    UPDATE public.applicant_interviews i
       SET training = p_training, top_subjects = p_top_subjects, impression = p_impression, recommendation = p_recommendation,
           uniform_complete = p_uniform_complete, rev = i.rev + 1, updated_at = v_now
     WHERE i.id = v_id;
  END IF;
  RETURN jsonb_build_object('result', 'ok', 'rev', p_rev + 1);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_save_interview(uuid, int, text, text[], text, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_save_interview(uuid, int, text, text[], text, text, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_update_details(p_applicant uuid, p_rev int, p_first text, p_last text, p_cell text, p_position text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now      timestamptz;
  v_a        public.applicants;
  v_first    text := btrim(p_first);
  v_last     text := btrim(p_last);
  v_cell     text := NULLIF(btrim(p_cell), '');
  v_cell_key text := public._applicant_cell_key(p_cell);
  v_name_key text;
  v_other    uuid;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  SELECT * INTO v_a FROM public.applicants a WHERE a.id = p_applicant FOR UPDATE;
  IF v_a.id IS NULL OR p_rev IS NULL OR COALESCE(p_position, '') NOT IN ('security_guard', 'supervisor', 'security_assistant', 'office') THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF v_a.rev <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  IF COALESCE(char_length(v_first), 0) NOT BETWEEN 1 AND 60 OR COALESCE(char_length(v_last), 0) NOT BETWEEN 1 AND 60
     OR public._applicant_key(v_first) = '' OR public._applicant_key(v_last) = '' THEN
    RETURN jsonb_build_object('result', 'bad_name');
  END IF;
  IF v_cell IS NOT NULL AND v_cell_key IS NULL THEN
    RETURN jsonb_build_object('result', 'bad_cell');
  END IF;
  IF v_a.stage = 'endorsed' AND p_position IN ('security_assistant', 'office') THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;
  v_name_key := public._applicant_key(v_first) || '|' || public._applicant_key(v_last);
  SELECT a.id INTO v_other FROM public.applicants a WHERE a.name_key = v_name_key AND a.cell_key = v_cell_key AND a.id <> p_applicant;
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'already_exists', 'applicant_id', v_other);
  END IF;
  UPDATE public.applicants a
     SET first_name = v_first, last_name = v_last, name_key = v_name_key, cell = '0' || v_cell_key, cell_key = v_cell_key, position = p_position,
         rev = a.rev + 1, updated_at = v_now
   WHERE a.id = p_applicant;
  -- the history says that details changed, never what they were
  INSERT INTO public.applicant_events (applicant_id, kind, actor_id, at) VALUES (p_applicant, 'details', (SELECT auth.uid()), v_now);
  RETURN jsonb_build_object('result', 'ok', 'rev', v_a.rev + 1);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_update_details(uuid, int, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_update_details(uuid, int, text, text, text, text) TO authenticated;

-- Table count, screen key, today's code and the row's rev. Takes the lock only when today has no code yet.
CREATE OR REPLACE FUNCTION public.applicant_line_settings_read()
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now timestamptz;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_clock();
  IF (SELECT s.code_day FROM public.applicant_line_settings s WHERE s.id) IS DISTINCT FROM public._applicant_day(v_now) THEN
    v_now := public._applicant_begin();
    PERFORM public._applicant_room_code(v_now);
  END IF;
  RETURN (SELECT jsonb_build_object('result', 'ok', 'table_count', s.table_count, 'screen_key', s.screen_key, 'code', s.code, 'rev', s.rev)
            FROM public.applicant_line_settings s WHERE s.id);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_settings_read() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_settings_read() TO authenticated;

-- p_rev is the rev the dialog loaded: a save made from older settings answers changed and writes nothing.
CREATE OR REPLACE FUNCTION public.applicant_line_settings_save(p_rev int, p_table_count int, p_new_screen_key boolean, p_new_code boolean)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now  timestamptz;
  v_busy int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  IF p_rev IS NULL OR p_table_count IS NULL OR p_table_count NOT BETWEEN 1 AND 20 OR p_new_screen_key IS NULL OR p_new_code IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF p_rev <> (SELECT s.rev FROM public.applicant_line_settings s WHERE s.id) THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  SELECT v.number INTO v_busy FROM public.applicant_visits v
   WHERE v.visit_date = public._applicant_day(v_now) AND v.line_state IN ('called', 'with_interviewer') AND v.table_no > p_table_count
   ORDER BY v.table_no
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'table_in_use', 'number', v_busy);
  END IF;
  -- clearing code_day makes _applicant_room_code draw a code different from the one stored
  UPDATE public.applicant_line_settings s
     SET table_count = p_table_count,
         screen_key = CASE WHEN p_new_screen_key THEN public._applicant_random(8, 'abcdefghjkmnpqrstuvwxyz23456789') ELSE s.screen_key END,
         code_day = CASE WHEN p_new_code THEN NULL ELSE s.code_day END,
         rev = s.rev + 1
   WHERE s.id;
  PERFORM public._applicant_room_code(v_now);
  RETURN (SELECT jsonb_build_object('result', 'ok', 'table_count', s.table_count, 'screen_key', s.screen_key, 'code', s.code, 'rev', s.rev)
            FROM public.applicant_line_settings s WHERE s.id);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_settings_save(int, int, boolean, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_settings_save(int, int, boolean, boolean) TO authenticated;

-- "Has anything changed": today's visits and their people (rev), their interview notes, and the settings.
CREATE OR REPLACE FUNCTION public.applicant_line_version()
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_day date;
BEGIN
  PERFORM public._applicant_require_view();
  v_day := public._applicant_day(public._applicant_clock());
  RETURN jsonb_build_object('result', 'ok', 'day', v_day, 'version', md5(concat_ws('|',
    (SELECT s.rev FROM public.applicant_line_settings s WHERE s.id),
    (SELECT string_agg(v.id::text || ':' || a.rev, ',' ORDER BY v.id)
       FROM public.applicant_visits v JOIN public.applicants a ON a.id = v.applicant_id WHERE v.visit_date = v_day),
    (SELECT string_agg(i.id::text || ':' || i.rev, ',' ORDER BY i.id)
       FROM public.applicant_interviews i JOIN public.applicant_visits v ON v.id = i.visit_id WHERE v.visit_date = v_day))));
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_version() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_version() TO authenticated;

-- Employees who may be this applicant: the same cell number, or both name keys inside the employee's name. Best match first.
CREATE OR REPLACE FUNCTION public.applicant_employee_matches(p_applicant uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_cell_key text;
  v_first    text;
  v_last     text;
BEGIN
  PERFORM public._applicant_require_view();
  SELECT a.cell_key, split_part(a.name_key, '|', 1), split_part(a.name_key, '|', 2) INTO v_cell_key, v_first, v_last
    FROM public.applicants a WHERE a.id = p_applicant;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  RETURN jsonb_build_object('result', 'ok', 'rows', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('employee_id', t.id, 'full_name', t.full_name,
                                                 'why', CASE t.rank WHEN 0 THEN 'name_and_cell' WHEN 1 THEN 'cell' ELSE 'name' END)
                              ORDER BY t.rank, t.id), '[]'::jsonb)
      FROM (SELECT m.id, m.full_name, CASE WHEN m.by_cell AND m.by_name THEN 0 WHEN m.by_cell THEN 1 ELSE 2 END AS rank
              FROM (SELECT e.id, e.full_name,
                           COALESCE(public._applicant_cell_key(e.contact_number) = v_cell_key, false) AS by_cell,
                           COALESCE(strpos(k.name, v_first) > 0 AND strpos(k.name, v_last) > 0, false) AS by_name
                      FROM public.employees e, LATERAL (SELECT public._applicant_key(e.full_name) AS name) k) m
             WHERE m.by_cell OR m.by_name
             ORDER BY rank, m.id
             LIMIT 5) t));
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_employee_matches(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_employee_matches(uuid) TO authenticated;

-- Search. A RPC and not a table filter: a typed name or number must never be part of a request address. strpos: % and _ are plain text.
CREATE OR REPLACE FUNCTION public.applicant_find(p_q text, p_stages text[], p_no_visit_since date, p_limit int, p_offset int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_q      text := COALESCE(lower(btrim(p_q)), '');
  v_digits boolean;
BEGIN
  PERFORM public._applicant_require_view();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR p_offset IS NULL OR p_offset < 0
     OR NOT (COALESCE(p_stages, '{}') <@ ARRAY['new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout']::text[]) THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  v_digits := v_q ~ '^[0-9]{4,}$';
  RETURN (
    WITH f AS (
      SELECT a.id, a.first_name || ' ' || a.last_name AS name, a.position, a.stage, a.lacking, a.last_visit_date, a.rev
        FROM public.applicants a
       WHERE (v_q = '' OR strpos(a.search_name, v_q) > 0 OR (v_digits AND (strpos(a.cell, v_q) > 0 OR strpos(a.cell_key, v_q) > 0)))
         AND (COALESCE(cardinality(p_stages), 0) = 0 OR a.stage = ANY (p_stages))
         AND (p_no_visit_since IS NULL OR a.last_visit_date IS NULL OR a.last_visit_date < p_no_visit_since)
    )
    SELECT jsonb_build_object('result', 'ok', 'total', (SELECT count(*) FROM f), 'rows', COALESCE(
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.last_visit_date DESC NULLS LAST, p.id)
         FROM (SELECT * FROM f ORDER BY f.last_visit_date DESC NULLS LAST, f.id LIMIT p_limit OFFSET p_offset) p), '[]'::jsonb)));
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_find(text, text[], date, int, int) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_find(text, text[], date, int, int) TO authenticated;

-- Other applicants sharing the cell number or the name, for HR to look at.
CREATE OR REPLACE FUNCTION public.applicant_same_person(p_applicant uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_cell_key text;
  v_name_key text;
BEGIN
  PERFORM public._applicant_require_view();
  SELECT a.cell_key, a.name_key INTO v_cell_key, v_name_key FROM public.applicants a WHERE a.id = p_applicant;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  RETURN jsonb_build_object('result', 'ok', 'rows', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', o.id, 'name', o.first_name || ' ' || o.last_name, 'position', o.position, 'stage', o.stage,
                                                 'last_visit_date', o.last_visit_date) ORDER BY o.last_visit_date DESC NULLS LAST, o.id), '[]'::jsonb)
      FROM (SELECT a.id, a.first_name, a.last_name, a.position, a.stage, a.last_visit_date FROM public.applicants a
             WHERE a.id <> p_applicant AND (a.cell_key = v_cell_key OR a.name_key = v_name_key)
             ORDER BY a.last_visit_date DESC NULLS LAST, a.id
             LIMIT 5) o));
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_same_person(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_same_person(uuid) TO authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. public functions (EXECUTE service_role: the app server only). No reply carries a status.
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.applicant_register(
  p_first text, p_last text, p_cell text, p_position text, p_consent_version text, p_code text, p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_first     text := btrim(p_first);
  v_last      text := btrim(p_last);
  -- every kind of white space counts as blank, the no-break space too
  v_consent   text := regexp_replace(p_consent_version, '^[[:space:]' || chr(160) || ']+|[[:space:]' || chr(160) || ']+$', '', 'g');
  v_cell_key  text := public._applicant_cell_key(p_cell);
  v_name_key  text;
  v_applicant uuid;
  v_visit     uuid;
  v_number    int;
BEGIN
  IF p_first IS NULL OR p_last IS NULL OR p_cell IS NULL OR p_position IS NULL OR p_consent_version IS NULL OR p_code IS NULL OR p_token_hash IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  v_now := public._applicant_begin();
  IF (SELECT s.paused FROM public.applicant_line_settings s WHERE s.id) OR v_now >= public._applicant_cutoff(public._applicant_day(v_now)) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF p_code IS DISTINCT FROM public._applicant_room_code(v_now) THEN
    RETURN jsonb_build_object('result', 'wrong_code');
  END IF;
  IF p_position NOT IN ('security_guard', 'supervisor', 'security_assistant', 'office') OR v_consent = '' OR btrim(p_token_hash) = '' THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF char_length(v_first) NOT BETWEEN 1 AND 60 OR char_length(v_last) NOT BETWEEN 1 AND 60
     OR public._applicant_key(v_first) = '' OR public._applicant_key(v_last) = '' THEN
    RETURN jsonb_build_object('result', 'bad_name');
  END IF;
  IF v_cell_key IS NULL THEN
    RETURN jsonb_build_object('result', 'bad_cell');
  END IF;
  v_name_key := public._applicant_key(v_first) || '|' || public._applicant_key(v_last);

  -- first name, last name and cell number; a known person keeps what is saved
  SELECT a.id INTO v_applicant FROM public.applicants a WHERE a.name_key = v_name_key AND a.cell_key = v_cell_key;
  IF v_applicant IS NULL THEN
    INSERT INTO public.applicants (source, first_name, last_name, name_key, cell, cell_key, position, created_at, updated_at)
    VALUES ('walk_in', v_first, v_last, v_name_key, '0' || v_cell_key, v_cell_key, p_position, v_now, v_now)
    RETURNING id INTO v_applicant;
    INSERT INTO public.applicant_events (applicant_id, kind, to_stage, at) VALUES (v_applicant, 'created', 'new', v_now);
  END IF;
  SELECT t.o_visit_id, t.o_number INTO v_visit, v_number FROM public._applicant_take_number(v_applicant, v_now) t;
  INSERT INTO public.applicant_events (applicant_id, visit_id, kind, consent_version, at)
  VALUES (v_applicant, v_visit, 'signed_up', v_consent, v_now);
  INSERT INTO public.applicant_sessions AS s (applicant_id, visit_id, token_hash, typed_first_name, created_at, last_used_at)
  VALUES (v_applicant, v_visit, p_token_hash, v_first, v_now, v_now)
  ON CONFLICT (token_hash) DO UPDATE
    SET applicant_id = EXCLUDED.applicant_id, visit_id = EXCLUDED.visit_id, typed_first_name = EXCLUDED.typed_first_name, last_used_at = EXCLUDED.last_used_at;
  -- the typed spelling, never the saved one: that would tell the typist the person was found
  RETURN jsonb_build_object('result', 'ok', 'first_name', v_first, 'number', v_number);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_register(text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_register(text, text, text, text, text, text, text) TO service_role;

-- A phone is remembered for 30 days from the last number it took.
CREATE OR REPLACE FUNCTION public.applicant_session_id(p_token_hash text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now timestamptz := public._applicant_clock();
BEGIN
  RETURN (SELECT s.id FROM public.applicant_sessions s WHERE s.token_hash = p_token_hash AND s.last_used_at >= v_now - interval '30 days');
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_session_id(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_session_id(text) TO service_role;

CREATE OR REPLACE FUNCTION public.applicant_take_number(p_token_hash text, p_code text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now     timestamptz;
  v_session public.applicant_sessions;
  v_visit   uuid;
  v_number  int;
BEGIN
  IF p_token_hash IS NULL OR p_code IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  v_now := public._applicant_begin();
  IF (SELECT s.paused FROM public.applicant_line_settings s WHERE s.id) OR v_now >= public._applicant_cutoff(public._applicant_day(v_now)) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF p_code IS DISTINCT FROM public._applicant_room_code(v_now) THEN
    RETURN jsonb_build_object('result', 'wrong_code');
  END IF;
  SELECT * INTO v_session FROM public.applicant_sessions s WHERE s.token_hash = p_token_hash AND s.last_used_at >= v_now - interval '30 days';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'no_session');
  END IF;
  SELECT t.o_visit_id, t.o_number INTO v_visit, v_number FROM public._applicant_take_number(v_session.applicant_id, v_now) t;
  UPDATE public.applicant_sessions s SET visit_id = v_visit, last_used_at = v_now WHERE s.id = v_session.id;
  RETURN jsonb_build_object('result', 'ok', 'first_name', v_session.typed_first_name, 'number', v_number);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_take_number(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_take_number(text, text) TO service_role;

-- What a phone shows. Reads only. A number is shown only while the phone's OWN visit is today's.
CREATE OR REPLACE FUNCTION public.applicant_line_state(p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now     timestamptz;
  v_session public.applicant_sessions;
  v_visit   public.applicant_visits;
BEGIN
  IF p_token_hash IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  v_now := public._applicant_clock();
  SELECT * INTO v_session FROM public.applicant_sessions s WHERE s.token_hash = p_token_hash AND s.last_used_at >= v_now - interval '30 days';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'ok', 'kind', 'none');
  END IF;
  SELECT * INTO v_visit FROM public.applicant_visits v WHERE v.id = v_session.visit_id AND v.visit_date = public._applicant_day(v_now);
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'ok', 'kind', 'welcome_back', 'first_name', v_session.typed_first_name);
  END IF;
  RETURN jsonb_build_object('result', 'ok', 'kind', 'in_line', 'first_name', v_session.typed_first_name,
    'number', v_visit.number, 'line_state', v_visit.line_state, 'table_no', v_visit.table_no, 'called_at', v_visit.called_at,
    'ahead', CASE WHEN v_visit.line_state = 'waiting' THEN
               (SELECT count(*) FROM public.applicant_visits v WHERE v.visit_date = v_visit.visit_date AND v.line_state = 'waiting' AND v.number < v_visit.number)
             END);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_state(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_state(text) TO service_role;

-- The room screen: today's code, who is called, who is next. Takes the lock only when today has no code yet.
CREATE OR REPLACE FUNCTION public.applicant_screen_state(p_key text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now  timestamptz;
  v_day  date;
  v_code text;
BEGIN
  IF p_key IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF p_key IS DISTINCT FROM (SELECT s.screen_key FROM public.applicant_line_settings s WHERE s.id) THEN
    RETURN jsonb_build_object('result', 'bad_key');
  END IF;
  v_now := public._applicant_clock();
  SELECT s.code INTO v_code FROM public.applicant_line_settings s WHERE s.id AND s.code_day = public._applicant_day(v_now);
  IF v_code IS NULL THEN
    v_now := public._applicant_begin();
    v_code := public._applicant_room_code(v_now);
  END IF;
  v_day := public._applicant_day(v_now);
  RETURN jsonb_build_object('result', 'ok', 'day', v_day, 'code', v_code,
    'calling', (SELECT COALESCE(jsonb_agg(jsonb_build_object('number', v.number, 'table_no', v.table_no, 'called_at', v.called_at) ORDER BY v.called_at DESC, v.number), '[]'::jsonb)
                  FROM public.applicant_visits v WHERE v.visit_date = v_day AND v.line_state = 'called'),
    'next', (SELECT COALESCE(jsonb_agg(n.number ORDER BY n.number), '[]'::jsonb)
               FROM (SELECT v.number FROM public.applicant_visits v WHERE v.visit_date = v_day AND v.line_state = 'waiting' ORDER BY v.number LIMIT 10) n));
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_screen_state(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_screen_state(text) TO service_role;

-- The nightly close. Closes every day not yet counted through the newest one whose 23:55 has passed, oldest first, from the status history
-- as of that day's cutoff, so a missed night is made up later with the right numbers. Counts are never rewritten.
CREATE OR REPLACE FUNCTION public.applicants_day_close()
RETURNS int LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now    timestamptz;
  v_today  date;
  v_last   date;
  v_day    date;
  v_cutoff timestamptz;
  v_closed int := 0;
BEGIN
  v_now := public._applicant_begin();
  v_today := public._applicant_day(v_now);
  v_last := CASE WHEN v_now >= public._applicant_cutoff(v_today) THEN v_today ELSE v_today - 1 END;
  SELECT max(c.count_date) + 1 INTO v_day FROM public.applicant_daily_counts c;
  IF v_day IS NULL THEN
    SELECT COALESCE(public._applicant_day(min(e.at)), v_today) INTO v_day FROM public.applicant_events e WHERE e.kind = 'created';
  END IF;

  WHILE v_day <= v_last LOOP
    v_cutoff := public._applicant_cutoff(v_day);
    -- each person's status at the cutoff: the newest event before it that carries one
    WITH at_cutoff AS MATERIALIZED (
      SELECT DISTINCT ON (e.applicant_id) e.applicant_id, e.to_stage AS stage
        FROM public.applicant_events e
       WHERE e.to_stage IS NOT NULL AND e.at < v_cutoff
       ORDER BY e.applicant_id, e.id DESC
    ), counted AS (
      INSERT INTO public.applicant_daily_counts (count_date, stage, seen_count, open_count, counted_at)
      SELECT v_day, k.stage,
             (SELECT count(*) FROM at_cutoff s JOIN public.applicant_visits v ON v.applicant_id = s.applicant_id AND v.visit_date = v_day WHERE s.stage = k.stage),
             (SELECT count(*) FROM at_cutoff s WHERE s.stage = k.stage),
             v_now
        FROM unnest(ARRAY['new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout']) AS k (stage)
    )
    UPDATE public.applicant_visits v
       SET stage_at_close = s.stage,
           line_state = CASE
             WHEN v.line_state IN ('done', 'left') THEN v.line_state
             WHEN v.line_state = 'with_interviewer'
               OR EXISTS (SELECT 1 FROM public.applicant_interviews i WHERE i.visit_id = v.id AND i.created_at < v_cutoff) THEN 'done'
             ELSE 'left'
           END,
           updated_at = v_now
      FROM at_cutoff s
     WHERE v.visit_date = v_day AND s.applicant_id = v.applicant_id;
    -- a dialog opened before the close is stale now
    UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now
     WHERE EXISTS (SELECT 1 FROM public.applicant_visits v WHERE v.applicant_id = a.id AND v.visit_date = v_day);
    v_day := v_day + 1;
    v_closed := v_closed + 1;
  END LOOP;

  DELETE FROM public.applicant_sessions s WHERE s.last_used_at < v_now - interval '30 days';
  RETURN v_closed;
END
$fn$;
REVOKE ALL ON FUNCTION public.applicants_day_close() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicants_day_close() TO service_role;

-- 15:55 UTC = 23:55 Manila. cron.schedule upserts by job name. Registered in lib/cron-health/registry.ts.
SELECT cron.schedule('applicants-day-close', '55 15 * * *', $cron$ SELECT public.applicants_day_close() $cron$);
