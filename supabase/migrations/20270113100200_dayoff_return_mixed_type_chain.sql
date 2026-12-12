-- The day-off return proof, part B of #2648: a mixed-type chain (a swap day-off then a consecutive one, or the reverse) and its real undo / cancel.
--
-- BEFORE (20270111100300 installed the dispatcher licence_dayoff_return_grant with licence_dayoff_chain_proof as a stub): a guard whose second day-off is of the OTHER type
-- (swap then consecutive) owns a ledger row whose prior status is the first day-off, not on_duty, so neither the request's own row (K0) nor the lender's (K1) is the strict
-- inverse of the return. The nightly return of such a B was held (EWL01, hold + notice) in enforce mode with an expired licence, and so was the real undo-approval or cancel of
-- it (gm_revert_request_restoring_guard answered licence_unprovable): a person had to return the guard by hand.
-- NOW:
--  1. K2, licence_dayoff_chain_proof (replaces the stub): a two-step inverse. B's posting (guard_request_postings) pins the live ledger row L; L's posting q_L (B itself, or the
--     lender B borrowed from) pins L back; L replaced exactly one row P (P.superseded_by = L.id) whose own posting q_P pins P; the facts agree end to end (statuses, every store,
--     the calendar order q_P < q_L <= B, OWN). Anything else answers NULL (held, as before). It answers 'defer' when L was written by THIS transaction (the trigger's rule 3 would
--     turn L into a false row): the cron then keeps B on leave one night through a bound retry row (owner decision D1; also for a guard with a valid licence).
--  2. licence_grant_reversal_request (replaces W:173-202): for a swap / consecutive request it goes through the dispatcher with the literal mode 'undo' (p_path is only the label
--     of the grant); 'ok' is a reversal, anything else ('unproven', and 'defer') runs the tail of licence_grant_reversal (mode not enforce or licence not expired: proceed;
--     else override or refused). Every other request type keeps the unchanged call to licence_grant_reversal.
-- After the return rule 4 of the trigger supersedes L; P and P's predecessor stay superseded (owner decision Q3). Two steps only: three-step chains stay held.
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE licence_dayoff_chain_proof with the stub of 20270111100300 (SELECT NULL::text, md5
-- 0df6a8cbbd516bc606235d71cf06c737) and licence_grant_reversal_request with the body of 20261227100100 (md5 318b20e0d97e404c0d8d8c549930e2fe), with their grants.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the two replaced functions are exactly the bodies this
-- migration was written against (or the bodies this file writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_mixed_chain$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('licence_dayoff_chain_proof',       '0df6a8cbbd516bc606235d71cf06c737', '701d3e4f0d376b2cdbf4cd4029ae5e5b'),
    ('licence_grant_reversal_request',   '318b20e0d97e404c0d8d8c549930e2fe', '795295930f1dfbea7c68c1ea0c759563')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_return_mixed_chain: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_return_mixed_chain: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_dayoff_mixed_chain$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. K2: the two-step inverse (owner-only; STABLE read under the locks the dispatcher already holds)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- p = R's posting (every check of the lender join of #2658); L = the guard's live ledger row, pinned by p; q_L = L's posting (R itself or the lender R borrowed from, the four-way
-- pin and a valid movement); P = the row L replaced; q_P = P's posting (the same four-way pin, its request id NOT NULL, a valid movement). All stores are equal, null-safe.
-- Calendar: (q_P.start, q_P.request) < (q_L.start, q_L.request) <= (R.start, R.id), and OWN(R, p_undo).
CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END
  FROM   public.employees e
  JOIN   public.guard_request_postings p   ON p.request_id = p_request_id AND p.employee_id = e.id
  JOIN   public.guard_requests m           ON m.id = p.request_id
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id
  JOIN   public.licence_applied_ops l      ON l.id = p.ledger_op_id AND l.employee_id = e.id AND l.superseded_at IS NULL
  JOIN   public.guard_request_postings q   ON q.request_id = l.request_id AND q.movement_id = l.movement_id AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
  JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id
  JOIN   public.licence_applied_ops pr     ON pr.superseded_by = l.id AND pr.employee_id = e.id
  JOIN   public.guard_request_postings qp  ON qp.request_id = pr.request_id AND qp.movement_id = pr.movement_id AND qp.employee_id = pr.employee_id AND qp.ledger_op_id = pr.id
  JOIN   public.guard_movement_reports pmv ON pmv.id = qp.movement_id
  WHERE  e.id = p_employee_id
  -- p: R's own posting, as the lender join of #2658 reads it
  AND    m.subject_guard_id = e.id AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  -- the CURRENT state of the other two movements, not only the posting rows
  AND    lmv.guard_id = e.id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
  AND    pmv.guard_id = e.id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')
  -- L's own terms: the guard is on the day-off L applied, which is R's type, and L replaced the OTHER day-off type
  AND    l.prior_status IN ('swap_day_off', 'consecutive_day_off') AND l.prior_status <> l.applied_status
  AND    l.applied_status = e.status AND l.applied_status = m.request_type
  -- P: the row L replaced (only a NOTED change sets superseded_by), a day-off entered from duty
  AND    pr.request_id IS NOT NULL
  AND    pr.applied_status = l.prior_status AND pr.prior_status = 'on_duty'
  -- every store equal, null-safe
  AND    pr.prior_detachment_id IS NOT DISTINCT FROM pr.applied_detachment_id
  AND    pr.applied_detachment_id IS NOT DISTINCT FROM l.prior_detachment_id
  AND    l.prior_detachment_id IS NOT DISTINCT FROM l.applied_detachment_id
  AND    l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id
  AND    e.detachment_id IS NOT DISTINCT FROM p_new_det
  -- calendar: P's request, then L's request, then R; and nothing newer owns the status
  AND    (qp.start_date, qp.request_id) < (q.start_date, q.request_id)
  AND    (q.start_date, q.request_id) <= (m.start_date, m.id)
  AND    public.licence_dayoff_owns_status(p_request_id, p_employee_id, COALESCE(p_undo, false))
  LIMIT 1;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. licence_grant_reversal_request: a swap / consecutive request goes through the dispatcher (mode 'undo'); the rest is unchanged
