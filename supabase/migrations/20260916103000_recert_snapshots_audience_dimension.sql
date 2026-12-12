-- Give the recert compliance snapshots an audience dimension.
--
-- Until now every row in this table was guards-only: snapshotRecertCompliance
-- called loadRecertAnalytics() with no audience, so it took that loader's
-- `audience ?? 'guards'` default. Adding the Office lens to the Analytics tab
-- without this would leave the trend chart plotting guard history under an
-- Office heading, which is worse than having no office history at all.
--
-- The DEFAULT correctly labels all existing rows: every one of them is guards.
--
-- DEPLOY ORDERING -- this migration must be applied WITH the code that ships in
-- the same PR, not before it. The currently deployed writer upserts with
-- onConflict 'day,scope,scope_id'; once the unique index carries `audience`
-- that conflict target no longer matches an index and the upsert fails 42P10.
-- The snapshot cron runs 23:55 PHT nightly, so applying this ahead of the
-- deploy costs a failed run and a cron-health alert.

ALTER TABLE public.training_recert_compliance_snapshots
  ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'guards';

ALTER TABLE public.training_recert_compliance_snapshots
  DROP CONSTRAINT IF EXISTS training_recert_compliance_snapshots_audience_check;
ALTER TABLE public.training_recert_compliance_snapshots
  ADD CONSTRAINT training_recert_compliance_snapshots_audience_check
  CHECK (audience IN ('guards', 'office'));

-- Position labels share the existing scope key; UUID-based scopes retain their
-- exact values as text. This migration has not been applied yet.
ALTER TABLE public.training_recert_compliance_snapshots
  ALTER COLUMN scope_id TYPE text USING scope_id::text;
ALTER TABLE public.training_recert_compliance_snapshots
  DROP CONSTRAINT IF EXISTS training_recert_compliance_snapshots_scope_check;
ALTER TABLE public.training_recert_compliance_snapshots
  ADD CONSTRAINT training_recert_compliance_snapshots_scope_check
  CHECK (scope IN ('global', 'client', 'curriculum', 'position'));

-- NULLS NOT DISTINCT is load-bearing: scope_id is NULL for the global scope, and
-- without it Postgres treats those rows as distinct and the daily upsert stops
-- deduping. Preserved from the index this replaces.
DROP INDEX IF EXISTS public.training_recert_compliance_snapshots_uidx;
CREATE UNIQUE INDEX training_recert_compliance_snapshots_uidx
  ON public.training_recert_compliance_snapshots (day, scope, scope_id, audience)
  NULLS NOT DISTINCT;

-- Read path is always audience-scoped now, so it leads the index.
DROP INDEX IF EXISTS public.training_recert_compliance_snapshots_read_idx;
CREATE INDEX training_recert_compliance_snapshots_read_idx
  ON public.training_recert_compliance_snapshots (audience, scope, scope_id, day);
