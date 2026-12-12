-- One employee per login, enforced for every writer.
--
-- A login (an auth.users / profiles id) may be held by at most ONE employee, as `user_id` or inside `linked_user_ids`.
-- Until now only the app's link action tried to keep that true; the HR employee form, self-signup, scripts and the
-- link function itself could each put the same login on a second employee, or file a login that had just been deleted.
--
-- WHAT THE TRIGGER CHECKS (BEFORE INSERT OR UPDATE OF user_id, linked_user_ids, per row)
--   Only accounts NEWLY added by this statement: on INSERT every non-null account; on UPDATE an account that is not the old
--   user_id and not an element of the old linked_user_ids (null-safe: an old array holding a NULL element must not make
--   `NOT a = ANY(old)` evaluate to NULL and skip the check). Removals (including legacy duplicate holders and dead UUIDs)
--   and rewrites that add nothing stay possible, so existing bad rows can still be cleaned up and ordinary edits are not blocked.
--   For each new account, in id order: lock its profiles row FOR NO KEY UPDATE (no profile = nothing to lock = refused
--   `account_not_found`), then refuse when another employee already holds it (`account_already_linked`).
--
-- LOCK ORDER (shared with link_account_to_employee and delete_pending_account, same mode on purpose): profiles rows first
-- (the actor's and the account's together in id order), then employee rows by id. FOR NO KEY UPDATE, not FOR UPDATE, so rows that
-- merely REFERENCE a profile (audit rows, other FK inserts) are not blocked by an admin's action; the mode still conflicts with
-- itself, which is what serialises two writers on one account.
-- Known exceptions (documented, not fixed here): the HR form takes the employee row first and this trigger the profile second
-- (one statement); trg_revoke_account_on_offboard (employee, then profile) and sync_accessibility_on_account_link
-- (20260723140000) also lock in the other order. A 40P01 deadlock is therefore possible; Postgres aborts one side with nothing
-- half-written, the HR form maps it to fixed retry text and handle_new_user surfaces a generic signup error (sign in again).
--
-- SECURITY DEFINER: the writer may be `authenticated` (HR form via the user client), which can neither see other employee
-- rows nor lock profiles. Pinned search_path; EXECUTE revoked (a trigger function is never called directly).
--
-- ISOLATION: the account check re-reads employees in a statement AFTER the profile lock, which only sees the other writer's commit under
-- READ COMMITTED. Under REPEATABLE READ / SERIALIZABLE the lock is granted without a serialization error (the first writer only locked the
-- profile row) and the re-read would use the old snapshot, so two aliases of one login could commit. When an account is newly added the
-- trigger therefore refuses any other isolation level (the pattern of 20261019121900_storage_retirements.sql); link_account_to_employee
-- and delete_pending_account carry the same refusal. PostgREST and the app run READ COMMITTED.
--
-- Refusals are P0001 with a fixed token the app maps to fixed text (hard rule h14):
--   account_already_linked: This login is already linked to another employee. Unlink it there first.
--   account_not_found: This login no longer exists.
--   account_isolation: Linking a login needs a READ COMMITTED transaction.
--   email_isolation: Saving an employee email needs a READ COMMITTED transaction. (the email trigger below, only when it is about to take
--     the advisory lock for a newly added address: its re-check after the lock relies on a fresh snapshot, as the account check does)
--
-- THE EMAIL TRIGGER, restated at the end of this file (check_employee_email_uniqueness, latest body 20260908120000): the only change is
-- a per-address advisory lock. Its lookup cannot see another transaction's UNCOMMITTED row, and no unique constraint spans email and
-- emails[], so two writers filing the same unfiled address on two employees (HR save vs link, two HR saves) could both pass. For each
-- NEWLY added address, in sorted order, the trigger takes pg_advisory_xact_lock(hashtext('employee_email:' || lower(trim(address)))) and
-- only then runs its lookup (a separate, later statement), which therefore sees the other writer's commit and refuses. link_account_to_employee
-- takes the same lock before its email_conflict check. Same attributes and grants as before (SECURITY DEFINER, pinned search_path,
-- EXECUTE as it stands: authenticated and service_role, not PUBLIC / anon).

