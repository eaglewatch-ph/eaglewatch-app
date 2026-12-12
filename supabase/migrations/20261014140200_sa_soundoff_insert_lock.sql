-- supabase/migrations/20261014140200_sa_soundoff_insert_lock.sql
--
-- GitHub #1490 (SA payroll PR 4b, folded follow-up FU-1): an SA's End sound-off racing a reviewer's
-- Trash correction of the open Start must never leave an orphan End.
--
-- THE RACE. submitSASoundoff (app/dashboard/reports/securityassistant/soundoff/actions.ts) reads the open Start
-- (findOpenSaStart: latest non-deleted Start of the SA, open iff no later non-deleted End), THEN inserts the End.
-- apply_sa_soundoff_correction (20261010100100) trashes that Start under the per-SA advisory lock, but the plain
-- INSERT never takes it: End passes its check, the Trash commits, the End lands with no Start -> an orphan End
-- that the duty engine cannot pair (payroll hours lost, an open-duty flag nobody can explain).
--
-- THE FIX. A BEFORE INSERT ROW trigger on sa_soundoffs takes the SAME per-SA key the apply / revert / guarded-trash /
-- submit_sa_payroll_dmc / M-1 cap trigger take (hashtext('sa_payroll_sa:' || sa_id)) and then re-runs, under the lock,
-- the exact condition the action relied on: a Start must still be open. Mirror of findOpenSaStart: the latest
-- non-deleted Start of the SA exists and no non-deleted End is later than it. Otherwise it refuses with the fixed
-- message 'sa_end_start_changed' (P0001), which the action maps to a fixed string. READ COMMITTED: the re-check is a
-- fresh statement after the lock, so it sees every Trash / Edit / apply that committed while the End waited.
--
-- SCOPE (deliberately narrow, the hot table):
--   * only type = 'end'. A Start / day-off insert needs no re-check: its guard is a NEGATIVE one ("no open Start"), and
--     every interleaving with a correction lands in a state the reviewer's own commit could produce without any race
--     (an open Start, never an orphan End). Locking every Start would only queue the SA's check-in behind payroll RPCs.
--   * only the `authenticated` JWT role, and only for a record the caller IS (user_id / linked_user_ids), the pattern of
--     the M-1 cap trigger: service_role (4a's apply inserting the corrected End, merge, imports), cron and migrations
--     are never checked, and an insert for ANOTHER SA's record can never queue on that SA's lock.
--   * SECURITY DEFINER with a pinned search_path (the re-check must not depend on the caller's sa_soundoffs read policy;
--     it only reads, and its sole output is a refusal). Born closed: EXECUTE revoked from PUBLIC, anon, authenticated.
--
-- LOCK ORDER. A statement-level BEFORE INSERT trigger (option_list_lock_soundoffs, 20261006160000) takes the SHARED
-- 'option_list' advisory lock before any row trigger, so an End insert takes option_list(shared) -> SA lock, while apply
-- takes SA lock -> option_list(shared). Two shared holders never block each other; the inversion could only matter with
-- a third party queued for the EXCLUSIVE option_list lock (a rename / merge): that is a lock-manager SOFT deadlock
-- (apply's shared request waits behind the queued exclusive one, which waits for the insert's shared lock, which waits
-- for apply's SA lock). Postgres resolves a soft deadlock by reordering the wait queue, without aborting anyone, and
-- option_list's exclusive acquisition is bounded by a 5 s lock_timeout. The trigger is NAMED to sort before every other
-- row trigger of sa_soundoffs (a_ < option_list_canon_soundoffs < trg_sa_soundoffs_provenance_guard): the SA lock is the
-- first row-level thing the insert does, before the city canonicaliser can lock an option_list_values row.
-- Against the M-1 cap trigger (sa_soundoff_corrections) and the 4a RPCs the only shared resource is the SA key itself,
-- always taken first among advisory locks of the other side; nobody holds an sa_soundoffs row lock while waiting for it.
--
-- LOCKS: the trigger swap takes SHARE ROW EXCLUSIVE on the hot sa_soundoffs for an instant. lock_timeout (3 s) is set INSIDE the
-- DO block (a top-level SET LOCAL is a no-op when the file is applied statement by statement) and the trigger is created with
-- CREATE OR REPLACE TRIGGER (no DROP, so never ACCESS EXCLUSIVE). If the wait times out NOTHING applied (one statement): re-apply
-- in a quiet minute; every statement is idempotent. Precedent: 20261012100100_notifications_insert_hardening.sql.
-- Additive: no existing row, policy, grant or writer changes. Safe to apply before the code (without the code the SA
-- simply sees the raw refusal in the rare race).

-- BEGIN INSERT LOCK
CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_end_open_start()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role     text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_uid      uuid := (SELECT auth.uid());
  v_start_at timestamptz;
BEGIN
  -- service_role / no-JWT callers (4a apply, merge, imports, migrations) are never checked; only an End needs a Start.
  IF v_role <> 'authenticated' OR NEW.type <> 'end' THEN
    RETURN NEW;
  END IF;
  -- Only lock for a record the caller IS: an insert for anyone else must not be able to queue on another SA's lock.
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.employees e
                                  WHERE e.id = NEW.sa_id
                                    AND (e.user_id = v_uid OR v_uid = ANY (e.linked_user_ids))) THEN
    RETURN NEW;
  END IF;
  -- SAME per-SA key as submit_sa_payroll_dmc / apply / revert / guarded trash / the M-1 cap trigger.
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || NEW.sa_id::text));
  -- Re-run the action's open-Start check (findOpenSaStart) AFTER the lock, on a fresh snapshot.
  SELECT s.submitted_at INTO v_start_at
  FROM public.sa_soundoffs s
  WHERE s.sa_id = NEW.sa_id AND s.type = 'start' AND s.deleted_at IS NULL
  ORDER BY s.submitted_at DESC
  LIMIT 1;
  IF v_start_at IS NULL OR EXISTS (SELECT 1 FROM public.sa_soundoffs s
                                   WHERE s.sa_id = NEW.sa_id AND s.type = 'end' AND s.deleted_at IS NULL
                                     AND s.submitted_at > v_start_at) THEN
    RAISE EXCEPTION 'sa_end_start_changed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_sa_soundoff_end_open_start() FROM PUBLIC, anon, authenticated;

