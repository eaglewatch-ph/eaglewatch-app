-- Resignation records, PR 1 (#2607): the register's new "Resignation letter" type, its filing identity, the automatic Pending Resignation label
-- and the guards around them. The type is seeded INACTIVE and the catalog guard refuses to switch it on until PR 2 ships
-- public.resignation_notice_run(date): after this migration alone nothing can be filed, no reminder exists and no label is written.
--
-- WHAT. (1) document_types: the seeded letter (key resignation_letter, requires_expiry = the LAST WORKING DAY, reminder_days {30,14,7},
-- is_active false) and a catalog guard (key / requires_expiry / reminder_days / delete locked; is_active false -> true refused until the
-- notice run exists). (2) non_conforming_tag_labels: the locked Pending Resignation label can no longer be deactivated (Demand counts
-- active labels only). (3) employee_resignation_epochs + five columns on employee_document_records: the employment epoch (it moves each time
-- status crosses the terminal boundary, in either direction) and the filing identity (filing_id / filing_epoch / filed_at / filing_site_id,
-- overdue_cycle). A filing is LIVE while the employee is not in a terminal status and the filing's epoch is the employee's current one; no
-- employment episode is read. (4) non_conforming_tags.source_filing_id + a partial UNIQUE index (<= 1 open Pending Resignation tag per
-- employee, any writer) + a provenance guard. (5) resignation_tag_reconcile (the one writer of the automatic tag), the BEFORE / AFTER triggers
-- on the register and the AFTER trigger on employees.status, and the wrapper doc201_manual_record_write_as (actor + lock order for the app).
--
-- LOCK ORDER (one rule): employee row -> letter row -> advisory lock -> tag rows / epoch row.
--   * Serialisation key: pg_advisory_xact_lock(hashtext('ew_resign:' || employee_id)), taken by resignation_lock(uuid) only.
--   * App letter writes go through doc201_manual_record_write_as: employee row FOR KEY SHARE first (it only conflicts with an employee
--     DELETE / key change, never with a status UPDATE, so it cannot close a cycle with the status trigger), then, when the payload's type or the
--     stored record's type is the letter, the advisory lock (two letter writes of one employee, e.g. delete vs insert, serialise before any
--     record / unique-index lock), THEN doc201_manual_record_write. A non-letter write never takes the advisory lock.
--   * edr_resignation_filing (BEFORE INSERT / UPDATE) and edr_resignation_delete_lock (BEFORE DELETE) take the advisory lock again (it is
--     re-entrant); the BEFORE UPDATE trigger runs after the record row is locked, so record -> advisory holds for every writer.
--   * tr_employees_resignation_epoch (AFTER UPDATE OF status) already holds the employee row; it takes the advisory lock, upserts the epoch row
--     and reconciles tags. It never touches a letter row, so there is no letter-row <-> advisory cycle with the writers above.
--   * Cascade skip: the AFTER DELETE trigger and the BEFORE DELETE lock return at once when the employee row is gone (an FK cascade from an
--     employee delete): no lock, no reconcile; the tags cascade away with the employee.
--   * Staff tag paths take NO advisory lock: the partial unique index is the backstop, so a staff write never waits on a resource the
--     reconcile holds.
--   * Residual (named, the 20270105100000 precedent): a hand-written SQL letter edit outside the wrapper racing an employee DELETE can still
--     deadlock; Postgres aborts one side (40P01), nothing is half-written. Proven in scripts/sql-arms/20270108100300-resignation-tag-race.mjs.
--   * Residual (accepted): staff can resolve the automatic tag by hand while the filing stays live; the next letter save re-adds it.
--
-- PRE-CHECK on production before applying (read-only, owner go for this migration; auto-applies after the merge):
--   select count(*) from document_types where key = 'resignation_letter';                                   -- 0 (the seed is safe)
--   select count(*) from (select employee_id from non_conforming_tags t join non_conforming_tag_labels l on l.id = t.label_id
--     where l.system_key = 'demand_pending_resignation' and t.resolved_at is null group by 1 having count(*) > 1) d;  -- 0 (the unique index)
-- Effect afterwards: the closing DO block below asserts the catalog, the bindings, the ACLs and the proconfig; verify the same on production.
-- BACKOUT: disable first, never drop data: ALTER TABLE ... DISABLE TRIGGER on the reconcile triggers; the type stays inactive; letters,
-- receipts and tags are kept.
-- replay-ok: the preflight raises only on a foreign letter row, a missing / inactive locked label or duplicate open tags; from zero the label exists (20260505180000 seeds it, 20261006160000 keys it) and the other two are absent.
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 1. Preflight, then the seeded type (INACTIVE)
-- ---------------------------------------------------------------------------------------------------------------------------------------
DO $pre$
DECLARE
  v_row  record;
  v_dups int;
