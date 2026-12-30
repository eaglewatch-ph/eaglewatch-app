-- Client requirements, part A of 3: one row of guard requirements per client. A detachment column that is NULL means "same as client".
-- Goes live BEFORE the code that uses it: that code reads the new table and writes NULL into the two flags that were NOT NULL. The running app
-- is unaffected (it never names the table and keeps writing true / false).
-- The save function gets no EXECUTE grant here: 20270330100200 (apply-after-deploy) grants it once the old "never ticked" false values are
-- NULL, so no client default can exist before that.

SET LOCAL lock_timeout = '5s';

CREATE TABLE public.client_requirements (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- the option-list functions address rows by "id"
  client_id             uuid NOT NULL UNIQUE REFERENCES public.clients(id) ON DELETE CASCADE,
  ojt_days              integer CHECK (ojt_days BETWEEN 0 AND 60),
  ojt_allowance         boolean,
  additional_req        text,
  final_interview_by    text,
  min_years_experience  numeric CHECK (min_years_experience >= 0),
  height_req            text,
  lady_guard_required   boolean,
  lg_height_req         text,
  education_req         text,
  uniform_type          text,
  iot_required          boolean,
  ppe_exposed           boolean,
  version               integer NOT NULL DEFAULT 1,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT client_requirements_lg_height_needs_lady_guard CHECK (lg_height_req IS NULL OR lady_guard_required IS TRUE)
);
COMMENT ON TABLE public.client_requirements IS
  'A client''s guard requirements, one row per client. A detachment column that is NULL takes this value. Sessions read only; save_client_requirements is the only session writer.';

-- Every writer bumps the version (a uniform rename or undo too), so an editor opened before one gets a conflict.
CREATE FUNCTION public.client_requirements_bump()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
BEGIN
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION public.client_requirements_bump() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER client_requirements_bump BEFORE UPDATE ON public.client_requirements
  FOR EACH ROW EXECUTE FUNCTION public.client_requirements_bump();

ALTER TABLE public.client_requirements ENABLE ROW LEVEL SECURITY;
CREATE POLICY client_requirements_select_admin ON public.client_requirements
  FOR SELECT TO authenticated USING ((SELECT public.is_admin_tier()));
-- No write policy and no write grant on purpose: save_client_requirements is the only session writer.
REVOKE ALL ON public.client_requirements FROM anon, authenticated, service_role;
GRANT SELECT ON public.client_requirements TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.client_requirements TO service_role;

-- A detachment can now leave the two flags to its client.
DO $do$
BEGIN
  ALTER TABLE public.detachments
    ALTER COLUMN lady_guard_required DROP NOT NULL, ALTER COLUMN lady_guard_required DROP DEFAULT,
    ALTER COLUMN iot_required DROP NOT NULL, ALTER COLUMN iot_required DROP DEFAULT;
END
$do$;
COMMENT ON COLUMN public.detachments.lady_guard_required IS 'NULL = same as the client (client_requirements). lg_height_req follows this flag: ignored while it is NULL.';
COMMENT ON COLUMN public.detachments.iot_required IS 'NULL = same as the client (client_requirements).';
COMMENT ON COLUMN public.detachments.final_interview_done IS 'No longer used, see final_interview_by.';

