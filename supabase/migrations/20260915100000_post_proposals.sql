-- 20260915100000_post_proposals.sql
-- Supervisor-proposed detachment post setup (spec docs/superpowers/specs/2026-09-04-supervisor-post-proposals-design.md,
-- plan docs/superpowers/plans/2026-09-14-supervisor-post-proposals.md §0).
-- A proposal is a delta against detachment_posts, applied by apply_post_proposal() (next migration).

CREATE TABLE public.detachment_post_proposals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid REFERENCES public.detachments(id) ON DELETE CASCADE,
  template_name  text,                                   -- non-null => a template, never applied
  status         text NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','submitted','approved','rejected')),
  proposed_by    uuid NOT NULL REFERENCES auth.users(id),  -- auth user, NOT employees: admins have no employees row
  submitted_at   timestamptz,
  reviewed_by    uuid REFERENCES auth.users(id),
  reviewed_at    timestamptz,
  reject_reason  text,
  idof_entry_id  uuid REFERENCES public.idof_entries(id) ON DELETE SET NULL,
  applied_at     timestamptz,
  enable_dar     boolean NOT NULL DEFAULT true,           -- "enable DAR on approval" checkbox, persisted so bulk approve honours it
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (detachment_id IS NOT NULL OR template_name IS NOT NULL),
  CHECK (template_name IS NULL OR status = 'draft'),      -- templates never move through the workflow
  CHECK (status <> 'rejected' OR reject_reason IS NOT NULL)
);

-- At most ONE open proposal per detachment (seven Eton supervisors cannot open seven drafts).
CREATE UNIQUE INDEX detachment_post_proposals_one_open_per_det
  ON public.detachment_post_proposals (detachment_id)
  WHERE status IN ('draft','submitted') AND template_name IS NULL;