BEGIN
  SELECT dt.requires_expiry, dt.reminder_days INTO v_row FROM public.document_types dt WHERE dt.key = 'resignation_letter';
  IF FOUND AND (v_row.requires_expiry IS NOT TRUE OR v_row.reminder_days IS DISTINCT FROM ARRAY[30, 14, 7]) THEN
    RAISE EXCEPTION 'resignation preflight: a foreign resignation_letter type exists with other settings';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.non_conforming_tag_labels l WHERE l.system_key = 'demand_pending_resignation' AND l.active) THEN
    RAISE EXCEPTION 'resignation preflight: the locked Pending Resignation label is missing or inactive';
  END IF;
  SELECT count(*) INTO v_dups FROM (
    SELECT t.employee_id FROM public.non_conforming_tags t
      JOIN public.non_conforming_tag_labels l ON l.id = t.label_id
     WHERE l.system_key = 'demand_pending_resignation' AND t.resolved_at IS NULL
     GROUP BY t.employee_id HAVING count(*) > 1) d;
  IF v_dups > 0 THEN
    RAISE EXCEPTION 'resignation preflight: % employee(s) have more than one open Pending Resignation tag', v_dups;
  END IF;
END
$pre$;

INSERT INTO public.document_types
  (key, label, default_validity_months, requires_expiry, is_required, applies_to, reminder_days, sort_order, is_active)
VALUES
  ('resignation_letter', 'Resignation letter', NULL, true, false, 'all', ARRAY[30, 14, 7], 900, false)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 2. The employment epoch and the filing identity (tables / columns first: the functions below name them)
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_resignation_epochs (
  employee_id  uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  epoch        int  NOT NULL DEFAULT 0,
  last_exit_at timestamptz
);
ALTER TABLE public.employee_resignation_epochs ENABLE ROW LEVEL SECURITY;
-- Born closed: active admin-tier sessions read through the policy below (epoch numbers reveal nothing the register does not); the
-- service role reads too; nobody writes except the DEFINER status trigger.
REVOKE ALL ON public.employee_resignation_epochs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.employee_resignation_epochs TO authenticated;
GRANT SELECT ON public.employee_resignation_epochs TO service_role;

DO $pol$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_resignation_epochs'
                 AND policyname = 'employee_resignation_epochs: admin tier read') THEN
    CREATE POLICY "employee_resignation_epochs: admin tier read" ON public.employee_resignation_epochs
      FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));
  END IF;
END
$pol$;

ALTER TABLE public.employee_document_records
  ADD COLUMN IF NOT EXISTS filing_id      uuid,
  ADD COLUMN IF NOT EXISTS filing_epoch   int,
  ADD COLUMN IF NOT EXISTS filed_at       timestamptz,
  ADD COLUMN IF NOT EXISTS filing_site_id uuid,   -- a snapshot of employees.detachment_id at filing time: no FK, kept if the site is later removed
  ADD COLUMN IF NOT EXISTS overdue_cycle  int NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_edr_filing_id ON public.employee_document_records (filing_id) WHERE filing_id IS NOT NULL;

ALTER TABLE public.non_conforming_tags ADD COLUMN IF NOT EXISTS source_filing_id uuid;   -- the letter's filing_id; no FK

-- DB backstop: at most ONE open Pending Resignation tag per employee, manual or automatic, in any commit order. The label id is looked up
-- at apply time (a literal in the index predicate).
DO $idx$
DECLARE
  v_label uuid;
BEGIN
  SELECT l.id INTO v_label FROM public.non_conforming_tag_labels l WHERE l.system_key = 'demand_pending_resignation';
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS nct_one_open_pending_resignation ON public.non_conforming_tags (employee_id) WHERE resolved_at IS NULL AND label_id = %L',
    v_label);
END
$idx$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 3. Small helpers (all internal: EXECUTE for nobody; the DEFINER callers run as the owner)
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resignation_letter_type_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT dt.id FROM public.document_types dt WHERE dt.key = 'resignation_letter';
$$;

CREATE OR REPLACE FUNCTION public.resignation_label_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT l.id FROM public.non_conforming_tag_labels l WHERE l.system_key = 'demand_pending_resignation';
$$;

