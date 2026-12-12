-- pipeline: apply-after-deploy
-- supabase/migrations/20270201110300_dmc_rpcs_section_view.sql
--
-- WHY (#3175, review R1-B2): 20270201110200 narrows the dmc_documents / dmc_line_items policies to the section VIEW right of 'manhour-dmc', and
-- the server actions (generate, regenerate, signed-scan upload) refuse a read-restricted editor. But dmc_regenerate and
-- dmc_refresh_beyond_supplement are SECURITY DEFINER, executable by authenticated, and test only the 'all' / 'write' (edit) restriction, so an admin
-- with a 'read' restriction on the section (edit allowed) could still call them directly, void the live sheet / supplement and insert a replacement
-- (and tell a live sheet from none by the EWD01 / 22023 answers). The database has to refuse what the action refuses.
--
-- WHAT: both functions re-created with CREATE OR REPLACE, bodies restated exactly from their latest definitions (dmc_regenerate:
-- 20270116101700; dmc_refresh_beyond_supplement: 20270114100100; no later migration redefines or ALTERs either), with ONE added step each (a third function,
-- dmc_issue_sign_token, is handled at the end of this file, R3-B2):
-- after the existing edit check, the caller must also be able to VIEW 'manhour' AND 'manhour-dmc' (the Manhour layout and the DMC page; an active admin-tier
-- super admin / department manager always; any other admin needs, for each key, one classification with no 'all' or 'read' restriction), the same
-- both-keys predicate as the four policies of 20270201110200 and the action gates (#3175 R1-B1). Refused with 42501 'not authorized' before any lock, read of dmc_documents or write. SECURITY DEFINER, SET search_path and the
-- grants are unchanged (restated below).
--
-- GRANTS (unchanged): dmc_issue_sign_token: PUBLIC, anon and authenticated revoked, service_role granted (restated at the end). dmc_regenerate: PUBLIC and anon revoked, authenticated and service_role granted (the body refuses service_role).
-- dmc_refresh_beyond_supplement: PUBLIC, anon and service_role revoked, authenticated granted.
--
-- ORDER: sorts after 20270201110200 and is marked like it: applied after the deploy. The app already refuses these callers, so no app path
-- changes; only a direct RPC call by a read-restricted editor is newly refused.
-- (R3-B2) dmc_issue_sign_token (service_role only; its latest body is 20270125100200) gets the same VIEW predicate on 'manhour' in its own actor re-check,
-- which runs after the lock waits: only that check changes, the rest of the body, SECURITY DEFINER, SET search_path = '' and the grants are as before.
-- ROLLBACK: re-run the function bodies of 20270116101700 (dmc_regenerate), 20270114100100 (dmc_refresh_beyond_supplement) and 20270125100200
-- (dmc_issue_sign_token, its CREATE FUNCTION body without the DROP; CREATE OR REPLACE works); grants unchanged.

set local lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.dmc_regenerate(
  p_detachment_id uuid,
  p_period_code text,
  p_period_type text,
  p_period_start date,
  p_period_end date,
  p_client_id uuid,
  p_reason text,
  p_actor uuid,
  p_pdf_path text DEFAULT NULL,
  p_prepared_by_name text DEFAULT NULL,
  p_reviewed_by_name text DEFAULT NULL,
  p_render_props jsonb DEFAULT NULL,
  p_group_label text DEFAULT NULL,
  p_expected_live_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  new_id uuid;
  v_live public.dmc_documents%ROWTYPE;
  v_pre  text := p_detachment_id::text || '/' || p_period_code || '/' || p_period_type || '/';
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- the section VIEW right too (#3175): an editor barred from reading the section may not void / replace its sheets through this function either
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
         EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
         )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  -- the file the caller uploaded must be this period's own and really be in storage; checked before the live document is voided
  IF p_pdf_path IS NOT NULL THEN
    IF left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
       OR substr(p_pdf_path, length(v_pre) + 1) !~ '^unsigned-[0-9]+\.pdf$'
       OR NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path) THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- the live document of the key is locked before any write; the replacement takes its client and period from this row, never from the caller
  SELECT * INTO v_live
    FROM public.dmc_documents
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    IF p_expected_live_id IS NOT NULL THEN
      RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
    END IF;
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;
  -- it must still be the one the caller saw (checked before anything is voided or inserted)
  IF p_expected_live_id IS NOT NULL AND v_live.id IS DISTINCT FROM p_expected_live_id THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;
  -- a caller that names the live row it rendered, or sends the PDF / frozen chart it rendered, also states the client and dates it rendered from:
  -- if the row was corrected in place since, its PDF and frozen chart no longer match it, so refuse (the app discards the upload on EWD01)
  -- instead of attaching them to the new values; only an unstamped call (id, PDF and chart all NULL, e.g. the eight-argument call) skips this
  IF (p_expected_live_id IS NOT NULL OR p_pdf_path IS NOT NULL OR p_render_props IS NOT NULL)
     AND (p_client_id IS DISTINCT FROM v_live.client_id
          OR p_period_start IS DISTINCT FROM v_live.period_start
          OR p_period_end IS DISTINCT FROM v_live.period_end) THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  UPDATE public.dmc_documents
     SET voided_at = now(), voided_reason = p_reason, updated_at = now()
   WHERE detachment_id = p_detachment_id AND period_code = p_period_code
     AND period_type = p_period_type AND voided_at IS NULL;

  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type,
                                    period_start, period_end, created_by,
                                    pdf_path, prepared_by_name, reviewed_by_name, render_props, group_label)
  VALUES (p_detachment_id, v_live.client_id, p_period_code, p_period_type,
          v_live.period_start, v_live.period_end, auth.uid(),
          p_pdf_path, p_prepared_by_name, p_reviewed_by_name, p_render_props, p_group_label)
  RETURNING id INTO new_id;
  RETURN new_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.dmc_refresh_beyond_supplement(
  p_payroll_id uuid,
  p_expected_live_id uuid,
  p_action text,
  p_pdf_path text,
  p_reason text,
  p_actor uuid,
  p_prepared_by_name text,
  p_reviewed_by_name text,
  p_group_label text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_pay   public.dmc_documents%ROWTYPE;
  v_live  uuid;
  v_new   uuid;
  v_pre   text;
  v_tail  constant text := '^unsigned-[0-9]+-[0-9a-f-]{36}\.pdf$';
BEGIN
  IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN
    RAISE EXCEPTION 'account is not active' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT public.is_admin_tier()) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  -- the section VIEW right too (#3175): an editor barred from reading the section may not void / replace its sheets through this function either
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = auth.uid() AND p.status = 'active'
       AND public.has_admin_tier_role(p.roles)
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR (
         EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
         )
         AND EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
         )
         )
       )
  ) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  IF p_action IS NULL OR p_action NOT IN ('void', 'replace', 'create') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023';
  END IF;
  -- void/replace act on a live supplement the caller saw; create acts on an empty slot; replace/create carry the new PDF.
  IF (p_action = 'create') <> (p_expected_live_id IS NULL)
     OR (p_action <> 'void' AND coalesce(p_pdf_path, '') = '') THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;

  -- (1) the payroll sheet this supplement belongs to must still be live. FOR UPDATE queues behind a Regenerate voiding it.
  SELECT * INTO v_pay
    FROM public.dmc_documents
   WHERE id = p_payroll_id AND period_type = 'payroll'
   FOR UPDATE;
  IF NOT FOUND OR v_pay.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  -- the PDF the caller uploaded must be this row's own supplement path under the strict tail (R3-B3)
  IF p_action <> 'void' THEN
    v_pre := v_pay.detachment_id::text || '/' || v_pay.period_code || '/beyond_12h/';
    IF left(p_pdf_path, length(v_pre)) IS DISTINCT FROM v_pre
       OR substr(p_pdf_path, length(v_pre) + 1) !~ v_tail THEN
      RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- (2) the live supplement of that key must still be the one the caller saw.
  SELECT id INTO v_live
    FROM public.dmc_documents
   WHERE detachment_id = v_pay.detachment_id AND period_code = v_pay.period_code
     AND period_type = 'beyond_12h' AND voided_at IS NULL
   FOR UPDATE;
  IF v_live IS DISTINCT FROM p_expected_live_id THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'EWD01';
  END IF;

  -- the uploaded file must really be in storage (checked after the stale tests, before anything is voided or inserted)
  IF p_action <> 'void' AND NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'dmc-documents' AND o.name = p_pdf_path) THEN
    RAISE EXCEPTION 'invalid input' USING ERRCODE = '22023';
  END IF;

  IF p_action IN ('void', 'replace') THEN
    UPDATE public.dmc_documents
       SET voided_at = now(), voided_reason = p_reason, updated_at = now()
     WHERE id = v_live;
    IF p_action = 'void' THEN
      RETURN v_live;
    END IF;
  END IF;

  INSERT INTO public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end,
                                    pdf_path, created_by, prepared_by_name, reviewed_by_name, group_label)
  VALUES (v_pay.detachment_id, v_pay.client_id, v_pay.period_code, 'beyond_12h', v_pay.period_start, v_pay.period_end,
          p_pdf_path, auth.uid(), p_prepared_by_name, p_reviewed_by_name, p_group_label)
  RETURNING id INTO v_new;
  RETURN v_new;