CREATE OR REPLACE FUNCTION public.employees_one_holder_per_account()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  a uuid;
BEGIN
  FOR a IN
    SELECT DISTINCT x.acct
      FROM unnest(array_append(COALESCE(NEW.linked_user_ids, ARRAY[]::uuid[]), NEW.user_id)) AS x(acct)
     WHERE x.acct IS NOT NULL
       AND (TG_OP = 'INSERT'
            OR (x.acct IS DISTINCT FROM OLD.user_id
                AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(OLD.linked_user_ids, ARRAY[]::uuid[])) o WHERE o IS NOT DISTINCT FROM x.acct)))
     ORDER BY x.acct
  LOOP
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'account_isolation: Linking a login needs a READ COMMITTED transaction.';
    END IF;
    PERFORM 1 FROM public.profiles WHERE id = a FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'account_not_found: This login no longer exists.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.employees e
                WHERE e.id <> NEW.id
                  AND (e.user_id = a OR e.linked_user_ids @> ARRAY[a])) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = 'account_already_linked: This login is already linked to another employee. Unlink it there first.';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION public.employees_one_holder_per_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_employees_one_holder_per_account ON public.employees;
CREATE TRIGGER trg_employees_one_holder_per_account
  BEFORE INSERT OR UPDATE OF user_id, linked_user_ids ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.employees_one_holder_per_account();

-- ---------------------------------------------------------------------------
-- check_employee_email_uniqueness(): restated from 20260908120000 with ONE change, the per-address advisory lock
-- ---------------------------------------------------------------------------
-- CREATE OR REPLACE replaces the whole proconfig, so SECURITY DEFINER and the search_path pin are carried; the trigger binding
-- (trg_check_employee_email_uniqueness, BEFORE INSERT OR UPDATE OF email, emails) is untouched. replay-ok: the only uuid literal is the
-- all-zeros SENTINEL, a never-matching NEW.id default on INSERT, as in the body it restates.
CREATE OR REPLACE FUNCTION public.check_employee_email_uniqueness()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  new_emails text[];
  old_emails text[];
  e text;
  conflict_id uuid;
  conflict_name text;
BEGIN
  new_emails := ARRAY(
    SELECT DISTINCT lower(trim(x))
    FROM unnest(
      ARRAY[NEW.email]::text[] || COALESCE(NEW.emails, ARRAY[]::text[])
    ) AS x
    WHERE x IS NOT NULL AND trim(x) <> ''
    ORDER BY 1
  );

  IF TG_OP = 'UPDATE' THEN
    old_emails := ARRAY(
      SELECT DISTINCT lower(trim(x))
      FROM unnest(
        ARRAY[OLD.email]::text[] || COALESCE(OLD.emails, ARRAY[]::text[])
      ) AS x
      WHERE x IS NOT NULL AND trim(x) <> ''
    );
  ELSE
    old_emails := ARRAY[]::text[];
  END IF;

  FOREACH e IN ARRAY new_emails LOOP
    IF e = ANY(old_emails) THEN
      CONTINUE;
    END IF;

    -- one writer per newly added address at a time, in sorted address order (no wait cycle between two writers); the lookup below is a
    -- separate statement that starts after the lock is held, so it sees whatever the previous holder of the lock committed
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'email_isolation: Saving an employee email needs a READ COMMITTED transaction.';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('employee_email:' || e));

    SELECT id, full_name INTO conflict_id, conflict_name
      FROM employees
      WHERE id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid)
        AND (
          lower(trim(email)) = e
          OR EXISTS (
            SELECT 1 FROM unnest(COALESCE(emails, ARRAY[]::text[])) AS x
            WHERE lower(trim(x)) = e
          )
        )
      LIMIT 1;

    IF conflict_id IS NOT NULL THEN
      RAISE EXCEPTION 'Email "%" is already on employee % (%)', e, conflict_name, conflict_id
        USING ERRCODE = 'unique_violation',
              HINT = 'Unlink it from the existing record before adding it here, or use a different email.';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.check_employee_email_uniqueness() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_employee_email_uniqueness() TO authenticated, service_role;