DO $trg$ BEGIN   -- inside DO: it carries the lock_timeout
  PERFORM set_config('lock_timeout', '3s', true);
  CREATE OR REPLACE TRIGGER a_sa_soundoff_end_open_start
    BEFORE INSERT ON public.sa_soundoffs
    FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_end_open_start();
END $trg$;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_first  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_sa_soundoff_end_open_start'
                 AND tgrelid = 'public.sa_soundoffs'::regclass AND tgenabled = 'O'
                 AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4) THEN
    problems := problems || 'end-open-start trigger missing, disabled, or not BEFORE INSERT FOR EACH ROW'::text;
  END IF;
  -- It must fire FIRST among the BEFORE INSERT row triggers (name order), ahead of the city canonicaliser.
  SELECT t.tgname INTO v_first FROM pg_trigger t
  WHERE t.tgrelid = 'public.sa_soundoffs'::regclass AND NOT t.tgisinternal
    AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 4 = 4
  ORDER BY t.tgname COLLATE "C" LIMIT 1;
  IF v_first IS DISTINCT FROM 'a_sa_soundoff_end_open_start' THEN
    problems := problems || format('a BEFORE INSERT row trigger sorts ahead of the SA lock trigger: %s', v_first);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure
                 AND prosrc LIKE '%pg_advisory_xact_lock(hashtext(''sa_payroll_sa:''%') THEN
    problems := problems || 'end-open-start function does not take the per-SA advisory lock'::text;
  END IF;
  IF has_function_privilege('authenticated', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE')
  OR has_function_privilege('anon', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE') THEN
    problems := problems || 'end-open-start function is executable by a session role'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE p.oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
    problems := problems || 'end-open-start function is executable by PUBLIC'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure
                 AND prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'end-open-start function is not SECURITY DEFINER with a pinned search_path'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_soundoff_insert_lock postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END INSERT LOCK