END;
$function$;

REVOKE ALL ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dmc_regenerate(uuid, text, text, date, date, uuid, text, uuid, text, text, text, jsonb, text, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dmc_refresh_beyond_supplement(uuid, uuid, text, text, text, uuid, text, text, text) TO authenticated;

-- (#3175 R3-B2) dmc_issue_sign_token (20270125100200): sendForDigitalSigning calls it with the service role after the action gate, and its own
-- actor re-check runs after the lock waits, so a Manhour restriction committed while the call was queued must be read here. Body restated verbatim except
-- that actor check (the third EXISTS, key 'manhour'); same signature and return type, so CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION public.dmc_issue_sign_token(p_actor uuid, p_client_id uuid, p_period_code text)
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

  -- same predicate as dmc_sign_tokens_admin_all WITH CHECK (20270201110200): edit AND view right on manhour-dmc AND view right on the parent manhour (#3175 R3-B2)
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
           AND EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour' AND r.restricted_action IN ('all', 'read'))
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
  'Issues a client DMC signing link (#3032), service_role only: serialises per client + period first, then re-checks p_actor''s manhour-dmc edit+view right and manhour view right, the client''s digital opt-in and portal email, revokes the other live tokens and inserts a new server-generated token in one transaction; checks the period has a well-formed code and an unvoided, unsigned DMC for this client whose dates are its detachment batch payroll period, returns the portal address it validated under the lock and the earliest start / latest end of those documents.';
REVOKE ALL ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dmc_issue_sign_token(uuid, uuid, text) TO service_role;
