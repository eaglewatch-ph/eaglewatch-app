-- supabase/migrations/20260518101400_request_access_log.sql
--
-- Per-request read audit. Records which admin viewed which guard_request
-- detail page. Append-only: there's no UPDATE / DELETE policy because
-- nothing should ever rewrite history. ON DELETE CASCADE on request_id
-- removes log rows when the parent request itself is deleted (rare).
-- ON DELETE CASCADE on viewer_id removes a departed user's footprint
-- alongside their auth.users row.
--
-- Dedup decision: NONE at write time. The detail page logs every load,
-- including refreshes. Rationale: the dedup logic ("don't insert if
-- there's a row in the last N minutes") is a SELECT-before-INSERT race
-- in the general case and the row volume is bounded by admin team size
-- × #requests they actually open per day. If the table grows past
-- nuisance level, a periodic dedupe view or rollup is cheaper than a
-- per-write guard. Retention can be applied later via a single
-- DELETE … WHERE viewed_at < now() - interval '6 months' cron.
--
-- user_agent is captured opportunistically (next/headers makes it
-- trivial server-side); it helps distinguish browser hits from
-- automated scripts but is not required.

CREATE TABLE IF NOT EXISTS public.guard_request_access_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id  uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  viewer_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  viewed_at   timestamptz NOT NULL DEFAULT now(),
  user_agent  text
);

CREATE INDEX IF NOT EXISTS idx_guard_request_access_log_request
  ON public.guard_request_access_log (request_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_guard_request_access_log_viewer
  ON public.guard_request_access_log (viewer_id, viewed_at DESC);

ALTER TABLE public.guard_request_access_log ENABLE ROW LEVEL SECURITY;

-- Read: admins only. The detail page doesn't surface the log yet — a
-- future audit dashboard will — but if anyone queries this table from
-- the client they'd better be an admin. Pattern matches the rest of
-- the codebase: profiles.roles @> '{admin}'.
DROP POLICY IF EXISTS "admin_read" ON public.guard_request_access_log;
CREATE POLICY "admin_read" ON public.guard_request_access_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
      AND   p.roles @> ARRAY['admin']::text[]
    )
  );

-- Insert: any authenticated user can record their OWN view (viewer_id
-- must match auth.uid()). The app records its own reads; nobody can
-- fabricate someone else's hit.
DROP POLICY IF EXISTS "self_insert" ON public.guard_request_access_log;
CREATE POLICY "self_insert" ON public.guard_request_access_log
  FOR INSERT TO authenticated
  WITH CHECK (viewer_id = (SELECT auth.uid()));

COMMENT ON TABLE public.guard_request_access_log IS
  'Append-only log of detail-page views on guard_requests. Written fire-and-forget from the detail page server component; readable by admins only.';
