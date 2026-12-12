-- 20261205100000_beyond_12_supervisor_columns.sql
-- Beyond 12 Hours supervisor form, part 1 of 2: the schema (plan docs/superpowers/plans/2026-11-15-beyond-12-supervisor-form.md, Task 1 and
-- Revisions 1-3; design docs/superpowers/specs/2026-11-15-beyond-12-supervisor-form-design.md). Part 2 (20261205100100) adds the checked RPCs.
--
-- WHAT
--   1. public.beyond_12_hours gains the template columns of the supervisor report (one record per incident, two stages: initial -> final),
--      the two department acknowledgement pairs, an optimistic-concurrency stamp (updated_at) and edit-replay receipts (applied_op_ids).
--      Every existing column is untouched. Existing rows are backfilled to stage 'final' (the old guard format has nothing more to follow).
--   2. Every write moves behind SECURITY DEFINER RPCs (part 2): the direct INSERT policy ("beyond_12: insert", which let any active user insert a
--      row for ANY guard_id) and the UPDATE policy ("beyond_12: sa admin update", any sa/supervisor/admin could set any column, acks included) are
--      dropped, and INSERT/UPDATE/DELETE are revoked from authenticated and anon. SELECT is unchanged ("beyond_12: read own or higher").
--   3. Three notification_registry rows (admin source, in_app): beyond_12_filed, beyond_12_finalized, beyond_12_updated, audience Post Deployment
--      and Manhour (class admins and class managers).
--
-- DEPLOY ORDER. Additive except for (2). Apply only after the Task 0 PR (qualified guard embeds, checked acknowledge) is live: the new
-- recalled_guard_id FK makes an unqualified `employees` embed ambiguous, and the old acknowledge action writes the table directly. Rolling back (2):
-- re-create the two policies from docs/rls/policies.snapshot.json (git history, the is_active_user()-wrapped text) and
--   GRANT INSERT, UPDATE ON public.beyond_12_hours TO authenticated
-- (restoring the UPDATE policy lets any SA/supervisor set the acknowledgement columns directly: safe only before the first supervisor-filed row).
--
-- Written for replay from zero and for production (additive columns are IF NOT EXISTS; policy drops are IF EXISTS; the registry insert is
-- ON CONFLICT DO NOTHING).