-- The five terminal employee statuses (the set _episode_lifecycle_on_status_change uses).
CREATE OR REPLACE FUNCTION public.resignation_status_is_terminal(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT COALESCE(p_status = ANY (ARRAY['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased']), false);
$$;

-- The per-employee serialisation key (see LOCK ORDER). Transaction-scoped and re-entrant.
CREATE OR REPLACE FUNCTION public.resignation_lock(p_employee_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ew_resign:' || p_employee_id::text));
$$;

-- Who a tag change is attributed to: the signed-in user, else the actor the wrapper set for this call, else the system actor.
CREATE OR REPLACE FUNCTION public.resignation_actor()
RETURNS uuid
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  SELECT COALESCE(auth.uid(), NULLIF(current_setting('ew.actor', true), '')::uuid, '00000000-0000-0000-0000-0000000005a5'::uuid);
$$;

-- LIVE: a letter with a filing, of an employee who is not in a terminal status, filed in the employee's current epoch. Reads employees.status
-- and the epoch table only (no episode), so episode inserts / repairs / deletes cannot change it.
CREATE OR REPLACE FUNCTION public.resignation_filing_live(p_rec public.employee_document_records)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT p_rec.filing_id IS NOT NULL
     AND p_rec.document_type_id = (SELECT dt.id FROM public.document_types dt WHERE dt.key = 'resignation_letter')
     AND EXISTS (SELECT 1 FROM public.employees e
                  WHERE e.id = p_rec.employee_id AND NOT public.resignation_status_is_terminal(e.status))
     AND p_rec.filing_epoch IS NOT DISTINCT FROM COALESCE(
           (SELECT x.epoch FROM public.employee_resignation_epochs x WHERE x.employee_id = p_rec.employee_id), 0);
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 4. Guards: the catalog row and the locked label
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.document_types_resignation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.key IS DISTINCT FROM 'resignation_letter' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'resignation_type_locked' USING ERRCODE = '22023';
  END IF;
  IF NEW.key IS DISTINCT FROM OLD.key
     OR NEW.requires_expiry IS DISTINCT FROM OLD.requires_expiry
     OR NEW.reminder_days IS DISTINCT FROM OLD.reminder_days THEN
    RAISE EXCEPTION 'resignation_type_locked' USING ERRCODE = '22023';
  END IF;
  -- PR 1 alone can never be switched on: the reminders (PR 2) must exist first.
  IF NEW.is_active IS TRUE AND OLD.is_active IS NOT TRUE
     AND to_regprocedure('public.resignation_notice_run(date)') IS NULL THEN
    RAISE EXCEPTION 'resignation_type_not_ready' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS document_types_resignation_guard ON public.document_types;
CREATE TRIGGER document_types_resignation_guard
  BEFORE UPDATE OR DELETE ON public.document_types
  FOR EACH ROW EXECUTE FUNCTION public.document_types_resignation_guard();

-- Demand counts active labels only: a deactivated Pending Resignation label would silently drop every letter from the Demand Chart.
CREATE OR REPLACE FUNCTION public.nct_label_required_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- the id is locked too: the one-open-tag index names it as a literal, while the reconcile looks it up by system_key on every call
  IF OLD.system_key = 'demand_pending_resignation' AND (NEW.active IS NOT TRUE OR NEW.id IS DISTINCT FROM OLD.id) THEN
    RAISE EXCEPTION 'nct_label_required' USING ERRCODE = '22023', HINT = 'The Pending Resignation label is used by resignation letters and the Demand Chart.';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS nct_label_required_guard ON public.non_conforming_tag_labels;
CREATE TRIGGER nct_label_required_guard
  BEFORE UPDATE ON public.non_conforming_tag_labels
  FOR EACH ROW EXECUTE FUNCTION public.nct_label_required_guard();

-- Provenance: only the reconcile (DEFINER, so current_user is the table owner) may set or change source_filing_id; a staff relabel of an
-- automatic tag hands it over to staff (source NULL). SECURITY INVOKER ON PURPOSE: it writes nothing, and current_user must be the caller.
CREATE OR REPLACE FUNCTION public.nct_source_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_owner boolean := current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID);
BEGIN
  IF NEW.source_filing_id IS NOT NULL AND NOT v_owner
     AND (TG_OP = 'INSERT' OR NEW.source_filing_id IS DISTINCT FROM OLD.source_filing_id) THEN
    RAISE EXCEPTION 'nct_source_forbidden' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND NOT v_owner AND NEW.source_filing_id IS NOT NULL AND NEW.label_id IS DISTINCT FROM OLD.label_id THEN
    NEW.source_filing_id := NULL;
  END IF;
  -- staff never detach an automatic tag from its filing without relabelling it: a tag left open with no source is never resolved by the
  -- reconcile (the Demand Chart would keep counting the guard after the letter is gone). The relabel above is the only hand-over.
  IF TG_OP = 'UPDATE' AND NOT v_owner AND OLD.source_filing_id IS NOT NULL AND NEW.source_filing_id IS NULL
     AND NEW.label_id IS NOT DISTINCT FROM OLD.label_id THEN
    RAISE EXCEPTION 'nct_source_forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

-- An automatic tag (source_filing_id set) is never reopened by hand: the letter is what drives it, and filing the letter again is what brings the tag
-- back (the reconcile adds a new one). A hand reopen would leave an open tag on a guard whose letter is gone, not live, or another guard's. The
-- trigger's WHEN clause below selects exactly that reopen, so the body only refuses. SECURITY INVOKER: it reads nothing.
CREATE OR REPLACE FUNCTION public.nct_reopen_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'nct_reopen_forbidden' USING ERRCODE = '42501', HINT = 'This tag follows the resignation letter; file the letter again instead.';
END
$$;

DROP TRIGGER IF EXISTS nct_reopen_guard ON public.non_conforming_tags;
CREATE TRIGGER nct_reopen_guard
  BEFORE UPDATE ON public.non_conforming_tags
  FOR EACH ROW WHEN (OLD.resolved_at IS NOT NULL AND NEW.resolved_at IS NULL AND NEW.source_filing_id IS NOT NULL)
  EXECUTE FUNCTION public.nct_reopen_guard();

DROP TRIGGER IF EXISTS nct_source_guard ON public.non_conforming_tags;
CREATE TRIGGER nct_source_guard
  BEFORE INSERT OR UPDATE ON public.non_conforming_tags
  FOR EACH ROW EXECUTE FUNCTION public.nct_source_guard();

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 5. The tag reconcile: the one writer of the automatic Pending Resignation tag
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resignation_tag_reconcile(p_employee_id uuid, p_actor uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor  uuid := COALESCE(p_actor, public.resignation_actor());
  v_label  uuid := public.resignation_label_id();
  v_letter uuid := public.resignation_letter_type_id();
  v_filing uuid;
BEGIN
  IF v_label IS NULL OR v_letter IS NULL THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = p_employee_id) THEN RETURN; END IF;   -- the employee is gone: its tags cascade away

  PERFORM public.resignation_lock(p_employee_id);
  -- the lock wait may have outlived the employee (a delete committed meanwhile): a new statement, a new snapshot
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = p_employee_id) THEN RETURN; END IF;

  -- desired = a live filing exists (unique (employee, type): at most one)
  SELECT r.filing_id INTO v_filing
    FROM public.employee_document_records r
   WHERE r.employee_id = p_employee_id AND r.document_type_id = v_letter AND public.resignation_filing_live(r);

  IF v_filing IS NOT NULL THEN
    -- an open automatic tag of a DIFFERENT filing of this employee (an old filing, now not live) is resolved first
    UPDATE public.non_conforming_tags t
       SET resolved_at = now(), resolved_by = v_actor
     WHERE t.employee_id = p_employee_id AND t.label_id = v_label AND t.resolved_at IS NULL
       AND t.source_filing_id IS NOT NULL AND t.source_filing_id IS DISTINCT FROM v_filing;
    -- a hand-added / relabelled open tag (or this filing's own) holds the unique index: DO NOTHING, never a duplicate
    INSERT INTO public.non_conforming_tags (employee_id, label_id, tag_date, tagged_by, remarks, source_filing_id)
    VALUES (p_employee_id, v_label, (now() AT TIME ZONE 'Asia/Manila')::date, v_actor, 'Added automatically from the resignation letter', v_filing)
    ON CONFLICT DO NOTHING;
  ELSE
    -- resolve only what a letter added: employee + this label + open + a source filing. Hand tags and relabelled ones are never touched.
    UPDATE public.non_conforming_tags t
       SET resolved_at = now(), resolved_by = v_actor
     WHERE t.employee_id = p_employee_id AND t.label_id = v_label AND t.resolved_at IS NULL AND t.source_filing_id IS NOT NULL;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 6. Triggers on the register and on employees.status
-- ---------------------------------------------------------------------------------------------------------------------------------------
-- BEFORE INSERT OR UPDATE OF document_type_id, expiry_date: the filing rules. DEFINER: it reads the epoch table (RLS) and employees.
CREATE OR REPLACE FUNCTION public.edr_resignation_filing()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_letter     uuid := public.resignation_letter_type_id();
  v_new_letter boolean;
  v_old_letter boolean;
  v_today      date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_status     text;
  v_site       uuid;
  v_epoch      int;
  v_event      text;   -- 'new' | 'correction' | NULL (no filing event)
BEGIN
  IF v_letter IS NULL THEN RETURN NEW; END IF;
  v_new_letter := NEW.document_type_id = v_letter;
  v_old_letter := false;
  IF TG_OP = 'UPDATE' THEN v_old_letter := OLD.document_type_id = v_letter; END IF;
  IF NOT v_new_letter AND NOT v_old_letter THEN RETURN NEW; END IF;

  PERFORM public.resignation_lock(NEW.employee_id);

  -- a record never changes type TO or FROM the letter: its scan lives in a type folder (admin-only for the letter) and its filing identity belongs
  -- to the letter, so the app says "delete the letter and file it again"
  IF TG_OP = 'UPDATE' AND v_new_letter IS DISTINCT FROM v_old_letter THEN
    RAISE EXCEPTION 'resignation_type_change_forbidden' USING ERRCODE = '22023';
  END IF;

  IF NEW.expiry_date IS NULL THEN
    RAISE EXCEPTION 'resignation_last_day_required' USING ERRCODE = '22023';
  END IF;

  SELECT e.status, e.detachment_id INTO v_status, v_site FROM public.employees e WHERE e.id = NEW.employee_id;
  v_epoch := COALESCE((SELECT x.epoch FROM public.employee_resignation_epochs x WHERE x.employee_id = NEW.employee_id), 0);

  IF NOT v_old_letter THEN
    v_event := 'new';                                                   -- INSERT of a letter
  ELSIF public.resignation_filing_live(OLD) THEN
    IF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date THEN v_event := 'correction'; END IF;
  ELSIF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date THEN
    v_event := 'new';                                                   -- the last day changed on a letter that is not live
  ELSIF NOT public.resignation_status_is_terminal(v_status) AND NEW.expiry_date >= v_today THEN
    v_event := 'new';                                                   -- an unchanged re-save of a FUTURE last day revives a letter a mistaken exit killed
  END IF;                                                               -- (a PAST last day on a dead letter stays dead: a real rehire's old letter)

  IF v_event IS NOT NULL AND NOT COALESCE((SELECT dt.is_active FROM public.document_types dt WHERE dt.id = v_letter), false) THEN
    RAISE EXCEPTION 'resignation_type_inactive' USING ERRCODE = '22023';
  END IF;

  IF v_event = 'new' THEN
    NEW.filing_id := gen_random_uuid(); NEW.filed_at := now(); NEW.filing_epoch := v_epoch;
    NEW.filing_site_id := v_site; NEW.overdue_cycle := 0;
  ELSIF v_event = 'correction' THEN
    NEW.filing_id := OLD.filing_id; NEW.filed_at := OLD.filed_at; NEW.filing_epoch := OLD.filing_epoch;
    NEW.filing_site_id := COALESCE(v_site, OLD.filing_site_id);
    -- ruling (e): a last day moved from the past to today-or-later opens one more overdue alert
    NEW.overdue_cycle := OLD.overdue_cycle + CASE WHEN OLD.expiry_date < v_today AND NEW.expiry_date >= v_today THEN 1 ELSE 0 END;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS edr_resignation_filing ON public.employee_document_records;
CREATE TRIGGER edr_resignation_filing
  BEFORE INSERT OR UPDATE OF document_type_id, expiry_date ON public.employee_document_records
  FOR EACH ROW EXECUTE FUNCTION public.edr_resignation_filing();

-- BEFORE DELETE of a letter row: the advisory lock, before the row goes. Skipped for an employee delete's FK cascade (employee row gone).
CREATE OR REPLACE FUNCTION public.edr_resignation_delete_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.document_type_id IS DISTINCT FROM public.resignation_letter_type_id() THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = OLD.employee_id) THEN RETURN OLD; END IF;
  PERFORM public.resignation_lock(OLD.employee_id);
  RETURN OLD;
END
$$;

DROP TRIGGER IF EXISTS edr_resignation_delete_lock ON public.employee_document_records;
CREATE TRIGGER edr_resignation_delete_lock
  BEFORE DELETE ON public.employee_document_records
  FOR EACH ROW EXECUTE FUNCTION public.edr_resignation_delete_lock();

-- AFTER INSERT / DELETE / UPDATE OF document_type_id, expiry_date: reconcile when either side is the letter type.
CREATE OR REPLACE FUNCTION public.edr_resignation_reconcile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_letter     uuid := public.resignation_letter_type_id();
  v_old_letter boolean;
BEGIN
  IF v_letter IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.document_type_id IS DISTINCT FROM v_letter THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = OLD.employee_id) THEN RETURN NULL; END IF;   -- cascade skip
    PERFORM public.resignation_tag_reconcile(OLD.employee_id, public.resignation_actor());
  ELSE
    v_old_letter := false;
    IF TG_OP = 'UPDATE' THEN v_old_letter := OLD.document_type_id = v_letter; END IF;
    IF NEW.document_type_id IS DISTINCT FROM v_letter AND NOT v_old_letter THEN RETURN NULL; END IF;
    PERFORM public.resignation_tag_reconcile(NEW.employee_id, public.resignation_actor());
  END IF;
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS edr_resignation_reconcile ON public.employee_document_records;
CREATE TRIGGER edr_resignation_reconcile
  AFTER INSERT OR DELETE OR UPDATE OF document_type_id, expiry_date ON public.employee_document_records
  FOR EACH ROW EXECUTE FUNCTION public.edr_resignation_reconcile();

