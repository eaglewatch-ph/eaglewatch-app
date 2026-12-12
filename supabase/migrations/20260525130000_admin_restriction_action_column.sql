-- supabase/migrations/20260525130000_admin_restriction_action_column.sql
--
-- RBAC v2 — per-action axis on admin_section_restrictions.
--
-- The v1 matrix is single-axis: one bit per (classification, section_key)
-- meaning "this classification can / can't view this section." v2 splits
-- that bit into per-action restrictions:
--
--   'all'   — restrict everything (legacy whole-section semantics).
--             Existing rows default to this on backfill, so callers that
--             only check view-allowed stay correct.
--   'write' — SELECTs allowed; INSERT / UPDATE / DELETE blocked.
--             This is the shape needed for the accounting-read-only policy.
--   'read'  — symmetric counterpart (rare; included so the schema is
--             closed under "actions are read or write").
--
-- The v1 PK was (classification, section_key). v2 extends it to include
-- the action axis so a single classification can have multiple action-
-- scoped restrictions on the same section.
--
-- admin_section_restrictions is empty in production (verified before
-- applying), so no data backfill required.

ALTER TABLE public.admin_section_restrictions
  ADD COLUMN IF NOT EXISTS restricted_action text NOT NULL DEFAULT 'all'
    CHECK (restricted_action IN ('all', 'read', 'write'));

ALTER TABLE public.admin_section_restrictions
  DROP CONSTRAINT IF EXISTS admin_section_restrictions_pkey;

ALTER TABLE public.admin_section_restrictions
  ADD CONSTRAINT admin_section_restrictions_pkey
    PRIMARY KEY (classification, section_key, restricted_action);

COMMENT ON COLUMN public.admin_section_restrictions.restricted_action IS
  'Scope of the restriction. ''all'' = whole-section deny (legacy). ''write'' = SELECT allowed, writes blocked. ''read'' = reads blocked.';
