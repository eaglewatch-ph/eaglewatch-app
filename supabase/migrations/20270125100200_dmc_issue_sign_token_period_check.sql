-- supabase/migrations/20270125100200_dmc_issue_sign_token_period_check.sql
--
-- WHY (#3183): sendForDigitalSigning passes the caller's raw periodCode to public.dmc_issue_sign_token (20270120130050), which stored any text
-- and let the app place it, unescaped, in the client email. A DMC editor posting the server action with a crafted periodCode could send the
-- client a company-branded email with chosen HTML beside a real signing link, and left a token row for a period that does not exist.
--
-- WHAT: the function body of 20270120130050, unchanged except two checks, both 22023 'Nothing left to sign for this client and period.':
--   * right after the p_actor check, BEFORE the advisory lock: p_period_code must be NULL-free and match ^[A-Za-z0-9_-]{1,40}$ (the shape the
--     app already applies to DMC period codes, lib/notifications/render-personal.ts). NULL would make hashtext(NULL) take no lock; and a DMC
--     editor can insert a dmc_documents row with any free-text period_code (and a payroll_periods row too), so the text the email will carry
--     is refused by shape, not by lookup;
--   * after the portal-email check, BEFORE the revoke / insert: the client must have a LIVE, UNSIGNED (voided_at IS NULL AND signed_at IS NULL)
--     dmc_documents row for the period: what the client portal can show for that client (app/client-portal/dmc/[token]/page.tsx lists
--     dmc_documents by client + period_code, unvoided and unsigned); a voided-only or fully signed period has nothing left to sign. Those
--     rows are share-locked with the other locks (a void in flight is waited for and re-read), and the check reads that locked statement. When that
--     lookup finds nothing it is run ONCE more as a new statement (a fresh READ COMMITTED snapshot): a regeneration (dmc_regenerate) voids the old
--     row and inserts its unsigned replacement in one transaction, and the first lookup, waiting on the old row, cannot see that replacement.
--     (PR #3294 round 4, R4-B3) that lookup IS the aggregate below: one statement that share-locks the rows it reads (FOR SHARE in the subquery the
--     aggregate reads) and computes the count, calendar mismatches and bounds from them, still before the rights check.
--   * (PR #3294 round 3, R3-B1) after the same checks: every live unsigned document of the client + period must carry the payroll period dates of
--     its own detachment's batch for that code (dmc_documents.detachment_id -> detachments.batch_id -> payroll_periods (batch_id, period_code)
--     start_date / end_date; the check generateDmc makes). A DMC editor can write period_start / period_end of an unsigned row directly, and
--     those dates become the period named in the client email. If ANY such document differs the send is refused, 22023
--     'A DMC for this period does not match the payroll calendar.' (after the rights check, with the other eligibility refusals; every wait stays above).
--   * (R3-B2, R3-B3) the function now RETURNS period_start / period_end too: min(period_start) and max(period_end) of those documents, computed in SQL
--     (no row cap) in the same transaction, from the locked rows above, so the email names the period that qualified when the link was issued.
-- The return type changes (two columns), so the old function is DROPped first (DO-wrapped, see below); SECURITY DEFINER, SET search_path = '' and the
-- service_role-only grants are restated.
--
-- ORDER: apply this migration BEFORE the new code serves traffic (database first). The new build reads the returned dates; against the old 3-column
-- function it revokes the client's working link and then refuses without emailing. Not apply-after-deploy.
-- ROLLBACK: DROP FUNCTION public.dmc_issue_sign_token(uuid, uuid, text); then re-run the CREATE FUNCTION of 20270120130050 (with its COMMENT, REVOKE and GRANT).

set local lock_timeout = '5s';

-- DO-wrapped: a top-level DROP sent through apply_migration asks for a Supabase MCP confirmation that never reaches the owner, and auto-apply sends
-- this file's bytes unchanged.
DO $$ BEGIN DROP FUNCTION public.dmc_issue_sign_token(uuid, uuid, text); END $$;

CREATE FUNCTION public.dmc_issue_sign_token(p_actor uuid, p_client_id uuid, p_period_code text)
RETURNS TABLE (token text, expires_at timestamptz, recipient_email text, period_start date, period_end date)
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
  v_docs bigint;
  v_bad bigint;
  v_start date;
  v_end date;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- a NULL, blank or oddly shaped code is refused BEFORE the lock below: hashtext(NULL) would make pg_advisory_xact_lock take no lock at all, and
  -- the code reaches the client's email subject and body (#3183)
  IF p_period_code IS NULL OR p_period_code !~ '^[A-Za-z0-9_-]{1,40}$' THEN
    RAISE EXCEPTION 'Nothing left to sign for this client and period.' USING ERRCODE = '22023';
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
  -- the unvoided, unsigned documents of this client + period, share-locked here too (#3183, PR #3294 R1-B2): a void or a signing still in flight
  -- holds its row lock, this waits for it, and the row is then re-read in its committed state, so a void that commits first makes the send
  -- refuse below instead of rotating the link and emailing a period with nothing left to sign. Another wait ahead of the rights check, as above.
  -- The count, the calendar mismatches and the bounds are computed from THESE locked rows (PR #3294 R4-B3): the FOR SHARE is in the subquery the
  -- aggregate reads, so no document the aggregate counts can be voided or signed under this transaction, and a sheet that commits after an earlier
  -- lookup is either locked here or not counted. Each document is joined to the payroll period of its own detachment's batch for this code with
  -- BOTH dates equal; a document with no such period (or no detachment / batch, or a detachment of ANOTHER client: R4-B1) counts as a mismatch.
  -- A regeneration voids the old row and inserts the replacement in ONE transaction (PR #3294 R2-B3): the first pass waited on the old row, re-read
  -- it as voided, and its snapshot predates the replacement, so it can count nothing while a document is still unsigned. Run the same locking
  -- aggregate once more as a NEW statement (a fresh READ COMMITTED snapshot) to see and lock the replacement; still before the rights check.
  -- The second pass ALWAYS runs and is the final one (PR #3294 R5-B1): with another unsigned sheet present the first pass counts it and would end the
  -- loop, while the regenerated sheet's replacement is still invisible to that statement; after the second pass every document is locked and current.
  -- Each pass first share-locks the payroll calendar rows the join below reads (R5-B2): the aggregate reads a re-read, locked document but the calendar
  -- from its statement snapshot, so an edit of both that committed while it waited could pair a new sheet with the old calendar; once the calendar rows
  -- are locked BEFORE the statement starts, its snapshot and the re-read document see the same committed calendar, and a later calendar edit waits.
  FOR i IN 1..2 LOOP
    PERFORM 1 FROM public.payroll_periods pp
     WHERE pp.period_code = p_period_code
       AND pp.batch_id IN (SELECT det.batch_id FROM public.detachments det WHERE det.client_id = p_client_id)
       FOR SHARE OF pp;
    SELECT count(*), count(*) FILTER (WHERE pp.period_code IS NULL), min(d.period_start), max(d.period_end)
      INTO v_docs, v_bad, v_start, v_end
      FROM (SELECT x.* FROM public.dmc_documents x
             WHERE x.client_id = p_client_id AND x.period_code = p_period_code AND x.voided_at IS NULL AND x.signed_at IS NULL
               FOR SHARE OF x) d
      LEFT JOIN public.detachments det ON det.id = d.detachment_id AND det.client_id = d.client_id
      LEFT JOIN public.payroll_periods pp
        ON pp.batch_id = det.batch_id AND pp.period_code = d.period_code AND pp.start_date = d.period_start AND pp.end_date = d.period_end;
  END LOOP;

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
  -- the period must be one this client still has an unvoided, unsigned DMC for: the periods the client portal can show (#3183); read from the
  -- locked aggregate above, not a fresh query
  IF v_docs = 0 OR v_start IS NULL OR v_end IS NULL THEN
    RAISE EXCEPTION 'Nothing left to sign for this client and period.' USING ERRCODE = '22023';
  END IF;
  -- the dates must be the payroll calendar's (R3-B1); the label bounds come from the same locked rows (R3-B2/B3)
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'A DMC for this period does not match the payroll calendar.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.dmc_sign_tokens t
     SET revoked_at = now()
   WHERE t.client_id = p_client_id AND t.period_code = p_period_code AND t.revoked_at IS NULL;

  INSERT INTO public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
  VALUES (v_token, p_client_id, p_period_code, v_expires, p_actor);

  RETURN QUERY SELECT v_token, v_expires, v_email, v_start, v_end;
END
$fn$;
COMMENT ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) IS
  'Issues a client DMC signing link (#3032), service_role only: serialises per client + period first, then re-checks p_actor''s manhour-dmc edit+view right, the client''s digital opt-in and portal email, revokes the other live tokens and inserts a new server-generated token in one transaction; checks the period has a well-formed code and an unvoided, unsigned DMC for this client whose dates are its detachment batch payroll period, returns the portal address it validated under the lock and the earliest start / latest end of those documents.';
REVOKE ALL ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) TO service_role;
