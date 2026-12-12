-- Admin-tier RLS rewrite, PR 1, unit (c): validate profiles_elevated_implies_admin.
--
-- Names every violating profile and refuses before VALIDATE, so a failure says WHO. The pre-check finds
-- nothing on an empty replay, so this is not a prod-keyed repair (lint:replay). Quiet window, same as (b).

-- BEGIN UNIT
DO $unit$
DECLARE
  bad  text;
  want text;
  have text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  -- Validate only the intended meaning: the same exact comparison as unit (b), because (c) can be applied
  -- on its own and must never validate a weaker same-name constraint.
  IF to_regclass('pg_temp._admin_tier_check_ref') IS NULL THEN
    CREATE TEMP TABLE _admin_tier_check_ref (roles text[]);
    ALTER TABLE _admin_tier_check_ref ADD CONSTRAINT ref
      CHECK (NOT (roles && ARRAY['super_admin', 'department_manager']::text[]) OR roles @> ARRAY['admin']::text[]);
  END IF;
  SELECT pg_get_expr(conbin, conrelid) INTO want FROM pg_constraint
   WHERE conrelid = 'pg_temp._admin_tier_check_ref'::regclass AND conname = 'ref';
  SELECT pg_get_expr(conbin, conrelid) INTO have FROM pg_constraint
   WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_elevated_implies_admin' AND contype = 'c';
  IF have IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'profiles_elevated_implies_admin missing or different (%); apply unit (b) first', coalesce(have, 'missing');
  END IF;
  SELECT string_agg(id::text, ', ' ORDER BY id) INTO bad
    FROM public.profiles
   WHERE roles && ARRAY['super_admin', 'department_manager']::text[]
     AND NOT roles @> ARRAY['admin']::text[];
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'profiles_elevated_implies_admin: elevated profiles without admin (add admin or remove the elevation first): %', bad;
  END IF;
  ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_elevated_implies_admin;
  IF NOT (SELECT convalidated FROM pg_constraint
           WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_elevated_implies_admin') THEN
    RAISE EXCEPTION 'profiles_elevated_implies_admin postcondition: not validated';
  END IF;
END $unit$;
-- END UNIT
