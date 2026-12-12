-- 20260825140100_doc201_detachment_targets.sql
--
-- Per-detachment 201 backlog targets (§3e item 2 of the Expiring Files polish
-- program).
--
-- ⚠️ A REAL TABLE, deliberately. The company-wide target lives in `app_settings`
-- as two key/value rows, and the obvious "cheap" extension would be
-- `doc201.backlog_target.<uuid>.value` — ~244 of them. That is a table in
-- disguise: unqueryable, unjoinable, and impossible to sort the ranked league
-- table by "distance to target" without pulling every row and parsing uuids out
-- of key strings. So it gets its own table with a real FK.
--
-- One row per detachment (PK on detachment_id) rather than a history: the
-- target is a current intention, and `updated_at` / `updated_by` carry who
-- moved it last. Clearing a target DELETEs the row — 0 is a legitimate (if
-- ambitious) target, so it cannot double as "none", the same rule the
-- company-wide target follows.
--
-- ON DELETE CASCADE: a deleted detachment cannot have a backlog target.

CREATE TABLE IF NOT EXISTS public.doc201_detachment_targets (
  detachment_id uuid PRIMARY KEY REFERENCES public.detachments(id) ON DELETE CASCADE,
  -- Same bounds the pure resolver enforces (DOC201_BACKLOG_TARGET_MAX).
  target_value integer NOT NULL CHECK (target_value >= 0 AND target_value <= 100000),
  -- 'YYYY-MM'. Text, not a date: the owner sets a MONTH, and storing it as a
  -- date would invent a day-of-month nobody chose. Compared as a string
  -- everywhere (month keys sort correctly), so there is no timezone exposure.
  target_month text NOT NULL CHECK (target_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

COMMENT ON TABLE public.doc201_detachment_targets IS
  'Owner-set per-detachment expired-201-backlog targets. One row per detachment; absent row = no target. Company-wide target lives in app_settings (doc201.backlog_target.*).';

ALTER TABLE public.doc201_detachment_targets ENABLE ROW LEVEL SECURITY;

-- Admin-only, matching `app_settings` — these are the owner's numbers, and the
-- surfaces that render them (the Overview scoped table, the detachment 201
-- page, the ranked league table) are all admin surfaces behind
-- requireAdminSection('deployment'). Server readers that need the value for a
-- non-admin viewer go through the service-role client, the same way the
-- company-wide target reader does.
--
-- The predicate is copied verbatim from the live `app_settings: admin only`
-- policy, INCLUDING its scalar subselects. `(SELECT auth.uid())` and
-- `(SELECT is_active_user())` are evaluated once per statement rather than once
-- per row; writing them bare trips Supabase's `auth_rls_initplan` advisor.
DROP POLICY IF EXISTS doc201_detachment_targets_admin_all ON public.doc201_detachment_targets;
CREATE POLICY doc201_detachment_targets_admin_all
  ON public.doc201_detachment_targets
  FOR ALL
  TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text]
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['admin'::text]
  );

-- Supabase stopped auto-exposing new public tables to PostgREST after
-- 2026-10-30; without these the table is invisible to the API regardless of RLS.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc201_detachment_targets TO authenticated;
GRANT ALL ON public.doc201_detachment_targets TO service_role;