-- 1. columns ------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.beyond_12_hours
  ADD COLUMN IF NOT EXISTS stage                text        NOT NULL DEFAULT 'initial',
  ADD COLUMN IF NOT EXISTS filed_via            text        NOT NULL DEFAULT 'guard',
  ADD COLUMN IF NOT EXISTS detachment_id        uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift                text,
  ADD COLUMN IF NOT EXISTS post_assigned        text,
  ADD COLUMN IF NOT EXISTS regular_end_at       timestamptz,
  ADD COLUMN IF NOT EXISTS time_out_at          timestamptz,
  ADD COLUMN IF NOT EXISTS recalled_guard_id    uuid        REFERENCES public.employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS recalled_at          timestamptz,
  ADD COLUMN IF NOT EXISTS recalled_time_in_at  timestamptz,
  ADD COLUMN IF NOT EXISTS recalled_duty_end_at timestamptz,
  ADD COLUMN IF NOT EXISTS unmanned_from_at     timestamptz,
  ADD COLUMN IF NOT EXISTS hazard_pay           boolean,
  ADD COLUMN IF NOT EXISTS reported_by_name     text,
  ADD COLUMN IF NOT EXISTS finalized_at         timestamptz,
  ADD COLUMN IF NOT EXISTS finalized_by         uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deployment_ack_at    timestamptz,
  ADD COLUMN IF NOT EXISTS deployment_ack_by    uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS manhour_ack_at       timestamptz,
  ADD COLUMN IF NOT EXISTS manhour_ack_by       uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at           timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS duplicate_override   boolean     NOT NULL DEFAULT false,
  -- Receipts of applied edits (the client op id of each beyond12_update, newest last, at most 50): an offline edit replayed after its
  -- response was lost is answered 'replayed' instead of being re-applied against a newer row (plan R2-2).
  ADD COLUMN IF NOT EXISTS applied_op_ids       uuid[]      NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.beyond_12_hours'::regclass AND conname = 'beyond_12_hours_stage_check') THEN
    ALTER TABLE public.beyond_12_hours ADD CONSTRAINT beyond_12_hours_stage_check CHECK (stage IN ('initial', 'final'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.beyond_12_hours'::regclass AND conname = 'beyond_12_hours_filed_via_check') THEN
    ALTER TABLE public.beyond_12_hours ADD CONSTRAINT beyond_12_hours_filed_via_check CHECK (filed_via IN ('guard', 'supervisor'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.beyond_12_hours'::regclass AND conname = 'beyond_12_hours_shift_check') THEN
    ALTER TABLE public.beyond_12_hours ADD CONSTRAINT beyond_12_hours_shift_check CHECK (shift IN ('day', 'night'));
  END IF;
END
$$;

COMMENT ON COLUMN public.beyond_12_hours.stage IS 'initial (unknowns allowed, "To follow") or final. A final report never goes back to initial.';
COMMENT ON COLUMN public.beyond_12_hours.filed_via IS 'guard = the retired self-filing form (read-only legacy rows); supervisor = filed through beyond12_file.';
COMMENT ON COLUMN public.beyond_12_hours.recalled_time_in_at IS 'Beyond 12: the recalled guard''s time in. Unmanned post: when the covering guard took the post.';
COMMENT ON COLUMN public.beyond_12_hours.applied_op_ids IS 'Client op ids of applied beyond12_update calls (last 50): replay receipts, see beyond12_update.';

-- Every row that exists now was filed on the old guard form: nothing more is expected of it, so it reads as a finished report.
UPDATE public.beyond_12_hours SET stage = 'final' WHERE stage = 'initial' AND filed_via = 'guard';

-- 2. indexes (lookups of the duplicate check and the list, plus the foreign keys: perf-sweep convention) ---------------------------
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_detachment_incident   ON public.beyond_12_hours (detachment_id, incident_date);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_guard_incident_type   ON public.beyond_12_hours (guard_id, incident_date, report_type);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_recalled_guard_id     ON public.beyond_12_hours (recalled_guard_id);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_finalized_by          ON public.beyond_12_hours (finalized_by);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_deployment_ack_by     ON public.beyond_12_hours (deployment_ack_by);
CREATE INDEX IF NOT EXISTS idx_beyond_12_hours_manhour_ack_by        ON public.beyond_12_hours (manhour_ack_by);

-- 3. no direct writes: every write goes through the checked RPCs of part 2 ---------------------------------------------------
DROP POLICY IF EXISTS "beyond_12: insert" ON public.beyond_12_hours;
DROP POLICY IF EXISTS "beyond_12: sa admin update" ON public.beyond_12_hours;
REVOKE INSERT, UPDATE, DELETE ON public.beyond_12_hours FROM authenticated, anon;

-- 4. notifications: Post Deployment and Manhour (admins and class managers), in the app ---------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
VALUES
  ('admin', 'beyond_12_filed', 'Beyond 12 hours / unmanned post report filed (initial)',
   'A supervisor filed a Beyond 12 Hours or Unmanned Post report as INITIAL. Open it under Reports → Beyond 12 Hours.',
   'DAR & Coverage', 'medium', true, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]', '2026-12-01', true),
  ('admin', 'beyond_12_finalized', 'Beyond 12 hours / unmanned post report completed (final)',
   'A supervisor completed a Beyond 12 Hours or Unmanned Post report as FINAL. Post Deployment and Manhour each acknowledge it.',
   'DAR & Coverage', 'medium', true, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]', '2026-12-01', true),
  ('admin', 'beyond_12_updated', 'Beyond 12 hours / unmanned post report changed',
   'A supervisor changed a report after it was acknowledged, so the acknowledgements were cleared. Check the new facts.',
   'DAR & Coverage', 'medium', false, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]', '2026-12-01', true)
ON CONFLICT (source, key) DO NOTHING;

-- Postconditions (catalog only): the two write policies are gone, SELECT is still there, no session role can write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'beyond_12_hours' AND cmd <> 'SELECT') THEN
    RAISE EXCEPTION 'beyond_12_hours still has a non-SELECT policy';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'beyond_12_hours' AND cmd = 'SELECT') THEN
    RAISE EXCEPTION 'beyond_12_hours lost its SELECT policy';
  END IF;
  IF has_table_privilege('authenticated', 'public.beyond_12_hours', 'INSERT')
     OR has_table_privilege('authenticated', 'public.beyond_12_hours', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.beyond_12_hours', 'DELETE')
     OR has_table_privilege('anon', 'public.beyond_12_hours', 'SELECT') THEN
    RAISE EXCEPTION 'beyond_12_hours still grants a session role a write (or anon a read)';
  END IF;
END
$$;