-- AFTER UPDATE OF status ON employees WHEN status changed: the epoch moves each time status crosses the terminal boundary (exit, rehire, exit
-- undo), then the tags follow. The nested employees updates inside _episode_lifecycle_on_status_change do not change status: this fires once.
CREATE OR REPLACE FUNCTION public.employees_resignation_epoch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_was boolean := public.resignation_status_is_terminal(OLD.status);
  v_is  boolean := public.resignation_status_is_terminal(NEW.status);
BEGIN
  IF v_was IS NOT DISTINCT FROM v_is THEN RETURN NULL; END IF;
  PERFORM public.resignation_lock(NEW.id);
  INSERT INTO public.employee_resignation_epochs AS x (employee_id, epoch, last_exit_at)
  VALUES (NEW.id, 1, CASE WHEN v_is THEN now() END)
  ON CONFLICT (employee_id) DO UPDATE
     SET epoch = x.epoch + 1,
         last_exit_at = CASE WHEN v_is THEN now() ELSE x.last_exit_at END;
  PERFORM public.resignation_tag_reconcile(NEW.id, public.resignation_actor());
  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS tr_employees_resignation_epoch ON public.employees;
CREATE TRIGGER tr_employees_resignation_epoch
  AFTER UPDATE OF status ON public.employees
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.employees_resignation_epoch();

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 7. The wrapper the app calls: employee row lock -> (letter writes) advisory lock -> the unchanged writer, with the actor
-- ---------------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_manual_record_write_as(p jsonb, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '10s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_op      text := p->>'op';
  v_letter  uuid := public.resignation_letter_type_id();
  v_emp     uuid;
  v_stored  uuid;
  v_new     uuid := (p->'row'->>'document_type_id')::uuid;
  v_have_emp boolean := false;
  v_result  jsonb;
BEGIN
  IF v_op = 'insert' THEN
    v_emp := (p->>'employee_id')::uuid;
  ELSIF v_op IN ('update', 'delete') THEN
    -- the record's employee never changes: a plain read decides which employee row to lock
    SELECT r.employee_id INTO v_emp FROM public.employee_document_records r WHERE r.id = (p->>'id')::uuid;
  END IF;

  IF v_emp IS NOT NULL THEN
    -- employee row FIRST. KEY SHARE conflicts only with an employee delete / key change, never with a status UPDATE. An employee that is
    -- gone (a delete committed while this call waited) is not an error here: the writer below finds nothing to change.
    PERFORM 1 FROM public.employees e WHERE e.id = v_emp FOR KEY SHARE;
    v_have_emp := FOUND;
    IF v_have_emp AND v_op IN ('update', 'delete') THEN
      SELECT r.document_type_id INTO v_stored FROM public.employee_document_records r WHERE r.id = (p->>'id')::uuid;
    END IF;
    -- letter writes only: two letter writes of one employee serialise here, before any record / unique-index lock
    IF v_have_emp AND v_letter IS NOT NULL AND (v_new = v_letter OR v_stored = v_letter) THEN
      PERFORM public.resignation_lock(v_emp);
      -- the liveness the editor saw (p.seen_letter_live) must still be the stored one: an exit + rehire between the dialog opening and the save
      -- moves the employment epoch without moving the generation, and a remarks-only save of a future last day would otherwise mint a NEW
      -- filing + tag (the revival rule below). A miss is the same {row: null} as any other compare-and-swap miss. Absent key = no check.
      IF v_op = 'update' AND v_stored = v_letter AND p ? 'seen_letter_live' THEN
        IF (p->>'seen_letter_live')::boolean IS DISTINCT FROM
           (SELECT public.resignation_filing_live(r) FROM public.employee_document_records r WHERE r.id = (p->>'id')::uuid) THEN
          RETURN jsonb_build_object('row', NULL, 'events', 0);
        END IF;
      END IF;
    END IF;
  END IF;

  -- the actor for every tag the triggers write in THIS call; cleared right after so it can never leak into a reused transaction
  PERFORM set_config('ew.actor', COALESCE(p_actor::text, ''), true);
  v_result := public.doc201_manual_record_write(p);
  PERFORM set_config('ew.actor', '', true);
  RETURN v_result;
END
$$;

COMMENT ON FUNCTION public.doc201_manual_record_write_as(jsonb, uuid) IS
  'The app''s entry to doc201_manual_record_write (#2607): locks the employee row (KEY SHARE), takes the resignation advisory lock when the payload or the stored record is the resignation letter, sets the actor (ew.actor, transaction-local, cleared after the call) for the tags the triggers write, misses (row null) a letter update whose seen_letter_live differs from the stored liveness, then calls the unchanged writer. Service role only.';
COMMENT ON FUNCTION public.resignation_tag_reconcile(uuid, uuid) IS
  'The one writer of the automatic Pending Resignation tag (#2607): under the per-employee advisory lock, a live letter filing adds one open tag (ON CONFLICT DO NOTHING), no live filing resolves only tags a letter added (source_filing_id). Triggers only: EXECUTE for nobody.';
COMMENT ON TABLE public.employee_resignation_epochs IS
  'Employment epoch per employee (#2607): bumped by tr_employees_resignation_epoch each time status crosses the terminal boundary. A missing row = epoch 0. Written only by that DEFINER trigger.';

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 8. ACLs: every new function is closed; only the wrapper opens to the service role
-- ---------------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.resignation_letter_type_id()                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_label_id()                        FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_status_is_terminal(text)          FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_lock(uuid)                        FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_actor()                           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_filing_live(public.employee_document_records) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.document_types_resignation_guard()           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.nct_label_required_guard()                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.nct_source_guard()                            FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.nct_reopen_guard()                            FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.resignation_tag_reconcile(uuid, uuid)         FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.edr_resignation_filing()                      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.edr_resignation_delete_lock()                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.edr_resignation_reconcile()                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.employees_resignation_epoch()                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.doc201_manual_record_write_as(jsonb, uuid)    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write_as(jsonb, uuid) TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 8b. Letter-only read scope (R1-B1): the audit snapshots and the stored scans of a resignation letter are for active admin-tier sessions.
--     Every other document type keeps today's policies exactly (a wider exposure for all types is filed separately).
-- ---------------------------------------------------------------------------------------------------------------------------------------
-- The audit trigger copies the whole letter row (last working day, remarks, file name, storage path) into employee_document_records_audit,
-- whose read policy admitted every authenticated account. A row that touches the letter type (before or after) is now admin-tier only.
DROP POLICY IF EXISTS edr_audit_read ON public.employee_document_records_audit;
CREATE POLICY edr_audit_read ON public.employee_document_records_audit
  FOR SELECT TO authenticated
  USING (
    NOT EXISTS (SELECT 1 FROM public.document_types dt
                 WHERE dt.key = 'resignation_letter' AND dt.id::text IN (new_row->>'document_type_id', old_row->>'document_type_id'))
    OR ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
  );

-- Scans: the object key is <employee id>/<document type id>/<uuid>-<name> (buildDocumentObjectKey), so the type is the second folder.
-- The supervisor arm (any active supervisor, every detachment) no longer reaches a letter scan; admin-tier is unchanged.
DO $stor$
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  DROP POLICY IF EXISTS "employee_documents_obj_select" ON storage."objects";
  CREATE POLICY "employee_documents_obj_select" ON storage."objects"
      AS PERMISSIVE FOR SELECT TO authenticated
      USING ((bucket_id = 'employee-documents'::text) AND (SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR (
        EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[])
        AND NOT EXISTS (SELECT 1 FROM public.document_types dt WHERE dt.key = 'resignation_letter' AND dt.id::text = (storage.foldername(name))[2]))));