-- Template names are unique org-wide (detachment_id NULL) and per detachment.
CREATE UNIQUE INDEX detachment_post_proposals_template_name_uniq
  ON public.detachment_post_proposals (COALESCE(detachment_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(template_name))
  WHERE template_name IS NOT NULL;

CREATE INDEX detachment_post_proposals_status_idx
  ON public.detachment_post_proposals (status, submitted_at);

CREATE TABLE public.detachment_post_proposal_items (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id          uuid NOT NULL REFERENCES public.detachment_post_proposals(id) ON DELETE CASCADE,
  op                   text NOT NULL CHECK (op IN ('create','update','deactivate')),
  post_id              uuid REFERENCES public.detachment_posts(id) ON DELETE CASCADE,
  expected_updated_at  timestamptz,                       -- live post's updated_at when captured (update/deactivate)
  sort_order           int  NOT NULL DEFAULT 0,           -- editor order only; display_order is assigned by the RPC
  post_code            text,
  post_name            text,
  shift_filter         text CHECK (shift_filter IS NULL OR shift_filter IN ('DS','NS','BOTH')),
  command_role         text CHECK (command_role IS NULL OR command_role IN ('dc','adc')),
  days_active          text[] CHECK (days_active IS NULL OR days_active <@ ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']::text[]),
  post_type            text CHECK (post_type IS NULL OR post_type IN ('permanent','temporary')),
  area_id              uuid REFERENCES public.inspection_quadrants(id) ON DELETE SET NULL,
  area_name            text,                              -- names a NEW area when area_id is null
  ds_start time, ds_end time, ns_start time, ns_end time,
  note                 text,                              -- mandatory for op='deactivate' (enforced in validate.ts + RPC)
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (op = 'create' OR post_id IS NOT NULL),
  CHECK (op <> 'create' OR (post_code IS NOT NULL AND post_name IS NOT NULL AND shift_filter IS NOT NULL
                            AND days_active IS NOT NULL AND post_type IS NOT NULL)),
  CHECK (op <> 'deactivate' OR note IS NOT NULL),
  -- post_id is NULL exactly when the item creates a post. Without this a 'create' item could carry
  -- a live post_id and be silently CASCADE-deleted when that unrelated post is removed elsewhere.
  CHECK (op <> 'create' OR post_id IS NULL),
  -- The optimistic lock is only a lock if it is always captured: apply_post_proposal() skips the
  -- staleness test when expected_updated_at IS NULL, so a nullable column here would let an
  -- approval clobber a concurrent admin edit with no warning.
  CHECK (op = 'create' OR expected_updated_at IS NOT NULL),
  -- Mirror of detachment_posts_command_role_consistent_chk (20260520030000) so an incoherent
  -- command role fails at capture with a clear message, instead of as a raw constraint violation
  -- at the last step of admin approval. Silent when the pair is not fully specified.
  CHECK (
    command_role IS NULL
    OR post_type IS NULL OR shift_filter IS NULL
    OR (command_role = 'dc'  AND post_type = 'permanent' AND shift_filter = 'DS')
    OR (command_role = 'adc' AND post_type = 'permanent' AND shift_filter = 'NS')
  )
);
-- A live post appears at most once per proposal.
CREATE UNIQUE INDEX detachment_post_proposal_items_post_uniq
  ON public.detachment_post_proposal_items (proposal_id, post_id) WHERE post_id IS NOT NULL;
CREATE INDEX detachment_post_proposal_items_proposal_idx
  ON public.detachment_post_proposal_items (proposal_id, sort_order);

-- updated_at touch (same shape as detachment_posts_touch_updated_at)
CREATE OR REPLACE FUNCTION public.post_proposals_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER detachment_post_proposals_touch_upd BEFORE UPDATE ON public.detachment_post_proposals
  FOR EACH ROW EXECUTE FUNCTION public.post_proposals_touch_updated_at();
CREATE TRIGGER detachment_post_proposal_items_touch_upd BEFORE UPDATE ON public.detachment_post_proposal_items
  FOR EACH ROW EXECUTE FUNCTION public.post_proposals_touch_updated_at();

-- ---------------------------------------------------------------- RLS
ALTER TABLE public.detachment_post_proposals       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detachment_post_proposal_items  ENABLE ROW LEVEL SECURITY;

-- Admin: everything (mirrors detachment_posts_admin_all).
CREATE POLICY post_proposals_admin_all ON public.detachment_post_proposals
  FOR ALL TO authenticated
  USING     ((select public.is_active_user()) AND (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((select public.is_active_user()) AND (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

-- Supervisor (primary OR actively covering — is_inspection_supervisor is the 09-11 fix, do not hand-roll).
-- Templates (detachment_id NULL) are readable by every supervisor; only admins write org-wide templates.
CREATE POLICY post_proposals_supervisor_select ON public.detachment_post_proposals
  FOR SELECT TO authenticated
  USING ((select public.is_active_user())
         AND (detachment_id IS NULL OR public.is_inspection_supervisor(detachment_id)));
CREATE POLICY post_proposals_supervisor_insert ON public.detachment_post_proposals
  FOR INSERT TO authenticated
  WITH CHECK ((select public.is_active_user())
              AND detachment_id IS NOT NULL
              AND public.is_inspection_supervisor(detachment_id)
              AND proposed_by = (select auth.uid())
              AND status = 'draft');
CREATE POLICY post_proposals_supervisor_update ON public.detachment_post_proposals
  FOR UPDATE TO authenticated
  USING ((select public.is_active_user())
         AND detachment_id IS NOT NULL
         AND public.is_inspection_supervisor(detachment_id)
         AND status IN ('draft','submitted'))
  WITH CHECK ((select public.is_active_user())
              AND detachment_id IS NOT NULL
              AND public.is_inspection_supervisor(detachment_id));
-- No supervisor DELETE: withdrawing is status -> draft; abandoning a draft empties its items.

CREATE POLICY post_proposal_items_admin_all ON public.detachment_post_proposal_items
  FOR ALL TO authenticated
  USING     ((select public.is_active_user()) AND (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((select public.is_active_user()) AND (SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);
CREATE POLICY post_proposal_items_supervisor_select ON public.detachment_post_proposal_items
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.detachment_post_proposals p
                 WHERE p.id = proposal_id
                   AND (p.detachment_id IS NULL OR public.is_inspection_supervisor(p.detachment_id))));
-- Items are writable only while the parent is a DRAFT the supervisor can reach.
CREATE POLICY post_proposal_items_supervisor_write ON public.detachment_post_proposal_items
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.detachment_post_proposals p
                 WHERE p.id = proposal_id AND p.status = 'draft' AND p.detachment_id IS NOT NULL
                   AND public.is_inspection_supervisor(p.detachment_id)))
  WITH CHECK (EXISTS (SELECT 1 FROM public.detachment_post_proposals p
                 WHERE p.id = proposal_id AND p.status = 'draft' AND p.detachment_id IS NOT NULL
                   AND public.is_inspection_supervisor(p.detachment_id)));

-- ---------------------------------------------------------------- pin trigger
-- A policy cannot see OLD, so a supervisor's UPDATE could set status='approved'. Non-admin callers
-- may only move draft->submitted and submitted->draft (withdraw, while unreviewed) and may not
-- touch the review columns. Every other transition happens inside the DEFINER RPCs, which run as
-- service_role (auth.uid() IS NULL) and are let through by the first branch.
-- NOTE plpgsql does not short-circuit AND; keep the tests as separate IFs (DAR PR2b trap).
CREATE OR REPLACE FUNCTION public.post_proposals_pin_workflow()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_admin boolean := false;
  v_stamp boolean := false;   -- draft -> submitted
  v_clear boolean := false;   -- submitted -> draft (withdraw)
BEGIN
  -- Classify the transition FIRST, for every caller. submitted_at must be stamped by whoever
  -- performs draft->submitted — admin, supervisor or service role. Doing this below the admin
  -- early-return (as this function originally did) meant an ADMIN submitting a proposal left
  -- submitted_at NULL, which the (status, submitted_at) review-queue index and the queue's
  -- "Submitted" column both read. The supervisor path stamped correctly, so a supervisor-only
  -- RLS proof passed while the admin path was silently broken — caught by a UI smoke, not SQL.
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF    OLD.status = 'draft'     AND NEW.status = 'submitted' THEN v_stamp := true;
    ELSIF OLD.status = 'submitted' AND NEW.status = 'draft'     THEN v_clear := true;
    END IF;
  END IF;

  IF v_uid IS NOT NULL THEN
    SELECT roles @> ARRAY['admin']::text[] INTO v_admin FROM public.profiles WHERE id = v_uid;

    IF NOT COALESCE(v_admin, false) THEN
      -- Bookkeeping a non-admin may never author. Pinned rather than raised, so a legitimate
      -- draft->submitted UPDATE that merely echoes these columns still succeeds; the stamp at
      -- the end of this function re-applies the correct value. Leaving submitted_at writable
      -- would let a filer reorder the review queue.
      NEW.created_at   := OLD.created_at;
      NEW.submitted_at := OLD.submitted_at;

      IF NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
         OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
         OR NEW.reject_reason IS DISTINCT FROM OLD.reject_reason
         OR NEW.applied_at IS DISTINCT FROM OLD.applied_at
         OR NEW.idof_entry_id IS DISTINCT FROM OLD.idof_entry_id
         OR NEW.template_name IS DISTINCT FROM OLD.template_name
         OR NEW.detachment_id IS DISTINCT FROM OLD.detachment_id
         OR NEW.proposed_by IS DISTINCT FROM OLD.proposed_by THEN
        RAISE EXCEPTION 'post_proposals: review columns are admin-only' USING ERRCODE = '42501';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF v_clear AND OLD.reviewed_at IS NOT NULL THEN
          RAISE EXCEPTION 'post_proposals: already reviewed' USING ERRCODE = '42501';
        END IF;
        IF NOT (v_stamp OR v_clear) THEN
          RAISE EXCEPTION 'post_proposals: transition % -> % is admin-only', OLD.status, NEW.status USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_stamp THEN NEW.submitted_at := now();  END IF;
  IF v_clear THEN NEW.submitted_at := NULL;   END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.post_proposals_pin_workflow() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER detachment_post_proposals_pin_workflow BEFORE UPDATE ON public.detachment_post_proposals
  FOR EACH ROW EXECUTE FUNCTION public.post_proposals_pin_workflow();

-- ---------------------------------------------------------------- grants (Supabase auto-exposes nothing since 2026-10-30 rule)
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detachment_post_proposals      TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.detachment_post_proposal_items TO authenticated;
GRANT ALL ON public.detachment_post_proposals      TO service_role;
GRANT ALL ON public.detachment_post_proposal_items TO service_role;
REVOKE ALL ON public.detachment_post_proposals, public.detachment_post_proposal_items FROM anon;
