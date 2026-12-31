-- Supervisor position history: who held which position at which site, from which day to which day.
--
-- A period runs from started_on up to, not including, ended_on (started_on NULL = not known, ended_on NULL = still in it). The history is kept by day, in one
-- normal form for one person at one site: a period that would start and end on the same day does not exist, and two periods of the same position that touch are
-- one period. So a wrong removal or a wrong position put right the same day loses nothing; the audit log still has both steps.
--
-- The rows of the roster (detachment_supervisors) are followed by a constraint trigger that compares at COMMIT, not statement by statement: every writer that
-- deletes and re-inserts the same assignment leaves the history untouched.
--
-- "Who opened the row" is in source and a correction never changes it: app and opening rows belong to the roster, manual and paper ones are closed periods typed
-- in. The one exception: a typed period that becomes the roster's again (reopened, or joined with a roster period) becomes an opening row.
--
-- BACKOUT. Never drop a table that has rows. If this misbehaves:
--   ALTER TABLE public.detachment_supervisors DISABLE TRIGGER zz_supervisor_position_history;
-- saves then work as before and the history stays; fix forward, enable it and run public.supervisor_history_reconcile(employee_id, detachment_id) once over every
-- pair of the roster and of the open history rows. That restores who is in which position now; rows it opens get today as their start, and changes made and
-- reversed while the trigger was off are not recovered.
-- To remove everything (empty table only), after the files numbered after this one are backed out:
--   DROP TRIGGER zz_supervisor_position_history ON public.detachment_supervisors;
--   re-run section "clear_permanent_out_assignments" of 20270310110000 (CREATE OR REPLACE; same grants);
--   DROP TABLE public.supervisor_position_history;
--   DROP FUNCTION public.supervisor_position_history_sync(), public.supervisor_history_reconcile(uuid, uuid), public.supervisor_history_move(uuid, uuid, text, date, text, text),
--     public.supervisor_period_correct(bigint, date, date), public.supervisor_periods_normalize(uuid, uuid), public.supervisor_periods_ok(uuid, uuid, datemultirange),
--     public.supervisor_doubled_days(uuid, uuid), public.supervisor_change_day(uuid, date), public.can_view_supervisor_records(), public.can_view_admin_section(text);

