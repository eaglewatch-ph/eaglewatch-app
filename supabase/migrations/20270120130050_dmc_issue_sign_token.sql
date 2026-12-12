-- supabase/migrations/20270120130050_dmc_issue_sign_token.sql
--
-- WHY (#3032, PR #3147 review round 2, items R2-B1 / R2-B2 / R2-B3): 20270120130100 takes INSERT / UPDATE / DELETE on public.dmc_sign_tokens
-- from every session role, so sendForDigitalSigning wrote with the service role in two separate requests (insert the new token, then revoke
-- the others). That left three holes:
--   * two sends for one client + period racing: A inserts, B inserts, A revokes B's token, B revokes A's token -> zero live links while both
--     calls report success and both emails carry a dead link (R2-B1);
--   * the revoke failing after the insert committed -> a second live link beside the old one and no audit event (R2-B2);
--   * the manhour-dmc EDIT right was checked only in the app: the old session INSERT policy (dmc_sign_tokens_admin_all, 20270118130100)
--     re-checked it in the database, a service-role write does not (R2-B3).
--
-- WHAT: public.dmc_issue_sign_token(p_actor, p_client_id, p_period_code) returns (token, expires_at, recipient_email). SECURITY DEFINER, so it writes the table
-- that no session role can write, and everything the write needs is decided HERE, not by the caller:
--   1. a transaction-scoped advisory lock on client + period is taken FIRST (R3-B2), then the client row is read FOR SHARE (R5-B1, R6-B1) and
--      the live token rows of that client + period are locked FOR UPDATE (R7-B1): every wait comes before any check, so a queued
--      send decides eligibility on what the earlier send / contact edit committed, not on what it read before it waited, and no wait sits
--      between the checks and the write;
--   2. p_actor is an active admin-tier account that may EDIT and VIEW 'manhour-dmc': the exact predicate the old dmc_sign_tokens_admin_all
--      WITH CHECK used (an active super admin / department manager always; any other admin needs one classification with no 'all' / 'write'
--      restriction on the section AND one with no 'all' / 'read' restriction); otherwise 42501;
--   3. the client is opted into digital signing (signature_mode 'digital' / 'both') and has a portal email, as sendForDigitalSigning checks;
--   4. the other live tokens are revoked and the new one inserted in that one transaction (a failure rolls both back; two sends can no
--      longer revoke each other's token);
--   5. recipient_email is the portal address read in step 3 UNDER the lock: the link is emailed to that value, never to an address the caller read
--      before it queued (a contact changed while the send waited must not get the link; PR #3147 round 4, R4-B1);
--   6. the token and the 14-day expiry are generated here (two random uuids, 244 bits), never taken from the caller, so nobody can choose a
--      token or an expiry (the point of #3032); created_by = p_actor.
-- Not marked apply-after-deploy: the function must exist before the new build, which calls it, serves its first request. The grant migration
-- 20270120130100 (marked) removes the session writes after the deploy.
--
-- GRANTS (R3-B1): EXECUTE for service_role ONLY (REVOKE from PUBLIC, anon, authenticated). The function takes the actor as a parameter, so a
-- signed-in editor must not reach it straight through PostgREST: that would replace the client's emailed link and hand the editor a live token
-- with no dmc.token_issued audit row and no email. Only sendForDigitalSigning calls it, with the service client, after its session gates
-- (requireAdminSectionEdit + view right) and passing the session's own user id; it then writes the audit row and sends the email.
-- ROLLBACK: DROP FUNCTION public.dmc_issue_sign_token(uuid, uuid, text); the app then needs the previous build.

set local lock_timeout = '5s';

-- An earlier revision of this unmerged PR had the authenticated-callable two-arg overload (live never had it), and the return type changes below:
-- drop both so exactly one, service_role-only, function exists after any replay (PR #3147 round 4, R4-B2). The DROPs sit inside a DO block:
-- the Supabase MCP apply path refuses a TOP-LEVEL DROP and prod must run exactly this file (PR #3147 round 5, R5-F1).
DO $drop$ BEGIN
  DROP FUNCTION IF EXISTS public.dmc_issue_sign_token(uuid, text);
  DROP FUNCTION IF EXISTS public.dmc_issue_sign_token(uuid, uuid, text);
END $drop$;

CREATE OR REPLACE FUNCTION public.dmc_issue_sign_token(p_actor uuid, p_client_id uuid, p_period_code text)
RETURNS TABLE (token text, expires_at timestamptz, recipient_email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_expires timestamptz := now() + interval '14 days';
  v_mode text;
  v_email text;
  v_found boolean;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- one send at a time per client + period, taken BEFORE any eligibility check: a send that queued here re-reads the actor's rights and the
  -- client's opt-in as the earlier send committed them, and the revoke below sees every token an earlier send inserted
  PERFORM pg_advisory_xact_lock(hashtext('dmc_issue_sign_token:' || p_client_id::text || ':' || p_period_code));

  -- FOR SHARE: a contact edit still in flight (it holds the row lock) is waited for, and a later edit waits for this transaction, so the
  -- address returned below is the committed current one (PR #3147 round 5, R5-B1). It sits HERE, before the actor check and the client
  -- validations, because it is the one other wait in this function: a wait between the rights check and the write would let rights withdrawn
  -- during it go unread (PR #3147 round 6, R6-B1).
  SELECT c.signature_mode, c.dmc_portal_email INTO v_mode, v_email FROM public.clients c WHERE c.id = p_client_id FOR SHARE;
  v_found := FOUND;
  -- the live token rows of this client + period, locked here too: the client portal updates last_seen_at on a live token and holds that row lock
  -- until it commits, so the revoke below would wait on it AFTER the rights check (PR #3147 round 7, R7-B1). Waiting here instead keeps every
  -- wait ahead of the checks; the revoke then finds its rows already locked by this transaction.
  PERFORM 1 FROM public.dmc_sign_tokens t
   WHERE t.client_id = p_client_id AND t.period_code = p_period_code AND t.revoked_at IS NULL
     FOR UPDATE;

  -- same predicate as the old dmc_sign_tokens_admin_all WITH CHECK: edit AND view right on manhour-dmc
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_actor AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
           EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
           )
           AND EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  IF NOT v_found THEN
    RAISE EXCEPTION 'Client not found' USING ERRCODE = '22023';
  END IF;
  IF coalesce(v_mode, 'paper') NOT IN ('digital', 'both') THEN
    RAISE EXCEPTION 'Client is not opted into digital signing.' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'Client has no DMC portal email set.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.dmc_sign_tokens t
     SET revoked_at = now()
   WHERE t.client_id = p_client_id AND t.period_code = p_period_code AND t.revoked_at IS NULL;

  INSERT INTO public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
  VALUES (v_token, p_client_id, p_period_code, v_expires, p_actor);

  RETURN QUERY SELECT v_token, v_expires, v_email;
END
$fn$;
COMMENT ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) IS
  'Issues a client DMC signing link (#3032), service_role only: serialises per client + period first, then re-checks p_actor''s manhour-dmc edit+view right, the client''s digital opt-in and portal email, revokes the other live tokens and inserts a new server-generated token in one transaction; returns the portal address it validated under the lock.';
REVOKE ALL ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) TO service_role;
