-- supabase/migrations/20260518101300_guard_request_comments.sql
--
-- Comment thread on guard_requests so the filing supervisor and
-- reviewing admin can talk back-and-forth on a request before / during
-- the flag-or-approve decision. The existing single-shot fields
-- (admin_note, supervisor_reason) stayed as point-in-time decision
-- records; comments are the conversation log.
--
-- Read scope: any authenticated user the parent request's RLS already
-- admits. We don't re-derive that — the WITH clause on the parent
-- table is the single source of truth.
--
-- Write: gated by the server action (postComment), which checks
-- "filing supervisor or admin." Insert policy is broad-authenticated
-- because anything stricter would either duplicate the auth.ts
-- requireAdmin logic in SQL or block the supervisor path. Audit lives
-- in created_at + author_id on the row itself.

CREATE TABLE IF NOT EXISTS public.guard_request_comments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id  uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  author_role text NOT NULL CHECK (author_role IN ('supervisor','admin')),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_guard_request_comments_request
  ON public.guard_request_comments (request_id, created_at);

ALTER TABLE public.guard_request_comments ENABLE ROW LEVEL SECURITY;

-- Read: piggyback on the parent request's RLS — if the user can see the
-- parent, they can see its comments. The EXISTS subquery is the gating
-- mechanism because RLS on the parent is what actually filters.
DROP POLICY IF EXISTS "scoped_read" ON public.guard_request_comments;
CREATE POLICY "scoped_read" ON public.guard_request_comments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.guard_requests r
      WHERE r.id = guard_request_comments.request_id
    )
  );

-- Insert: any authenticated user. App-level postComment verifies the
-- caller is the filing supervisor OR an admin before doing anything;
-- this policy is the lower-bound floor (no anon writes).
DROP POLICY IF EXISTS "authenticated_insert" ON public.guard_request_comments;
CREATE POLICY "authenticated_insert" ON public.guard_request_comments
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.role()) = 'authenticated');

COMMENT ON TABLE public.guard_request_comments IS
  'Conversation thread between filing supervisor and reviewing admin on a guard_requests row. Separate from the audit log (guard_request_audit) which records status transitions only.';