-- The only session writer of client_requirements. It also lets the client's active detachments that already hold the same value follow it,
-- in the same transaction, and decides itself which those are, so no caller can clear a value that differs.
CREATE FUNCTION public.save_client_requirements(p_client_id uuid, p_expected_version integer, p_values jsonb, p_follow boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '10s'
AS $fn$
DECLARE
  c_keys constant text[] := ARRAY['additional_req', 'education_req', 'final_interview_by', 'height_req', 'iot_required', 'lady_guard_required',
                                  'lg_height_req', 'min_years_experience', 'ojt_allowance', 'ojt_days', 'ppe_exposed', 'uniform_type'];
  c_trim  constant text := '^\s+|\s+$';
  v_new      public.client_requirements%ROWTYPE;
  v_row      public.client_requirements%ROWTYPE;
  v_version  integer;
  v_ids      uuid[] := ARRAY[]::uuid[];
  v_done     jsonb  := '[]'::jsonb;
  v_counts   jsonb  := '{}'::jsonb;
BEGIN
  IF NOT (coalesce((SELECT public.is_active_user()), false) AND (SELECT public.master_sheet_can_edit()) AND (SELECT public.master_sheet_can_view())) THEN
    RAISE EXCEPTION 'client_requirements: not allowed' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_values) IS DISTINCT FROM 'object'
     OR NOT (p_values ?& c_keys)
     OR (SELECT count(*) FROM jsonb_object_keys(p_values)) <> cardinality(c_keys) THEN
    RAISE EXCEPTION 'client_requirements_bad_values' USING ERRCODE = '22023';
  END IF;
  v_new := jsonb_populate_record(NULL::public.client_requirements, p_values);
  v_new.additional_req     := nullif(regexp_replace(v_new.additional_req, c_trim, '', 'g'), '');
  v_new.final_interview_by := nullif(regexp_replace(v_new.final_interview_by, c_trim, '', 'g'), '');
  v_new.height_req         := nullif(regexp_replace(v_new.height_req, c_trim, '', 'g'), '');
  v_new.lg_height_req      := nullif(regexp_replace(v_new.lg_height_req, c_trim, '', 'g'), '');
  v_new.education_req      := nullif(regexp_replace(v_new.education_req, c_trim, '', 'g'), '');
  v_new.uniform_type       := nullif(regexp_replace(v_new.uniform_type, c_trim, '', 'g'), '');
  IF v_new.lady_guard_required IS NOT TRUE THEN
    v_new.lg_height_req := NULL;
  END IF;

  -- One lock order, the one the import and the detachment form already use: the option list (shared), then sites, then (inside the write
  -- below) a new uniform option. The client row lock serialises saves of one client and holds off its deletion.
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
  PERFORM 1 FROM public.clients c WHERE c.id = p_client_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_requirements_client_missing' USING ERRCODE = 'P0002';
  END IF;
  IF p_follow THEN
    SELECT coalesce(array_agg(s.id), ARRAY[]::uuid[]) INTO v_ids
      FROM (SELECT d.id FROM public.detachments d
             WHERE d.client_id = p_client_id AND d.status IN ('operational', 'single_post')
             ORDER BY d.id FOR NO KEY UPDATE) s;
  END IF;

  -- 0 = no row. Nothing has been written yet, not even an option label.
  SELECT r.version INTO v_version FROM public.client_requirements r WHERE r.client_id = p_client_id;
  IF coalesce(v_version, 0) IS DISTINCT FROM p_expected_version THEN
    RETURN jsonb_build_object('conflict', true);
  END IF;

  -- RETURNING reads the row after its triggers: the uniform is now its canonical label.
  INSERT INTO public.client_requirements AS r (client_id, ojt_days, ojt_allowance, additional_req, final_interview_by, min_years_experience,
      height_req, lady_guard_required, lg_height_req, education_req, uniform_type, iot_required, ppe_exposed, updated_by)
  VALUES (p_client_id, v_new.ojt_days, v_new.ojt_allowance, v_new.additional_req, v_new.final_interview_by, v_new.min_years_experience,
      v_new.height_req, v_new.lady_guard_required, v_new.lg_height_req, v_new.education_req, v_new.uniform_type, v_new.iot_required,
      v_new.ppe_exposed, (SELECT auth.uid()))
  ON CONFLICT (client_id) DO UPDATE SET
      ojt_days = EXCLUDED.ojt_days, ojt_allowance = EXCLUDED.ojt_allowance, additional_req = EXCLUDED.additional_req,
      final_interview_by = EXCLUDED.final_interview_by, min_years_experience = EXCLUDED.min_years_experience,
      height_req = EXCLUDED.height_req, lady_guard_required = EXCLUDED.lady_guard_required, lg_height_req = EXCLUDED.lg_height_req,
      education_req = EXCLUDED.education_req, uniform_type = EXCLUDED.uniform_type, iot_required = EXCLUDED.iot_required,
      ppe_exposed = EXCLUDED.ppe_exposed, updated_by = EXCLUDED.updated_by
  RETURNING r.* INTO v_row;

  IF p_follow THEN
    -- Per unit: follow only when the stored client value is set AND the detachment's own value equals it. Text ignores case and spacing.
    -- A blank client value is stored NULL, and NULL equals nothing, so it clears nobody.
    WITH m AS (
      SELECT d.id,
             coalesce(d.ojt_days = v_row.ojt_days, false)                         AS ojt_days,
             coalesce(d.ojt_allowance = v_row.ojt_allowance, false)               AS ojt_allowance,
             coalesce(lower(btrim(regexp_replace(d.additional_req, '\s+', ' ', 'g')))
                      = lower(btrim(regexp_replace(v_row.additional_req, '\s+', ' ', 'g'))), false)     AS additional_req,
             coalesce(lower(btrim(regexp_replace(d.final_interview_by, '\s+', ' ', 'g')))
                      = lower(btrim(regexp_replace(v_row.final_interview_by, '\s+', ' ', 'g'))), false) AS final_interview_by,
             coalesce(d.min_years_experience = v_row.min_years_experience, false) AS min_years_experience,
             coalesce(lower(btrim(regexp_replace(d.height_req, '\s+', ' ', 'g')))
                      = lower(btrim(regexp_replace(v_row.height_req, '\s+', ' ', 'g'))), false)         AS height_req,
             -- One unit: the flags match and, only for Yes, the heights too (a stray height under a No goes with the switch).
             coalesce(d.lady_guard_required = v_row.lady_guard_required
                      AND (NOT v_row.lady_guard_required
                           OR nullif(lower(btrim(regexp_replace(d.lg_height_req, '\s+', ' ', 'g'))), '')
                              IS NOT DISTINCT FROM lower(btrim(regexp_replace(v_row.lg_height_req, '\s+', ' ', 'g')))), false) AS lady_guard,
             coalesce(lower(btrim(regexp_replace(d.education_req, '\s+', ' ', 'g')))
                      = lower(btrim(regexp_replace(v_row.education_req, '\s+', ' ', 'g'))), false)      AS education_req,
             coalesce(lower(btrim(regexp_replace(d.uniform_type, '\s+', ' ', 'g')))
                      = lower(btrim(regexp_replace(v_row.uniform_type, '\s+', ' ', 'g'))), false)       AS uniform_type,
             coalesce(d.iot_required = v_row.iot_required, false)                 AS iot_required,
             coalesce(d.ppe_exposed = v_row.ppe_exposed, false)                   AS ppe_exposed
        FROM public.detachments d WHERE d.id = ANY (v_ids)
    ), u AS (
      UPDATE public.detachments d SET
             ojt_days             = CASE WHEN m.ojt_days THEN NULL ELSE d.ojt_days END,
             ojt_allowance        = CASE WHEN m.ojt_allowance THEN NULL ELSE d.ojt_allowance END,
             additional_req       = CASE WHEN m.additional_req THEN NULL ELSE d.additional_req END,
             final_interview_by   = CASE WHEN m.final_interview_by THEN NULL ELSE d.final_interview_by END,
             min_years_experience = CASE WHEN m.min_years_experience THEN NULL ELSE d.min_years_experience END,
             height_req           = CASE WHEN m.height_req THEN NULL ELSE d.height_req END,
             lady_guard_required  = CASE WHEN m.lady_guard THEN NULL ELSE d.lady_guard_required END,
             lg_height_req        = CASE WHEN m.lady_guard THEN NULL ELSE d.lg_height_req END,
             education_req        = CASE WHEN m.education_req THEN NULL ELSE d.education_req END,
             uniform_type         = CASE WHEN m.uniform_type THEN NULL ELSE d.uniform_type END,
             iot_required         = CASE WHEN m.iot_required THEN NULL ELSE d.iot_required END,
             ppe_exposed          = CASE WHEN m.ppe_exposed THEN NULL ELSE d.ppe_exposed END
        FROM m
       WHERE d.id = m.id
         AND (m.ojt_days OR m.ojt_allowance OR m.additional_req OR m.final_interview_by OR m.min_years_experience OR m.height_req
              OR m.lady_guard OR m.education_req OR m.uniform_type OR m.iot_required OR m.ppe_exposed)
      RETURNING m.*
    )
    SELECT coalesce(jsonb_agg(u.id ORDER BY u.id), '[]'::jsonb),
           jsonb_build_object(
             'ojt_days', count(*) FILTER (WHERE u.ojt_days),
             'ojt_allowance', count(*) FILTER (WHERE u.ojt_allowance),
             'additional_req', count(*) FILTER (WHERE u.additional_req),
             'final_interview_by', count(*) FILTER (WHERE u.final_interview_by),
             'min_years_experience', count(*) FILTER (WHERE u.min_years_experience),
             'height_req', count(*) FILTER (WHERE u.height_req),
             'lady_guard', count(*) FILTER (WHERE u.lady_guard),
             'education_req', count(*) FILTER (WHERE u.education_req),
             'uniform_type', count(*) FILTER (WHERE u.uniform_type),
             'iot_required', count(*) FILTER (WHERE u.iot_required),
             'ppe_exposed', count(*) FILTER (WHERE u.ppe_exposed))
      INTO v_done, v_counts
      FROM u;
  END IF;

  RETURN jsonb_build_object('conflict', false, 'version', v_row.version, 'followed_ids', v_done, 'followed', v_counts);
