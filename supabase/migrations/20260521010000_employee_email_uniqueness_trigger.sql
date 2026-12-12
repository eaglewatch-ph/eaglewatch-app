-- Prevent NEW employees.email / employees.emails[] entries from
-- duplicating an email that already exists on another employee row.
--
-- Context: on 2026-05-21 we discovered [name removed] 's Google account had
-- been auto-linked to [name removed] 's employee record because Francis's
-- email was sitting in Jimmy's `emails` array. A sweep found 24 such
-- duplicate emails — most appear to be the firstInitial+lastName+middleInitial
-- @eaglewatch.com.ph convention colliding for siblings (Allan H. Marcelino vs
-- Anthony H. Marcelino, etc.). We do NOT touch those existing rows
-- (some duplicates may be intentional shared family addresses), but we
-- BLOCK any new insert/update from introducing further duplicates.
--
-- The grandfathering is "skip if the email was already on this row's OLD
-- values": an UPDATE that touches other columns but leaves a duplicate
-- email unchanged is allowed. Adding a new duplicate, or moving a
-- duplicate to a fresh row, is rejected.

CREATE OR REPLACE FUNCTION check_employee_email_uniqueness() RETURNS trigger AS $$
DECLARE
  new_emails text[];
  old_emails text[];
  e text;
  conflict_id uuid;
  conflict_name text;
BEGIN
  -- Build the set of emails the row is trying to commit (lowercased + trimmed).
  new_emails := ARRAY(
    SELECT DISTINCT lower(trim(x))
    FROM unnest(
      ARRAY[NEW.email]::text[] || COALESCE(NEW.emails, ARRAY[]::text[])
    ) AS x
    WHERE x IS NOT NULL AND trim(x) <> ''
  );

  -- Build the set of emails the row ALREADY had (skip these — grandfathered).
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

  -- For each NEW email that's NOT in OLD, check if any OTHER employee already
  -- has it. (Existing dups don't trip because we only check the deltas.)
  FOREACH e IN ARRAY new_emails LOOP
    IF e = ANY(old_emails) THEN
      CONTINUE;
    END IF;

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
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_employee_email_uniqueness ON employees;
CREATE TRIGGER trg_check_employee_email_uniqueness
  BEFORE INSERT OR UPDATE OF email, emails ON employees
  FOR EACH ROW EXECUTE FUNCTION check_employee_email_uniqueness();
