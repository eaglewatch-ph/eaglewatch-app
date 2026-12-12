-- A removed waiting sign-in email must stay removed: employees.links_version also moves when email / emails change (#3092).
--
-- THE BUG. 20270120120000 made the version move only when user_id / linked_user_ids changed (and fire only on UPDATE OF those columns plus
-- links_version). The HR employee form posts the WHOLE email / emails list it loaded (pickPresent in employee-form-parse.ts). So when admin A
-- removed a waiting email (one no account holds yet), the version did not move, and admin B saving an older open form wrote that email back
-- with a still-matching version. A later Google sign-in at that address then auto-linked the account to the employee.
--
-- THE FIX. The same guard, with email and emails added to what counts as a link change:
--   * UPDATE whose links_version is not the stored one: refused P0001 'employee_links_changed' (unchanged).
--   * UPDATE with the stored version, or one that does not name the column (link_account_to_employee, reset_profile_setup, the unlink paths,
--     prune, the training invite's email write): if user_id / linked_user_ids / email / emails changed (IS DISTINCT FROM) the version is
--     bumped by one, else it stays. Those writers never carry a version, so they just bump and are never refused.
-- The trigger is recreated as BEFORE INSERT OR UPDATE OF user_id, linked_user_ids, links_version, email, emails so an email-only write reaches
-- the function. Its NAME is kept: trigger order is by name and trg_employees_links_version must keep sorting before
-- trg_employees_one_holder_per_account (a stale save is refused before that trigger takes any profile lock).
--
-- CREATE OR REPLACE keeps the function's grants (a DROP + CREATE would re-grant EXECUTE to anon); the REVOKE is restated anyway. The trigger is
-- replaced the same way (CREATE OR REPLACE TRIGGER, same name): no top-level DROP, so the file applies verbatim (schema.md).
--
-- FORMS OPENED BEFORE THIS APPLY. A form loaded before the apply holds a version that stays valid after it: if a waiting email was removed
-- between that form opening and this apply (the old trigger left the version alone), saving the form would put it back. Nothing on the save
-- path checks a form's age, and removals made before employee_edit_history (20270121103700) existed are not recorded anywhere, so no history
-- window is safe. The last statement therefore bumps links_version once for EVERY employee row: every form opened before the apply is stale
-- after it (the HR form then shows its existing 'reload and try again' text). The guard refuses any UPDATE that changes links_version, so
-- trg_employees_links_version is disabled around that one UPDATE (ALTER TABLE ... DISABLE / ENABLE TRIGGER, same transaction, restored before
-- the file ends).
--
-- COST (#3092 follow-up). The first apply attempt on prod (2026-12-10) ran for minutes and was cut by the API timeout, then rolled back:
-- the whole-table UPDATE fired the edit-history row trigger a0_employees_edit_history_upd once per employee (~11,450 history inserts) and
-- the statement trigger nav_badge_signals_employees_upd, whose function joins the old / new transition tables of every row. Neither does
-- anything useful for this bump: the history row would only be a bookkeeping row (links_version is hidden from the default history view), and
-- the badge function bumps a badge only when user_id / linked_user_ids / the out-guard status changed (none does). So both are disabled around
-- the UPDATE with trg_employees_links_version and enabled again before the file ends: the history inserts and the badge function's joins are
-- skipped. PostgreSQL still captures the transition rows for a disabled statement trigger (its flags come from every pg_trigger row), so the
-- bump writes one row version per employee plus that linear capture (temp files at most). Measured locally on 11,448 synthetic employees:
-- 0.25 s and no history row, against 20 s and 11,448 history rows for the first version. DISABLE TRIGGER takes a SHARE ROW EXCLUSIVE lock on
-- employees held to commit, so no other session can write an employee row (and miss its history line) while the triggers are off; the
-- statement_timeout below bounds that hold, so a slow run fails and releases the lock instead of blocking employee writes for minutes. Every
-- other employees trigger is column-listed (none lists links_version) or has a WHEN on status / detachment: nothing else fires, nothing
-- notifies. On an empty table (local / replay) it updates 0 rows.
--
-- ROLLBACK: re-run the function body and trigger of 20270120120000_employee_links_version.sql (CREATE OR REPLACE the function without the
--           email / emails terms; DROP TRIGGER trg_employees_links_version; CREATE TRIGGER ... BEFORE INSERT OR UPDATE OF user_id,
--           linked_user_ids, links_version). Versions already bumped by email changes stay as they are, which is harmless.

SET LOCAL lock_timeout = '5s';
-- Bounds how long the bump below can hold the employees write lock (COST above); far above the measured run, below the API cut-off.
SET LOCAL statement_timeout = '60s';

COMMENT ON COLUMN public.employees.links_version IS
  'Counts changes to user_id / linked_user_ids / email / emails. The HR form posts the value it loaded; a save that carries a different value is refused (employee_links_changed). Maintained by trg_employees_links_version only.';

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
     OR NEW.linked_user_ids IS DISTINCT FROM OLD.linked_user_ids
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.emails IS DISTINCT FROM OLD.emails THEN
    NEW.links_version := OLD.links_version + 1;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.employees_links_version_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_employees_links_version
  BEFORE INSERT OR UPDATE OF user_id, linked_user_ids, links_version, email, emails ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_links_version_guard();

-- Forms opened before this apply: see FORMS OPENED BEFORE THIS APPLY above.
-- COST above: the history and badge triggers are off for this one UPDATE only.
ALTER TABLE public.employees DISABLE TRIGGER trg_employees_links_version;
ALTER TABLE public.employees DISABLE TRIGGER a0_employees_edit_history_upd;
ALTER TABLE public.employees DISABLE TRIGGER nav_badge_signals_employees_upd;
UPDATE public.employees SET links_version = links_version + 1;
ALTER TABLE public.employees ENABLE TRIGGER nav_badge_signals_employees_upd;
ALTER TABLE public.employees ENABLE TRIGGER a0_employees_edit_history_upd;
ALTER TABLE public.employees ENABLE TRIGGER trg_employees_links_version;
