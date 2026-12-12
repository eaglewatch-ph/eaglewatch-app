-- #2218 + #2216 (part 2 of 2, TIGHTENING): bind the audit row to the request's state again, and give the co-guard votes real write policies.
-- Part 1 is 20261213100000_guard_request_atomic_writes.sql (the RPCs, the vote helper / trigger, the votes DELETE policy, the D1 filer refusal).
-- APPLY THIS FILE AFTER the merged code is deployed and a few minutes have passed (old in-flight two-call writers drained): the old code writes a
-- status UPDATE and THEN its audit row (or, for the revise, a vote DELETE / INSERT) in separate calls and relies on the policies below not being
-- there yet. Part 1 may be applied earlier; this file must not.
--
-- THE HOLE. (a) #2214 R1-B1 removed the current-status binding from the audit policy "actor_scoped_insert" because the status UPDATE and the audit
-- INSERT were two calls: a filer could append a supervisor-role row (to_status pending / cancelled) that did not match their own request's state.
-- Every session write now goes through guard_request_transition / guard_request_file, which write the audit row in the same transaction right
-- after the request write, so the binding can return. (b) The vote policies "authenticated_insert" / "authenticated_update" admit any active
-- user on any row and column: anyone could seed rows for a request that is not theirs, cast a vote for another guard or rewrite request_id /
-- coguard_id.
--
-- WHAT. (1) actor_scoped_insert = the #2214 policy plus, in the supervisor branch, AND r.status = guard_request_audit.to_status (the request's
-- CURRENT status after its own write). (2) DROP authenticated_insert / authenticated_update on guard_request_coguard_votes; CREATE
--   filer_seed_insert  INSERT: active, vote = no_response, voted_at NULL, the caller filed the request, it is an OPEN swap / consecutive-DO
--                      request, and the co-guard is an employee of the request's store other than its subject guard;
--   coguard_vote_update UPDATE (USING + CHECK): active, the caller is the co-guard (employees.user_id or linked_user_ids), the request is open
--                      (guard_request_accepts_votes, part 1); the column trigger of part 1 limits the change to vote (+ voted_at = now()).
-- open_request_delete (DELETE: the filer or an admin-tier user, OPEN request only, the open condition OUTSIDE the OR) was created in part 1 so
-- the RPC re-seed works in the deploy window; this file only asserts it is there.
--
-- RE-RUNNABLE. The audit policy's pre-check accepts EITHER the #2214 text (the pre-image) OR this file's own text (the post-image), compared after
-- white space is normalised; any other live text aborts with nothing applied (somebody changed the policy; read it before touching it).
-- LOCKS: DROP / CREATE POLICY takes brief ACCESS EXCLUSIVE locks on guard_request_audit and guard_request_coguard_votes; lock_timeout is set INSIDE the
-- block (5 s; on a timeout nothing is applied). No data change.
--
-- DEPLOY ORDER. Part 1 (before merge) -> merge + deploy -> wait for old calls to drain -> this file. A code rollback keeps working while this
-- file is applied (the RPCs satisfy the policies); the rollback order is: revert THIS file first, then the app; the RPCs stay installed.
--
-- HAND ROLLBACK (only on the owner's say-so):
--   DROP POLICY IF EXISTS "actor_scoped_insert" ON public.guard_request_audit;
--   CREATE POLICY "actor_scoped_insert" ON public.guard_request_audit FOR INSERT TO authenticated WITH CHECK (
--     (SELECT public.is_active_user()) AND actor_id = (SELECT auth.uid())
--     AND (reason IS NULL OR reason !~* '^\s*materiali[sz]ation\M') AND occurred_at = now()
--     AND ((actor_role NOT IN ('supervisor', 'cron') AND (SELECT public.is_admin_tier()))
--          OR (actor_role = 'supervisor' AND to_status IN ('pending', 'cancelled')
--              AND EXISTS (SELECT 1 FROM public.guard_requests r WHERE r.id = guard_request_audit.request_id AND r.filing_supervisor_id = (SELECT auth.uid())))));
--   DROP POLICY IF EXISTS "filer_seed_insert" ON public.guard_request_coguard_votes;
--   DROP POLICY IF EXISTS "coguard_vote_update" ON public.guard_request_coguard_votes;
--   CREATE POLICY "authenticated_insert" ON public.guard_request_coguard_votes FOR INSERT TO authenticated
--     WITH CHECK ((SELECT public.is_active_user()) AND (SELECT auth.role()) = 'authenticated');
--   CREATE POLICY "authenticated_update" ON public.guard_request_coguard_votes FOR UPDATE TO authenticated
--     USING ((SELECT public.is_active_user()) AND (SELECT auth.role()) = 'authenticated')
--     WITH CHECK ((SELECT public.is_active_user()) AND (SELECT auth.role()) = 'authenticated');

DO $policy$
DECLARE
  v_live text;
  v_pre  constant text := '(( SELECT is_active_user() AS is_active_user) AND (actor_id = ( SELECT auth.uid() AS uid)) AND ((reason IS NULL) OR (reason !~* ''^\s*materiali[sz]ation\M''::text)) AND (occurred_at = now()) AND (((actor_role <> ALL (ARRAY[''supervisor''::text, ''cron''::text])) AND ( SELECT is_admin_tier() AS is_admin_tier)) OR ((actor_role = ''supervisor''::text) AND (to_status = ANY (ARRAY[''pending''::text, ''cancelled''::text])) AND (EXISTS ( SELECT 1
   FROM guard_requests r
  WHERE ((r.id = guard_request_audit.request_id) AND (r.filing_supervisor_id = ( SELECT auth.uid() AS uid))))))))';
  v_post constant text := '(( SELECT is_active_user() AS is_active_user) AND (actor_id = ( SELECT auth.uid() AS uid)) AND ((reason IS NULL) OR (reason !~* ''^\s*materiali[sz]ation\M''::text)) AND (occurred_at = now()) AND (((actor_role <> ALL (ARRAY[''supervisor''::text, ''cron''::text])) AND ( SELECT is_admin_tier() AS is_admin_tier)) OR ((actor_role = ''supervisor''::text) AND (to_status = ANY (ARRAY[''pending''::text, ''cancelled''::text])) AND (EXISTS ( SELECT 1
   FROM guard_requests r
  WHERE ((r.id = guard_request_audit.request_id) AND (r.filing_supervisor_id = ( SELECT auth.uid() AS uid)) AND (r.status = guard_request_audit.to_status)))))))';
  norm   constant text := '\s+';
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- PRECONDITION: part 1 is installed
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_request_transition')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_request_file')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_request_accepts_votes')
     OR NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass AND polname = 'open_request_delete') THEN
    RAISE EXCEPTION 'apply 20261213100000_guard_request_atomic_writes.sql first (the RPCs, the vote helper and the votes DELETE policy are missing)';
  END IF;

  -- PRECONDITION: the live audit policy is the #2214 text or this file's own text
  SELECT regexp_replace(pg_get_expr(polwithcheck, polrelid), norm, ' ', 'g') INTO v_live
    FROM pg_policy WHERE polrelid = 'public.guard_request_audit'::regclass AND polname = 'actor_scoped_insert' AND polcmd = 'a';
  IF v_live IS NULL OR v_live NOT IN (regexp_replace(v_pre, norm, ' ', 'g'), regexp_replace(v_post, norm, ' ', 'g')) THEN
    RAISE EXCEPTION 'guard_request_audit actor_scoped_insert is neither the #2214 policy nor this migration''s: aborting with nothing applied (live: %)', v_live;
  END IF;

  DROP POLICY IF EXISTS "actor_scoped_insert" ON public.guard_request_audit;
  CREATE POLICY "actor_scoped_insert" ON public.guard_request_audit
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT public.is_active_user())
      AND actor_id = (SELECT auth.uid())
      -- reserved system wording: only definer code (cron / materialize) writes these
      AND (reason IS NULL OR reason !~* '^\s*materiali[sz]ation\M')
      -- the timestamp is the column default (now() = the transaction timestamp), never the caller's to choose
      AND occurred_at = now()
      AND (
        -- admin rows: only a real admin-tier user. actor_role is CHECK-constrained to supervisor | admin | cron, so "neither supervisor nor cron"
        -- IS the admin label; written that way so the policy carries no literal for the admin-tier ratchet (lint:rls-admin-tier)
        (actor_role NOT IN ('supervisor', 'cron') AND (SELECT public.is_admin_tier()))
        OR
        -- supervisor rows: only the filer, only the statuses a filer can produce, and (#2218, restoring what #2214 R1-B1 had to drop) only the
        -- request's CURRENT status: guard_request_transition / guard_request_file write the row right after the request write, in the same transaction
        (actor_role = 'supervisor'
          AND to_status IN ('pending', 'cancelled')
          AND EXISTS (SELECT 1 FROM public.guard_requests r
                       WHERE r.id = guard_request_audit.request_id
                         AND r.filing_supervisor_id = (SELECT auth.uid())
                         AND r.status = guard_request_audit.to_status))
      )
    );

  -- co-guard votes
  DROP POLICY IF EXISTS "authenticated_insert" ON public.guard_request_coguard_votes;
  DROP POLICY IF EXISTS "authenticated_update" ON public.guard_request_coguard_votes;
  DROP POLICY IF EXISTS "filer_seed_insert" ON public.guard_request_coguard_votes;
  DROP POLICY IF EXISTS "coguard_vote_update" ON public.guard_request_coguard_votes;

  CREATE POLICY "filer_seed_insert" ON public.guard_request_coguard_votes
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT public.is_active_user())
      AND vote = 'no_response'
      AND voted_at IS NULL
      AND EXISTS (SELECT 1 FROM public.guard_requests r
                   WHERE r.id = guard_request_coguard_votes.request_id
                     AND r.filing_supervisor_id = (SELECT auth.uid())
                     AND r.status IN ('pending', 'flagged')
                     AND r.request_type IN ('swap_day_off', 'consecutive_day_off')
                     AND EXISTS (SELECT 1 FROM public.employees e
                                  WHERE e.id = guard_request_coguard_votes.coguard_id
                                    AND e.detachment_id = r.detachment_id
                                    AND e.id <> r.subject_guard_id))
    );

  CREATE POLICY "coguard_vote_update" ON public.guard_request_coguard_votes
    FOR UPDATE TO authenticated
    USING (
      (SELECT public.is_active_user())
      AND EXISTS (SELECT 1 FROM public.employees e
                   WHERE e.id = guard_request_coguard_votes.coguard_id
                     AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())]::uuid[]))
      AND public.guard_request_accepts_votes(request_id)
    )
    WITH CHECK (
      (SELECT public.is_active_user())
      AND EXISTS (SELECT 1 FROM public.employees e
                   WHERE e.id = guard_request_coguard_votes.coguard_id
                     AND (e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())]::uuid[]))
      AND public.guard_request_accepts_votes(request_id)
    );
