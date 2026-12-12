-- user_preferences.single_key_shortcuts: whether a person's bare-key shortcuts
-- (j / k / a / f / c / x / / / [ ] / ? / F / H on the queue, map, record pager
-- and action inbox) are live. WCAG 2.1.4 Character Key Shortcuts: a single
-- printable-character shortcut must be turn-off-able, because a stray keypress
-- (a resting hand, speech input, a sticky key) can approve a queue row.
-- Arrow, Enter, Esc and modifier chords are not character keys and are
-- unaffected. Read with the rest of the display prefs by the dashboard layout.
--
-- Additive: NOT NULL with a constant DEFAULT true is a catalog-only change (no
-- rewrite), and true is the behaviour before this column. Access is the
-- table's existing self-only policy (user_preferences_self_all) and grants — a
-- column adds no new path.

ALTER TABLE public.user_preferences
  ADD COLUMN IF NOT EXISTS single_key_shortcuts boolean NOT NULL DEFAULT true;

DO $$
DECLARE
  problems text[] := '{}';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_preferences'
      AND column_name = 'single_key_shortcuts' AND data_type = 'boolean' AND is_nullable = 'NO'
      AND column_default = 'true'
  ) THEN
    problems := problems || format('single_key_shortcuts missing, not boolean, nullable, or default is not true');
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.user_preferences', 'single_key_shortcuts', 'UPDATE') THEN
    problems := problems || format('authenticated cannot UPDATE single_key_shortcuts');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
