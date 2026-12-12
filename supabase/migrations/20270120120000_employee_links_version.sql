-- A stale HR employee form must never overwrite the sign-in link list (#2505).
--
-- THE BUG. The HR employee form posts the WHOLE link list it loaded (user_id + linked_user_ids). When another admin (a second HR form, or
-- Manage Users link / unlink / reset) changed the links after the form opened, the stale save silently put the old list back.
--
-- THE FIX, in the database so one statement either writes everything or nothing. employees.links_version counts link changes. A BEFORE trigger
-- enforces it:
--   * INSERT: the version starts at 0 whatever the statement named (the counter is database-controlled).
--   * UPDATE whose links_version is not the stored one (the HR form sends the version it LOADED): refused P0001 'employee_links_changed', the
--     whole UPDATE writes nothing. This holds whether or not the posted links differ from the stored ones: a stale form whose list happens to
--     equal the stored list (both admins made the same edit) would otherwise still re-write its other, stale, login-email list.
--   * UPDATE with the stored version (or one that does not name the column: link_account_to_employee, reset_profile_setup, unlink paths,
--     prune): if user_id / linked_user_ids changed the version is bumped by one, else it stays.
-- Two concurrent UPDATEs serialise on the row lock; under READ COMMITTED the loser's BEFORE trigger re-runs against the newest row, so it sees
-- the bumped OLD.links_version and a stale writer is refused. Trigger order is by name: trg_employees_links_version sorts before
-- trg_employees_one_holder_per_account, so a stale save is refused before that trigger takes any profile lock.
--
-- The function touches no table (SECURITY INVOKER, pinned search_path). EXECUTE is revoked like every trigger function here: a trigger is
-- never called directly.
--
-- GRANT. employees SELECT is column-level (20260908030000). The HR save reads the new version back (RETURNING) as `authenticated`, so the
-- column is granted exactly like license_generation (20261109150000); it is a counter, not personal data. lib/employees/authenticated-columns.ts
-- is updated in the same PR (`npm run lint:employee-columns`).
--
-- ROLLBACK: DROP TRIGGER trg_employees_links_version ON public.employees; DROP FUNCTION public.employees_links_version_guard();
--           ALTER TABLE public.employees DROP COLUMN links_version;

ALTER TABLE public.employees ADD COLUMN IF NOT EXISTS links_version bigint NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.employees.links_version IS
  'Counts changes to user_id / linked_user_ids. The HR form posts the value it loaded; a link change that carries a different value is refused (employee_links_changed). Maintained by trg_employees_links_version only.';

CREATE OR REPLACE FUNCTION public.employees_links_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.links_version := 0;
    RETURN NEW;
  END IF;
  IF NEW.links_version IS DISTINCT FROM OLD.links_version THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'employee_links_changed';
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.linked_user_ids IS DISTINCT FROM OLD.linked_user_ids THEN
    NEW.links_version := OLD.links_version + 1;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.employees_links_version_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_employees_links_version ON public.employees;
CREATE TRIGGER trg_employees_links_version
  BEFORE INSERT OR UPDATE OF user_id, linked_user_ids, links_version ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_links_version_guard();

GRANT SELECT (links_version) ON public.employees TO authenticated;
