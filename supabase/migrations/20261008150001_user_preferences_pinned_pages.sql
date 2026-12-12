-- user_preferences.pinned_pages: the pages a person pinned as sidebar
-- favourites, in their order (hrefs from lib/nav/admin-nav.ts, validated by
-- lib/settings/pinned-pages.ts on every write; the app caps it at 12). Read
-- with the rest of the display prefs by the dashboard layout. NULL = none.
--
-- Additive and nullable: no rewrite, no backfill. Access is the table's
-- existing self-only policy (user_preferences_self_all) and grants — a column
-- adds no new path.

ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS pinned_pages text[];

ALTER TABLE public.user_preferences
  DROP CONSTRAINT IF EXISTS user_preferences_pinned_pages_len;
ALTER TABLE public.user_preferences
  ADD CONSTRAINT user_preferences_pinned_pages_len
  CHECK (pinned_pages IS NULL OR cardinality(pinned_pages) <= 40);

DO $$
DECLARE
  problems text[] := '{}';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_preferences'
      AND column_name = 'pinned_pages' AND data_type = 'ARRAY' AND is_nullable = 'YES'
  ) THEN
    problems := problems || format('pinned_pages missing or not a nullable array');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_preferences'::regclass
      AND conname = 'user_preferences_pinned_pages_len'
  ) THEN
    problems := problems || format('length check missing');
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.user_preferences', 'pinned_pages', 'UPDATE') THEN
    problems := problems || format('authenticated cannot UPDATE pinned_pages');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
