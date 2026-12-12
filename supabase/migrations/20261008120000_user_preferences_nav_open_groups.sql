-- user_preferences.nav_open_groups: the sidebar groups a person keeps open
-- (group labels from lib/nav/admin-nav.ts, validated by
-- lib/settings/nav-open-groups.ts on every write). Read with the rest of the
-- display prefs by the dashboard layout, so the server renders the groups
-- open on every device with no flash. NULL = never customised: only the group
-- holding the current page opens (the behaviour before this column).
--
-- Additive and nullable: no rewrite, no backfill. Access is the table's
-- existing self-only policy (user_preferences_self_all) and grants — a column
-- adds no new path.

ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS nav_open_groups text[];

-- ~14 groups exist; the cap keeps a bad client from parking a huge array.
ALTER TABLE public.user_preferences
  DROP CONSTRAINT IF EXISTS user_preferences_nav_open_groups_len;
ALTER TABLE public.user_preferences
  ADD CONSTRAINT user_preferences_nav_open_groups_len
  CHECK (nav_open_groups IS NULL OR cardinality(nav_open_groups) <= 40);

DO $$
DECLARE
  problems text[] := '{}';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_preferences'
      AND column_name = 'nav_open_groups' AND data_type = 'ARRAY' AND is_nullable = 'YES'
  ) THEN
    problems := problems || format('nav_open_groups missing or not a nullable array');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_preferences'::regclass
      AND conname = 'user_preferences_nav_open_groups_len'
  ) THEN
    problems := problems || format('length check missing');
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.user_preferences', 'nav_open_groups', 'UPDATE') THEN
    problems := problems || format('authenticated cannot UPDATE nav_open_groups');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
