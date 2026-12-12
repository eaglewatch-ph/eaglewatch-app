-- website_leads_trash — recoverable delete for the Website Leads inbox.
--
-- DESIGN NOTE (why a move, not a `deleted_at` flag):
-- 24 files read website_inquiries / website_applications — the dashboard funnel
-- cards, the stale-lead anomaly, the sidebar nav badge, the new-items banner,
-- the activity stream, THREE crons that send outbound email (dispatch, digest,
-- survey reminders), and the PUBLIC applicant-status checker. Flagging a row in
-- place would require a `deleted_at is null` filter in every one of them, and a
-- single miss leaks a deleted lead into a report or an email to a real person,
-- silently. Moving the row out of the base table means every existing reader
-- stays correct with no change at all.
--
-- The full original row is preserved as jsonb so a restore is byte-faithful,
-- including the `meta` breadcrumbs (status_history, converted, proposal_sent_at,
-- survey, documents) that later stages depend on.

CREATE TABLE IF NOT EXISTS public.website_leads_trash (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_table    text NOT NULL CHECK (source_table IN ('website_inquiries', 'website_applications')),
  lead_id         uuid NOT NULL,
  -- The complete original row. Restore re-inserts this verbatim.
  payload         jsonb NOT NULL,
  -- Denormalised for the Trash list so it renders without parsing payload.
  label           text,
  status          text,
  lead_created_at timestamptz,
  deleted_at      timestamptz NOT NULL DEFAULT now(),
  deleted_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  -- One trash entry per lead; a restore removes the row, so re-deleting later
  -- inserts cleanly. Also makes the restore path idempotent under a double-click.
  UNIQUE (source_table, lead_id)
);

-- Trash is listed newest-first; `id` is the unique tiebreak that keeps .range()
-- paging stable (CLAUDE.md — non-unique ORDER BY silently overlaps pages).
CREATE INDEX IF NOT EXISTS website_leads_trash_deleted_at_idx
  ON public.website_leads_trash (deleted_at DESC, id);

ALTER TABLE public.website_leads_trash ENABLE ROW LEVEL SECURITY;

-- Read-only for admins. Restore / purge deliberately have NO policy: those go
-- through the service-role client in actions.ts, mirroring how the hard delete
-- already worked (website_inquiries / website_applications carry no DELETE
-- policy by design, so the app gate — Super Admin + Department Manager — is the
-- single place the permission is expressed).
CREATE POLICY website_leads_trash_admin_read
  ON public.website_leads_trash FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

-- Supabase no longer auto-exposes new public tables to PostgREST (2026-10-30).
GRANT SELECT ON public.website_leads_trash TO authenticated;
GRANT ALL    ON public.website_leads_trash TO service_role;