-- ---------------------------------------------------------------------------------------------------------------------------------
-- For gm_revert_request_restoring_guard only: its inner gm_restore_guard_after_request_revert computes its own destination and is unchanged, so this issuer derives the same FINAL
-- tuple (permanently out: nothing; restore_det when given else the current store; an unconfirmed closed-store conflict: nothing, the inner function answers store_closed and
-- writes nothing; a confirmed one: store NULL). #2648: for a swap / consecutive request the proof is licence_dayoff_return_grant with the literal mode 'undo' (the label p_path
-- is only the text of the grant's path column), and a proof that is not 'ok' ('unproven', 'defer') ends as licence_grant_reversal ends: report mode or a valid licence proceed,
-- else a Deployment editor's reason overrides, else refused.
CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(
  p_request_id uuid, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean,
  p_reason text DEFAULT NULL, p_path text DEFAULT 'licence_grant_reversal_request')
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_cs   text;
  v_cd   uuid;
  v_new  uuid;
  v_conf jsonb;
  v_type text;
  v_state text;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT (SELECT public.is_admin_tier()) OR p_request_id IS NULL OR p_guard_id IS NULL THEN
    RETURN 'proceed';
  END IF;
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;   -- guard first, the order of every writer
  IF NOT FOUND OR public.is_permanent_out_status(v_cs) THEN
    RETURN 'proceed';
  END IF;
  v_new := CASE WHEN COALESCE(p_restore_det_given, false) THEN p_restore_det ELSE v_cd END;
  v_conf := public.gm_closed_store_conflict(v_cs, v_cd, 'on_duty', v_new);
  IF v_conf IS NOT NULL THEN
    IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
      RETURN 'proceed';
    END IF;
    v_new := NULL;
  END IF;
  SELECT r.request_type INTO v_type FROM public.guard_requests r WHERE r.id = p_request_id;
  IF v_type IS NOT NULL AND v_type IN ('swap_day_off', 'consecutive_day_off') THEN
    IF NOT public.licence_is_posting(v_cs, v_cd, 'on_duty', v_new, false) THEN
      RETURN 'proceed';
    END IF;
    IF public.licence_dayoff_return_grant(p_request_id, p_guard_id, v_new, 'undo', p_path, (SELECT auth.uid())) = 'ok' THEN
      RETURN 'reversal';
    END IF;
    -- unproven (and defer, which counts as unproven here): the tail of licence_grant_reversal
    IF public.licence_posting_mode() <> 'enforce' THEN
      RETURN 'proceed';
    END IF;
    SELECT s.state INTO v_state FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
    IF v_state IS NULL OR v_state NOT IN ('expired', 'missing') THEN
      RETURN 'proceed';
    END IF;
    RETURN CASE WHEN public.licence_grant_override(p_guard_id, 'on_duty', v_new, p_reason, p_path) = 'override' THEN 'override' ELSE 'refused' END;
  END IF;
  RETURN public.licence_grant_reversal(NULL, p_request_id, p_guard_id, 'on_duty', v_new, p_reason, p_path);
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. grants and comments (CREATE OR REPLACE keeps them; restated so the file stands alone)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) TO authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K2): ok | defer | NULL. The two-step inverse of a mixed-type chain (a swap day-off then a consecutive one, or the reverse): the request''s posting pins the live ledger row L, L''s posting pins L back, L replaced exactly one row P whose own posting pins P; statuses, every store and the calendar order agree and no newer request owns the status. defer when L was written by this transaction.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_mixed_chain$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r record;
  v_src text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('licence_dayoff_chain_proof', 'licence_grant_reversal_request') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF r.proname = 'licence_grant_reversal_request' THEN
      IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
        v_bad := v_bad || r.sig || ' lost its authenticated / service_role EXECUTE; ';
      END IF;
    ELSIF has_function_privilege('authenticated', r.sig, 'EXECUTE') OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      v_bad := v_bad || r.sig || ' is executable by authenticated or service_role; ';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('licence_dayoff_chain_proof', 'licence_grant_reversal_request')) <> 2 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_chain_proof';
  IF v_src NOT LIKE '%superseded_by = l.id%' OR v_src NOT LIKE '%txid_current()%' OR v_src NOT LIKE '%licence_dayoff_owns_status%' THEN
    v_bad := v_bad || 'licence_dayoff_chain_proof is not the new body; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_grant_reversal_request';
  IF v_src NOT LIKE '%licence_dayoff_return_grant(p_request_id, p_guard_id, v_new, ''undo'', p_path%' THEN
    v_bad := v_bad || 'licence_grant_reversal_request is not the new body; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_return_mixed_chain postcondition failed: %', v_bad;
  END IF;
END
$post_dayoff_mixed_chain$;