-- ---- 1. who may read ----------------------------------------------------------------------------------------------------------------------------------------
-- SQL twin of canViewSection for the caller, with the admin tier inside: the shape of can_edit_admin_section (20270121130000), 'read' in place of 'write'.
-- admin-tier-ok: can_view_admin_section — the tier is tested with is_admin_tier(); the super_admin / department_manager literals mirror canViewSection.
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
REVOKE ALL ON FUNCTION public.can_view_admin_section(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_view_admin_section(text) TO authenticated;

-- The one read rule for the position history and the promotions log.
CREATE OR REPLACE FUNCTION public.can_view_supervisor_records()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT COALESCE(public.can_view_admin_section('clients') OR public.can_view_admin_section('human-resources'), false)
$fn$;
COMMENT ON FUNCTION public.can_view_supervisor_records() IS
  'May the caller read supervisor records (position history, promotions log): an active admin-tier account with view of Clients or of HR.';
REVOKE ALL ON FUNCTION public.can_view_supervisor_records() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.can_view_supervisor_records() TO authenticated;

-- ---- 2. the table ------------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.supervisor_position_history (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id       uuid NOT NULL REFERENCES public.employees (id) ON DELETE CASCADE,
  detachment_id     uuid REFERENCES public.detachments (id) ON DELETE SET NULL,
  detachment_name   text NOT NULL,
  position          text NOT NULL,
  started_on        date,
  ended_on          date,
  reason            text,
  end_reason        text,
  source            text NOT NULL CHECK (source IN ('app', 'opening', 'manual', 'paper')),
  merged_away       boolean NOT NULL DEFAULT false,
  evidence_order_id uuid,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  closed_by         uuid,
  corrected_by      uuid,
  corrected_at      timestamptz,
  CONSTRAINT supervisor_position_history_dates CHECK (ended_on IS NULL OR started_on IS NULL OR ended_on >= started_on)
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_supervisor_position_history_open
  ON public.supervisor_position_history (employee_id, detachment_id) WHERE ended_on IS NULL;
CREATE INDEX IF NOT EXISTS idx_supervisor_position_history_employee ON public.supervisor_position_history (employee_id, started_on);
CREATE INDEX IF NOT EXISTS idx_supervisor_position_history_detachment ON public.supervisor_position_history (detachment_id);

COMMENT ON TABLE public.supervisor_position_history IS
  'Positions held per person and site, by day (started_on up to, not including, ended_on). The open row''s started_on is "In this position since". Written only by the roster trigger, the Supervisors-tab functions and merge_detachment.';
COMMENT ON COLUMN public.supervisor_position_history.detachment_name IS 'The site name when the period was opened; used only when detachment_id is NULL (the site was deleted).';
COMMENT ON COLUMN public.supervisor_position_history.merged_away IS 'This end was made by a store merge (the person stayed on the kept site): the change log skips it.';

ALTER TABLE public.supervisor_position_history ENABLE ROW LEVEL SECURITY;

DO $policy$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'supervisor_position_history') THEN
    CREATE POLICY "supervisor_position_history: read with Clients or HR view"
      ON public.supervisor_position_history FOR SELECT TO authenticated
      USING ((SELECT public.can_view_supervisor_records()));
  END IF;
END
$policy$;

-- table-grant-ok: supervisor_position_history — read-only for every role; only SECURITY DEFINER functions and triggers write it
REVOKE ALL ON public.supervisor_position_history FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.supervisor_position_history TO authenticated, service_role;

-- ---- 3. internal helpers (no caller check: no role may execute them) ----------------------------------------------------------------------------------------
-- The day a change of the roster counts for: today, but for someone who is permanently out the day they left, derived as dateOut in
-- lib/employees/permanent-out.ts: the Manila day of the latest permanent-out status row; else the latest closed employment stint's end date (none while a
-- stint is still open; 'legacy_array' markers are not stints); else unknown, and p_today stands in.
CREATE OR REPLACE FUNCTION public.supervisor_change_day(p_employee_id uuid, p_today date)
RETURNS date
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(
    (SELECT coalesce(
              (SELECT (max(h.changed_at) AT TIME ZONE 'Asia/Manila')::date
                 FROM public.employees_status_audit h
                WHERE h.employee_id = e.id AND public.is_permanent_out_status(h.new_status)),
              (SELECT max(p.end_date)
                 FROM public.employee_employment_episodes p
                WHERE p.employee_id = e.id
                  AND p.source IS DISTINCT FROM 'legacy_array'
                  AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes o
                                   WHERE o.employee_id = e.id AND o.exit_reason IS NULL)))
       FROM public.employees e
      WHERE e.id = p_employee_id AND public.is_permanent_out_status(e.status)),
    p_today)
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_change_day(uuid, date) FROM PUBLIC, anon, authenticated, service_role;