END
$fn$;
COMMENT ON FUNCTION public.save_client_requirements(uuid, integer, jsonb, boolean) IS
  'SECURITY DEFINER on purpose: it writes client_requirements, for which sessions hold no write grant, and clears matching detachment values in the same transaction. First statement is the gate: an active user with master_sheet_can_edit() AND master_sheet_can_view() (42501), the only gate.';
REVOKE ALL ON FUNCTION public.save_client_requirements(uuid, integer, jsonb, boolean) FROM PUBLIC, anon, authenticated;

-- Deleting a client would silently take away what its active detachments inherit. The save function locks the client row, so a save and a
-- delete cannot pass each other.
CREATE FUNCTION public.clients_requirements_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  -- Lock the sites first, terminated ones too: a reopening still in flight is waited for, and the check below then sees it.
  PERFORM 1 FROM public.detachments d WHERE d.client_id = OLD.id ORDER BY d.id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM public.client_requirements r WHERE r.client_id = OLD.id)
     AND EXISTS (SELECT 1 FROM public.detachments d WHERE d.client_id = OLD.id AND d.status IN ('operational', 'single_post')) THEN
    RAISE EXCEPTION 'client_has_requirements' USING ERRCODE = 'P0001';
  END IF;
  RETURN OLD;
END
$fn$;
REVOKE ALL ON FUNCTION public.clients_requirements_delete_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER clients_requirements_delete_guard BEFORE DELETE ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.clients_requirements_delete_guard();
