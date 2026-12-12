-- Episodes table: one row per hire→exit tenure cycle per employee.
-- See docs/superpowers/specs/2026-05-28-employee-employment-episodes-design.md.
-- The canonical "open" marker is exit_reason IS NULL.
-- Legacy episodes (exit_reason='unknown_legacy') are CLOSED even with
-- NULL start_date and NULL end_date.

CREATE TABLE public.employee_employment_episodes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  guard_code    text,
  start_date    date,
  end_date      date,
  exit_reason   text
    CHECK (exit_reason IS NULL OR exit_reason IN (
      'resigned','dismissed','backout','awol_permanent','deceased',
      'unknown_legacy'
    )),
  detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  position      text,
  source        text NOT NULL
    CHECK (source IN ('movement','xls_import','manual','legacy_array')),
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,

  CONSTRAINT episodes_dates_sane
    CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);

CREATE UNIQUE INDEX episodes_one_open_per_employee
  ON public.employee_employment_episodes (employee_id)
  WHERE exit_reason IS NULL;

CREATE INDEX episodes_employee_history
  ON public.employee_employment_episodes (employee_id, start_date DESC NULLS LAST);

CREATE INDEX episodes_by_code
  ON public.employee_employment_episodes (guard_code)
  WHERE guard_code IS NOT NULL;

ALTER TABLE public.employee_employment_episodes ENABLE ROW LEVEL SECURITY;

-- Per CLAUDE.md 2026-10-30 GRANT default change
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_employment_episodes TO authenticated;
GRANT ALL ON public.employee_employment_episodes TO service_role;

CREATE POLICY "episodes: authenticated read"
  ON public.employee_employment_episodes
  FOR SELECT TO authenticated USING (true);

CREATE POLICY "episodes: admin write"
  ON public.employee_employment_episodes
  FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- ============================================================================
-- Trigger functions
-- ============================================================================

-- T1: open/close on status transitions
CREATE FUNCTION public._episode_lifecycle_on_status_change()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, CURRENT_DATE),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, COALESCE(NEW.start_date, CURRENT_DATE), 'movement');
  END IF;

  RETURN NEW;
END;
$fn$;

-- T2: keep open episode's guard_code in sync if admin edits it directly
CREATE FUNCTION public._episode_code_sync()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  UPDATE public.employee_employment_episodes
     SET guard_code = NEW.guard_code
   WHERE employee_id = NEW.id AND exit_reason IS NULL;
  RETURN NEW;
END;
$fn$;

-- T3: open the very first episode for a brand-new non-terminal guard
CREATE FUNCTION public._episode_open_on_insert()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
BEGIN
  IF NEW.employee_type = 'guard' AND NOT (NEW.status = ANY(v_terminal)) THEN
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, NEW.start_date, 'movement');
  END IF;
  RETURN NEW;
END;
$fn$;

-- T4: maintain employees.previous_guard_codes denormalized cache
CREATE FUNCTION public._sync_previous_guard_codes_from_episodes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_emp uuid := COALESCE(NEW.employee_id, OLD.employee_id);
BEGIN
  UPDATE public.employees e SET previous_guard_codes = (
    SELECT COALESCE(array_agg(DISTINCT ep.guard_code ORDER BY ep.guard_code DESC), '{}')
    FROM public.employee_employment_episodes ep
    WHERE ep.employee_id = v_emp
      AND ep.guard_code IS NOT NULL
      AND ep.guard_code <> COALESCE(e.guard_code, '')
      AND ep.exit_reason IS NOT NULL  -- closed episodes only
  )
  WHERE e.id = v_emp;
  RETURN COALESCE(NEW, OLD);
END;
$fn$;

-- ============================================================================
-- Triggers
-- ============================================================================

CREATE TRIGGER tr_employees_episode_lifecycle
  AFTER UPDATE OF status ON public.employees
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public._episode_lifecycle_on_status_change();

CREATE TRIGGER tr_employees_episode_code_sync
  AFTER UPDATE OF guard_code ON public.employees
  FOR EACH ROW
  WHEN (OLD.guard_code IS DISTINCT FROM NEW.guard_code)
  EXECUTE FUNCTION public._episode_code_sync();

CREATE TRIGGER tr_employees_episode_open_on_insert
  AFTER INSERT ON public.employees
  FOR EACH ROW
  EXECUTE FUNCTION public._episode_open_on_insert();

CREATE TRIGGER tr_episodes_sync_array
  AFTER INSERT OR UPDATE OR DELETE ON public.employee_employment_episodes
  FOR EACH ROW EXECUTE FUNCTION public._sync_previous_guard_codes_from_episodes();
