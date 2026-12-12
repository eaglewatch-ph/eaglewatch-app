-- supabase/migrations/20260525120000_super_admin_floor_trigger.sql
--
-- PR #39 follow-up — DB-level enforcement of the SuperAdmin floor.
--
-- The app-side check in app/dashboard/admin/settings/admin-classifications/actions.ts
-- prevents a SuperAdmin from demoting themselves when they're the last
-- one (covered by `wouldLockOutSuperAdmin`). But that check only fires
-- via the UI server action — direct SQL UPDATEs (psql, dashboard SQL
-- editor, future RPCs) could still drop the last super_admin row and
-- lock the whole system out of the Admin Classifications page.
--
-- This trigger is the final backstop. It runs on every UPDATE or
-- DELETE to public.profiles and refuses any change that would leave
-- the system with zero rows holding the 'super_admin' role.

CREATE OR REPLACE FUNCTION public.enforce_super_admin_floor()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_remaining int;
BEGIN
  -- Only fire when the row WAS a super_admin and the change would drop
  -- that role. DELETEs of a super_admin obviously count too.
  IF (TG_OP = 'UPDATE' AND OLD.roles @> ARRAY['super_admin']::text[]
      AND NOT (COALESCE(NEW.roles, ARRAY[]::text[]) @> ARRAY['super_admin']::text[]))
     OR (TG_OP = 'DELETE' AND OLD.roles @> ARRAY['super_admin']::text[])
  THEN
    SELECT COUNT(*) INTO v_remaining
    FROM profiles
    WHERE id <> OLD.id
      AND roles @> ARRAY['super_admin']::text[];

    IF v_remaining = 0 THEN
      RAISE EXCEPTION
        'super_admin floor violated: cannot remove the last SuperAdmin (user %). Promote another user to super_admin first.',
        OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_super_admin_floor ON public.profiles;
CREATE TRIGGER trg_super_admin_floor
  BEFORE UPDATE OR DELETE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_super_admin_floor();

COMMENT ON FUNCTION public.enforce_super_admin_floor IS
  'Refuse any UPDATE/DELETE that would leave zero super_admin profiles. Backstop for the app-side self-lockout check.';
