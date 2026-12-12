-- uniform_releases — per-line-item uniform issuance/return log (Sprint 6 PR2).
-- A row = one issued item; "return" sets returned_at/return_condition on the
-- same row. An AFTER trigger keeps employees.latest_uniform_release synced to
-- MAX(issued_at) so the dashboard "pending uniform" card is accurate.

CREATE TABLE IF NOT EXISTS public.uniform_releases (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id        uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  item_name          text NOT NULL,
  item_category      text,
  size               text,
  quantity           integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_value         numeric(10,2),
  issued_at          date NOT NULL,
  issued_by          uuid REFERENCES profiles(id),
  condition_on_issue text,
  returned_at        date,
  return_condition   text,
  remarks            text,
  attachment_url     text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid REFERENCES profiles(id),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS uniform_releases_employee_id_idx
  ON public.uniform_releases(employee_id, issued_at DESC);

ALTER TABLE public.uniform_releases ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.uniform_releases TO authenticated;
GRANT ALL ON public.uniform_releases TO service_role;

-- RLS — mirror employee_memorandums / PR1 HR tables:
-- SELECT: admin/supervisor/accounting · write: admin only · is_active_user() AND-ed in.
CREATE POLICY uniform_releases_select ON public.uniform_releases
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));
CREATE POLICY uniform_releases_insert ON public.uniform_releases
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY uniform_releases_update ON public.uniform_releases
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin']::text[])));
CREATE POLICY uniform_releases_delete ON public.uniform_releases
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (
    SELECT 1 FROM profiles p WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin']::text[])));

-- updated_at touch trigger (pinned search_path).
CREATE OR REPLACE FUNCTION public.uniform_releases_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS uniform_releases_touch_updated_at_trg ON public.uniform_releases;
CREATE TRIGGER uniform_releases_touch_updated_at_trg
  BEFORE UPDATE ON public.uniform_releases
  FOR EACH ROW EXECUTE FUNCTION public.uniform_releases_touch_updated_at();

-- Sync employees.latest_uniform_release = MAX(issued_at) per affected employee.
-- SECURITY DEFINER (DTR-fix discipline): runs as owner so the UPDATE on
-- employees succeeds regardless of the writer's employees-RLS. Recomputes for
-- NEW.employee_id and, if the row moved employees or was deleted, OLD.employee_id.
-- NOTE: every trigger on employees is column-scoped (UPDATE OF <named cols>) or
-- INSERT-only and none name latest_uniform_release, so this UPDATE fires none of
-- them (no full_name parts-less guard, no name/status audit, no offboard hook).
CREATE OR REPLACE FUNCTION public.sync_latest_uniform_release()
RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF (TG_OP <> 'DELETE') THEN
    UPDATE public.employees e
       SET latest_uniform_release = (
         SELECT MAX(ur.issued_at) FROM public.uniform_releases ur
          WHERE ur.employee_id = NEW.employee_id)
     WHERE e.id = NEW.employee_id;
  END IF;
  IF (TG_OP <> 'INSERT' AND OLD.employee_id IS DISTINCT FROM NEW.employee_id) THEN
    UPDATE public.employees e
       SET latest_uniform_release = (
         SELECT MAX(ur.issued_at) FROM public.uniform_releases ur
          WHERE ur.employee_id = OLD.employee_id)
     WHERE e.id = OLD.employee_id;
  END IF;
  RETURN NULL;
END;
$$;
-- Lock the trigger fn down to postgres + service_role only. Supabase auto-grants
-- EXECUTE on new public functions to anon+authenticated (separate from the
-- PUBLIC default), so revoke all three to clear advisor lint 0028/0029 and match
-- the DTR-fix reference (apply_soundoff_to_dtr ACL = postgres + service_role).
REVOKE EXECUTE ON FUNCTION public.sync_latest_uniform_release() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_latest_uniform_release() TO service_role;
DROP TRIGGER IF EXISTS uniform_releases_sync_latest_trg ON public.uniform_releases;
CREATE TRIGGER uniform_releases_sync_latest_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.uniform_releases
  FOR EACH ROW EXECUTE FUNCTION public.sync_latest_uniform_release();