END
$stor$;

-- ---------------------------------------------------------------------------------------------------------------------------------------
-- 9. Closing assertions (catalog facts; nothing here depends on production data)
-- ---------------------------------------------------------------------------------------------------------------------------------------
DO $post$
DECLARE
  v_problems text[] := '{}';
  v_fn       text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.document_types dt WHERE dt.key = 'resignation_letter' AND dt.requires_expiry
                   AND dt.reminder_days = ARRAY[30, 14, 7] AND dt.is_active IS FALSE) THEN
    v_problems := v_problems || 'seeded resignation_letter row (active false, requires_expiry, {30,14,7})'::text;
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'employee_document_records'
        AND column_name IN ('filing_id', 'filing_epoch', 'filed_at', 'filing_site_id', 'overdue_cycle')) <> 5 THEN
    v_problems := v_problems || 'the five filing columns'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'non_conforming_tags' AND column_name = 'source_filing_id') THEN
    v_problems := v_problems || 'non_conforming_tags.source_filing_id'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.employee_resignation_epochs'::regclass AND c.relrowsecurity) THEN
    v_problems := v_problems || 'epoch table RLS on'::text;
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_resignation_epochs') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_resignation_epochs'
                      AND policyname = 'employee_resignation_epochs: admin tier read' AND cmd = 'SELECT' AND qual LIKE '%is_admin_tier%') THEN
    v_problems := v_problems || 'epoch table: exactly one SELECT policy on is_admin_tier'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'nct_one_open_pending_resignation' AND indexdef LIKE 'CREATE UNIQUE%') THEN
    v_problems := v_problems || 'unique index nct_one_open_pending_resignation'::text;
  END IF;
  FOR v_fn IN SELECT unnest(ARRAY[
      'document_types|document_types_resignation_guard', 'non_conforming_tag_labels|nct_label_required_guard',
      'non_conforming_tags|nct_source_guard', 'non_conforming_tags|nct_reopen_guard', 'employee_document_records|edr_resignation_filing',
      'employee_document_records|edr_resignation_delete_lock', 'employee_document_records|edr_resignation_reconcile',
      'employees|tr_employees_resignation_epoch']) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger tg WHERE tg.tgrelid = ('public.' || split_part(v_fn, '|', 1))::regclass
                     AND tg.tgname = split_part(v_fn, '|', 2) AND tg.tgenabled = 'O' AND NOT tg.tgisinternal) THEN
      v_problems := v_problems || ('enabled trigger ' || v_fn);
    END IF;
  END LOOP;
  -- DEFINER where the plan says so (the writers), INVOKER on the provenance guard (it writes nothing; current_user must be the caller)
  IF NOT (SELECT bool_and(p.prosecdef) FROM pg_proc p WHERE p.oid IN (
            'public.resignation_tag_reconcile(uuid,uuid)'::regprocedure, 'public.edr_resignation_filing()'::regprocedure,
            'public.edr_resignation_delete_lock()'::regprocedure, 'public.edr_resignation_reconcile()'::regprocedure,
            'public.employees_resignation_epoch()'::regprocedure, 'public.doc201_manual_record_write_as(jsonb,uuid)'::regprocedure)) THEN
    v_problems := v_problems || 'prosecdef on the reconcile, the triggers and the wrapper'::text;
  END IF;
  IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = 'public.nct_source_guard()'::regprocedure) THEN
    v_problems := v_problems || 'nct_source_guard must be SECURITY INVOKER'::text;
  END IF;
  IF NOT (SELECT bool_and(p.proconfig @> ARRAY['search_path=public']) FROM pg_proc p WHERE p.oid IN (
            'public.resignation_tag_reconcile(uuid,uuid)'::regprocedure, 'public.edr_resignation_filing()'::regprocedure,
            'public.edr_resignation_delete_lock()'::regprocedure, 'public.edr_resignation_reconcile()'::regprocedure,
            'public.employees_resignation_epoch()'::regprocedure, 'public.doc201_manual_record_write_as(jsonb,uuid)'::regprocedure,
            'public.nct_source_guard()'::regprocedure, 'public.nct_reopen_guard()'::regprocedure)) THEN
    v_problems := v_problems || 'search_path pinned'::text;
  END IF;
  IF has_function_privilege('anon', 'public.resignation_tag_reconcile(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.resignation_tag_reconcile(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.resignation_tag_reconcile(uuid,uuid)', 'EXECUTE') THEN
    v_problems := v_problems || 'reconcile EXECUTE must be closed for anon / authenticated / service_role'::text;
  END IF;
  IF has_function_privilege('anon', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_manual_record_write_as(jsonb,uuid)', 'EXECUTE') THEN
    v_problems := v_problems || 'wrapper EXECUTE must be service_role only'::text;
  END IF;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'resignation filing migration postconditions failed: %', array_to_string(v_problems, '; ');
  END IF;
END
$post$;