-- The only writer of a change of position: from p_on the person holds p_position at the site (NULL = none).
--   (a) the open period: started on or after p_on -> it never existed, else it ends on p_on. (A later start must never break a constraint here: this runs
--       inside other people's transactions, a resignation among them.)
--   (b) a period of p_position that ended on p_on is reopened (never a merged_away one), else a new one is opened from p_on.
CREATE OR REPLACE FUNCTION public.supervisor_history_move(
  p_employee_id uuid, p_detachment_id uuid, p_position text, p_on date, p_reason text DEFAULT NULL, p_end_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_actor uuid;
BEGIN
  BEGIN
    v_actor := auth.uid();
  EXCEPTION WHEN invalid_text_representation THEN
    v_actor := NULL;   -- a malformed sub claim must not fail the transaction this runs in
  END;

  DELETE FROM public.supervisor_position_history h
   WHERE h.employee_id = p_employee_id AND h.detachment_id IS NOT DISTINCT FROM p_detachment_id
     AND h.ended_on IS NULL AND h.started_on >= p_on;
  UPDATE public.supervisor_position_history h
     SET ended_on = p_on, end_reason = p_end_reason, closed_by = v_actor
   WHERE h.employee_id = p_employee_id AND h.detachment_id IS NOT DISTINCT FROM p_detachment_id AND h.ended_on IS NULL;

  IF p_position IS NULL THEN RETURN; END IF;

  UPDATE public.supervisor_position_history h
     SET ended_on = NULL, end_reason = NULL, closed_by = NULL,
         source = CASE WHEN h.source IN ('manual', 'paper') THEN 'opening' ELSE h.source END
   WHERE h.id = (SELECT r.id FROM public.supervisor_position_history r
                  WHERE r.employee_id = p_employee_id AND r.detachment_id IS NOT DISTINCT FROM p_detachment_id
                    AND r.position = p_position AND r.ended_on = p_on AND NOT r.merged_away
                  ORDER BY r.started_on DESC NULLS LAST, r.id DESC LIMIT 1);
  IF FOUND THEN RETURN; END IF;

  INSERT INTO public.supervisor_position_history (employee_id, detachment_id, detachment_name, position, started_on, reason, source, created_by)
  SELECT p_employee_id, d.id, d.name, p_position, p_on, p_reason, 'app', v_actor
    FROM public.detachments d
   WHERE d.id = p_detachment_id;
END
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_history_move(uuid, uuid, text, date, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Bring one person + site in line with the roster as it stands now.
CREATE OR REPLACE FUNCTION public.supervisor_history_reconcile(p_employee_id uuid, p_detachment_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_today date;
  v_day   date;
  v_now   text;
  v_open text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = p_employee_id) THEN RETURN; END IF;   -- a deleted employee takes the rows along
  v_today := (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date;
  -- never after today: an employment stint may carry a later end date, and no period ends in the future
  v_day := least(public.supervisor_change_day(p_employee_id, v_today), v_today);

  -- first, always: a deleted site cascades to the roster and nulls the history's key, in either order
  IF EXISTS (SELECT 1 FROM public.supervisor_position_history h
              WHERE h.employee_id = p_employee_id AND h.detachment_id IS NULL AND h.ended_on IS NULL) THEN
    PERFORM public.supervisor_history_move(p_employee_id, NULL, NULL, v_day);
  END IF;
  IF p_detachment_id IS NULL THEN RETURN; END IF;

  SELECT nullif(ds.position, '') INTO v_now
    FROM public.detachment_supervisors ds WHERE ds.employee_id = p_employee_id AND ds.detachment_id = p_detachment_id;
  SELECT h.position INTO v_open
    FROM public.supervisor_position_history h
   WHERE h.employee_id = p_employee_id AND h.detachment_id = p_detachment_id AND h.ended_on IS NULL;
  IF v_now IS NOT DISTINCT FROM v_open THEN RETURN; END IF;

  PERFORM public.supervisor_history_move(p_employee_id, p_detachment_id, v_now, v_day);
END
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_history_reconcile(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The days on which two periods of one person + site both apply. A period with an unknown start counts as at least its last known day (an open one: today).
-- For a deleted site (NULL key) periods are compared by the stored site name.
CREATE OR REPLACE FUNCTION public.supervisor_doubled_days(p_employee_id uuid, p_detachment_id uuid)
RETURNS datemultirange
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  WITH p AS (
    SELECT h.id, h.detachment_name AS site,
           coalesce(h.started_on, h.ended_on - 1, (clock_timestamp() AT TIME ZONE 'Asia/Manila')::date) AS s,
           coalesce(h.ended_on, 'infinity'::date) AS e
      FROM public.supervisor_position_history h
     WHERE h.employee_id = p_employee_id AND h.detachment_id IS NOT DISTINCT FROM p_detachment_id
  )
  SELECT coalesce(range_agg(daterange(greatest(a.s, b.s), least(a.e, b.e))), '{}'::datemultirange)
    FROM p a
    JOIN p b ON a.id < b.id AND a.s < b.e AND b.s < a.e AND (p_detachment_id IS NOT NULL OR a.site = b.site)
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_doubled_days(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The one overlap check for every typed date: an edit may not add a day on which two periods apply. p_before is supervisor_doubled_days read before the edit, so
-- overlaps that were there already (a person who was on both of two merged sites) are not blamed on it. The trigger never runs this.
CREATE OR REPLACE FUNCTION public.supervisor_periods_ok(p_employee_id uuid, p_detachment_id uuid, p_before datemultirange)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT public.supervisor_doubled_days(p_employee_id, p_detachment_id) <@ p_before
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_periods_ok(uuid, uuid, datemultirange) FROM PUBLIC, anon, authenticated, service_role;

-- Two periods of the same position that touch are one period: the later row stays (it may be the open one) and takes the earlier one's beginning.
CREATE OR REPLACE FUNCTION public.supervisor_periods_normalize(p_employee_id uuid, p_detachment_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  a public.supervisor_position_history%ROWTYPE;
  v_later bigint;
BEGIN
  LOOP
    SELECT x.id INTO a.id
      FROM public.supervisor_position_history x
      JOIN public.supervisor_position_history y
        ON y.employee_id = x.employee_id AND y.detachment_id IS NOT DISTINCT FROM x.detachment_id AND y.id <> x.id
       AND y.started_on = x.ended_on AND y.position = x.position AND NOT y.merged_away
     WHERE x.employee_id = p_employee_id AND x.detachment_id IS NOT DISTINCT FROM p_detachment_id AND NOT x.merged_away
       AND (p_detachment_id IS NOT NULL OR x.detachment_name = y.detachment_name)
     ORDER BY x.ended_on, x.id
     LIMIT 1;
    EXIT WHEN NOT FOUND;
    SELECT * INTO a FROM public.supervisor_position_history x WHERE x.id = a.id;
    SELECT y.id INTO v_later
      FROM public.supervisor_position_history y
     WHERE y.employee_id = a.employee_id AND y.detachment_id IS NOT DISTINCT FROM a.detachment_id AND y.id <> a.id
       AND y.started_on = a.ended_on AND y.position = a.position AND NOT y.merged_away
       AND (a.detachment_id IS NOT NULL OR y.detachment_name = a.detachment_name)
     ORDER BY y.id LIMIT 1;
    DELETE FROM public.supervisor_position_history x WHERE x.id = a.id;
    UPDATE public.supervisor_position_history y
       SET started_on = a.started_on,
           reason = a.reason,
           source = CASE WHEN a.source IN ('manual', 'paper') AND y.source IN ('app', 'opening') THEN 'opening' ELSE a.source END,
           created_at = a.created_at,
           created_by = a.created_by,
           evidence_order_id = coalesce(a.evidence_order_id, y.evidence_order_id),
           corrected_by = auth.uid(),
           corrected_at = now()
     WHERE y.id = v_later;
  END LOOP;
END
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_periods_normalize(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- A correction of one period's dates. A boundary shared with the neighbouring period moves both. false = the move would turn a neighbour inside out (the caller
-- rolls back). The caller has checked that an open period stays open and runs supervisor_periods_ok afterwards.
-- For a deleted site (NULL key) a neighbour is one with the same stored site name.
CREATE OR REPLACE FUNCTION public.supervisor_period_correct(p_id bigint, p_started_on date, p_ended_on date)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  r public.supervisor_position_history%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.supervisor_position_history h WHERE h.id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  -- the period before: it ends where this one starts
  IF r.started_on IS NOT NULL AND p_started_on IS NOT NULL AND p_started_on <> r.started_on THEN
    IF EXISTS (SELECT 1 FROM public.supervisor_position_history n
                WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
                  AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
                  AND n.ended_on = r.started_on AND NOT n.merged_away AND n.started_on > p_started_on) THEN
      RETURN false;
    END IF;
    DELETE FROM public.supervisor_position_history n
     WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
       AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
       AND n.ended_on = r.started_on AND NOT n.merged_away AND n.started_on = p_started_on;
    UPDATE public.supervisor_position_history n
       SET ended_on = p_started_on, corrected_by = auth.uid(), corrected_at = now()
     WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
       AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
       AND n.ended_on = r.started_on AND NOT n.merged_away;
  END IF;

  -- the period after: it starts where this one ends
  IF r.ended_on IS NOT NULL AND p_ended_on IS NOT NULL AND p_ended_on <> r.ended_on THEN
    IF EXISTS (SELECT 1 FROM public.supervisor_position_history n
                WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
                  AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
                  AND n.started_on = r.ended_on AND NOT r.merged_away AND n.ended_on < p_ended_on) THEN
      RETURN false;
    END IF;
    DELETE FROM public.supervisor_position_history n
     WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
       AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
       AND n.started_on = r.ended_on AND NOT r.merged_away AND n.ended_on = p_ended_on;
    UPDATE public.supervisor_position_history n
       SET started_on = p_ended_on, corrected_by = auth.uid(), corrected_at = now()
     WHERE n.employee_id = r.employee_id AND n.detachment_id IS NOT DISTINCT FROM r.detachment_id AND n.id <> r.id
       AND (r.detachment_id IS NOT NULL OR n.detachment_name = r.detachment_name)
       AND n.started_on = r.ended_on AND NOT r.merged_away;
  END IF;

  IF p_started_on = p_ended_on THEN
    DELETE FROM public.supervisor_position_history h WHERE h.id = r.id;
  ELSE
    UPDATE public.supervisor_position_history h
       SET started_on = p_started_on, ended_on = p_ended_on, corrected_by = auth.uid(), corrected_at = now()
     WHERE h.id = r.id;
  END IF;
  PERFORM public.supervisor_periods_normalize(r.employee_id, r.detachment_id);
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_period_correct(bigint, date, date) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 4. the roster trigger ----------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.supervisor_position_history_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.supervisor_history_reconcile(OLD.employee_id, OLD.detachment_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.supervisor_history_reconcile(NEW.employee_id, NEW.detachment_id);
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION public.supervisor_position_history_sync() FROM PUBLIC, anon, authenticated, service_role;

-- ---- 5. the trigger and the opening rows, in one transaction -------------------------------------------------------------------------------------------------
-- The table lock keeps a roster save from committing between the two, so every assignment has exactly one of: an opening row, or the trigger.
-- The start date of an opening row is not known: the roster's created_at is rewritten by every save.
DO $opening$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE public.detachment_supervisors IN SHARE ROW EXCLUSIVE MODE;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.detachment_supervisors'::regclass AND tgname = 'zz_supervisor_position_history') THEN
    CREATE CONSTRAINT TRIGGER zz_supervisor_position_history
      AFTER INSERT OR DELETE OR UPDATE OF position, detachment_id, employee_id ON public.detachment_supervisors
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION public.supervisor_position_history_sync();
  END IF;

  INSERT INTO public.supervisor_position_history (employee_id, detachment_id, detachment_name, position, source)
  SELECT ds.employee_id, ds.detachment_id, d.name, ds.position, 'opening'
    FROM public.detachment_supervisors ds
    JOIN public.detachments d ON d.id = ds.detachment_id
   WHERE nullif(ds.position, '') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.supervisor_position_history h
                      WHERE h.employee_id = ds.employee_id AND h.detachment_id = ds.detachment_id AND h.ended_on IS NULL);
END
$opening$;

-- ---- 6. clear_permanent_out_assignments: the day a person left is now derived in one place (supervisor_change_day) -------------------------------------------
-- Patched in place on the live body: everything but the derivation block stays as it is. Every person it reads is permanently out, so the result is the same.
DO $patch$
DECLARE
  v_src  text;
  v_out  text;
  v_from int;
  v_to   int;
  v_head constant text := '    CROSS JOIN LATERAL (' || chr(10) || '      SELECT coalesce(' || chr(10) || '        (SELECT (max(h.changed_at)';
  v_tail constant text := '    ) out_on' || chr(10);
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.clear_permanent_out_assignments(jsonb)'::regprocedure;
  IF strpos(v_src, 'supervisor_change_day') > 0 THEN
    RAISE NOTICE 'supervisor_position_history: clear_permanent_out_assignments already patched, skipped';
    RETURN;
  END IF;
  v_from := strpos(v_src, v_head);
  v_to := strpos(v_src, v_tail);
  IF v_from = 0 OR v_to <= v_from THEN
    RAISE EXCEPTION 'supervisor_position_history: the derivation block of clear_permanent_out_assignments was not found; the function changed since this file was written; nothing changed';
  END IF;
  v_out := left(v_src, v_from - 1)
        || '    CROSS JOIN LATERAL (SELECT public.supervisor_change_day(e.id, v_today) AS day) out_on' || chr(10)
        || substr(v_src, v_to + length(v_tail));
  EXECUTE format($f$CREATE OR REPLACE FUNCTION public.clear_permanent_out_assignments(p_pairs jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS %L$f$, v_out);
END
$patch$;
REVOKE ALL ON FUNCTION public.clear_permanent_out_assignments(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.clear_permanent_out_assignments(jsonb) TO authenticated;