END
$policy$;

-- Postcondition
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_names  text;
BEGIN
  SELECT string_agg(polname::text, ',' ORDER BY polname) INTO v_names FROM pg_policy WHERE polrelid = 'public.guard_request_audit'::regclass;
  IF v_names IS DISTINCT FROM 'actor_scoped_insert,scoped_read' THEN
    problems := problems || format('guard_request_audit policies are [%s], expected [actor_scoped_insert,scoped_read]', v_names)::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_audit'::regclass AND polname = 'actor_scoped_insert' AND polcmd = 'a'
                    AND polwithcheck IS NOT NULL AND pg_get_expr(polwithcheck, polrelid) LIKE '%guard_request_audit.to_status%'
                    AND pg_get_expr(polwithcheck, polrelid) LIKE '%r.status = guard_request_audit.to_status%') THEN
    problems := problems || 'actor_scoped_insert does not bind the supervisor row to the request status'::text;
  END IF;
  SELECT string_agg(polname::text, ',' ORDER BY polname) INTO v_names FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass;
  IF v_names IS DISTINCT FROM 'coguard_vote_update,filer_seed_insert,open_request_delete,scoped_read' THEN
    problems := problems || format('guard_request_coguard_votes policies are [%s], expected [coguard_vote_update,filer_seed_insert,open_request_delete,scoped_read]', v_names)::text;
  END IF;
  IF (SELECT count(*) FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass
        AND ((polname = 'filer_seed_insert' AND polcmd = 'a' AND polwithcheck IS NOT NULL)
          OR (polname = 'coguard_vote_update' AND polcmd = 'w' AND polqual IS NOT NULL AND polwithcheck IS NOT NULL)
          OR (polname = 'open_request_delete' AND polcmd = 'd' AND polqual IS NOT NULL)
          OR (polname = 'scoped_read' AND polcmd = 'r'))) <> 4 THEN
    problems := problems || 'a votes policy has the wrong command or an empty expression'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'guard_request write policies: %', array_to_string(problems, '; ');
  END IF;
END
$post$;
