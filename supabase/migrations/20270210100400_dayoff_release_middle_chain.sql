-- Day-off return after the MIDDLE request of a mixed chain is released (#21, continues #3123 / 20270124120100): the third evidence shape of licence_dayoff_chain_proof.
--
-- BEFORE (20270124120100, KNOWN LIMIT (a)): a guard with an older consecutive day-off C, a swap B entered onto C's row, and a newer swap B2 posted onto B's row (B2 pinned to the row B owns) whose MIDDLE request B was cancelled or
-- un-approved while B2 still runs. B's posting row and movement are gone and the evidence captured at the release names B as the ledger OWNER of the live row l (shape 'borrow', survivor B2). The borrow reader (licence_dayoff_return_grant,
-- ord 2) refuses it: l was entered from a day-off, not from duty (l.prior_status <> on_duty). The released chain branch of licence_dayoff_chain_proof replaces only the PREDECESSOR's posting and movement (shape 'chain'), and
-- reads the owner's posting q and movement lmv as live rows, which are gone. In enforce mode with an expired licence B2's nightly return was held (EWL01: hold + blocked_licence_return notice), and so was its undo. Nothing was returned wrongly.
-- NOW (the same use-time tests as the first two shapes, nothing weaker):
--  1. licence_dayoff_released_lenders gets one nullable column, lender_start_date: the released owner's request start date. It is the calendar position of the owner (P's request, then the owner's, then R's), which the live
--     posting of the owner used to give and the other two shapes read from their own evidence (D9a); reading it from guard_requests at use time would let a later edit of a cancelled request change a verdict.
--     Only 'borrow' rows written from now on carry it; a row captured earlier has none and the new shape fails closed for it (as before this change: held), no backfill.
--  2. licence_dayoff_release_capture (replaced from its only definition, 20270124120100, with every SET and the closed EXECUTE): the 'borrow' insert also writes q.start_date. Nothing else changes (reads only, no lock, one table).
--  3. licence_dayoff_chain_proof (replaced from its latest definition, 20270124120100): COALESCE(the existing branch, the released-predecessor branch, the released-OWNER branch). The third branch is the first branch with the owner's
--     posting q and movement lmv replaced by the 'borrow' evidence row of THIS survivor: bound to R's live posting p (guard, request, movement and ledger row l all equal the evidence), to l NOW (live, its request and movement
--     equal the evidence's lender), to P's superseded row (pr.superseded_by = l) with P's posting and movement still live, to the owner's movement read at use time (gone, or live and not in licence_dayoff_revoked_movements) and to the
--     calendar order (P's request, then the owner from the evidence, then R). Employee state, every store, OWN and 'defer' while l was written by this transaction are read now, as in the first branch. The evidence row is keyed by
--     its survivor, so it proves the return of that request only: not another request that posts onto l later, not another guard, not another ledger row.
--  The dispatcher licence_dayoff_return_grant is unchanged (it calls the chain proof after its own candidates, and grants on 'ok').
--
-- KNOWN LIMITS: those of 20270124120100 (b)-(f) stand (all fail CLOSED: hold + notice, nobody is wrongly returned); (a) is closed by this file for the shape above. Still held: a middle release whose evidence was captured BEFORE
-- this apply (no lender_start_date); a chain deeper than three requests (the proof reads one superseded row P and the live row l).
--
-- LIVE ORDER. Database objects only, no application dependency. Claude applies the merged bytes after the owner's merge (never supabase db push). Afterwards, read-only: md5(prosrc) of licence_dayoff_chain_proof and
-- licence_dayoff_release_capture equal the values in the postcondition; licence_dayoff_released_lenders has the column lender_start_date and its relacl is still NULL or empty for every session role, RLS on, no policy.
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE licence_dayoff_chain_proof with the body of 20270124120100 (md5 653db2dac8e307c1dff4719bd0472562) and licence_dayoff_release_capture
-- with the body of 20270124120100 (md5 aa6bf629659026f1db19f243a97402ca) verbatim and assert both md5 values; the column stays (nullable, unread). The third shape stops at once, nothing was written to the ledger or the posting table.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the two replaced functions are exactly the bodies this migration was written against (or the bodies it writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_middle_release$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('licence_dayoff_chain_proof',     '653db2dac8e307c1dff4719bd0472562', 'e9c6e3eb17acd953dbdb03813c626cb6'),
    ('licence_dayoff_release_capture', 'aa6bf629659026f1db19f243a97402ca', 'adfbc1125568659ff098cf0bc279e8be')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_middle_release: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_middle_release: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
  IF to_regclass('public.licence_dayoff_released_lenders') IS NULL OR to_regclass('public.licence_dayoff_revoked_movements') IS NULL THEN
    RAISE EXCEPTION 'dayoff_middle_release: the evidence tables of 20270124120100 are missing (nothing changed)';
  END IF;
END
$guard_dayoff_middle_release$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the start date of the released owner (nullable: rows captured before this file have none)
-- ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.licence_dayoff_released_lenders ADD COLUMN IF NOT EXISTS lender_start_date date;   -- borrow: the released lender's request start date (calendar position of the middle-release shape)
COMMENT ON COLUMN public.licence_dayoff_released_lenders.lender_start_date IS 'borrow: the start date of the released lender request (its posting row q at the release); read by licence_dayoff_chain_proof (#21) as the calendar position of the released ledger owner. NULL for a row captured before #21.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. licence_dayoff_release_capture: the 20270124120100 body, the borrow insert also keeps the lender's start date
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_dayoff_release_capture()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- borrow (K1, the lender half; its start date is kept for the middle-release shape of licence_dayoff_chain_proof): OLD's live ledger row l, OLD's posting q pinned to it, q's movement live now; one row per OTHER posting p pinned to l whose request is approved and linked and whose movement is live
  INSERT INTO public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, lender_start_date, survivor_request_id, survivor_movement_id)
  SELECT 'borrow', l.employee_id, OLD.id, q.movement_id, l.id, q.start_date, p.request_id, p.movement_id
  FROM   public.licence_applied_ops l
  JOIN   public.guard_request_postings q   ON q.request_id = OLD.id AND q.movement_id = OLD.materialized_movement_id AND q.movement_id = l.movement_id
                                          AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
  JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id AND lmv.guard_id = l.employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
  JOIN   public.guard_request_postings p   ON p.ledger_op_id = l.id AND p.employee_id = l.employee_id AND p.request_id <> OLD.id
  JOIN   public.guard_requests m           ON m.id = p.request_id AND m.subject_guard_id = l.employee_id AND m.status = 'approved'
                                          AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id AND mv.guard_id = l.employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  WHERE  l.request_id = OLD.id AND l.employee_id = OLD.subject_guard_id AND l.superseded_at IS NULL
  ON CONFLICT DO NOTHING;
  -- chain (K2, the predecessor half): the row P of OLD (pr.request_id = OLD.id) was superseded by the live row l; OLD's posting qp pinned to P, its movement live now; l's own posting q pinned to l;
  -- one row per posting p pinned to l whose request is approved, linked and of l's status, and whose movement is live
  INSERT INTO public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, predecessor_op_id, predecessor_start_date, survivor_request_id, survivor_movement_id)
  SELECT 'chain', l.employee_id, OLD.id, qp.movement_id, l.id, pr.id, qp.start_date, p.request_id, p.movement_id
  FROM   public.licence_applied_ops pr
  JOIN   public.licence_applied_ops l      ON l.id = pr.superseded_by AND l.employee_id = pr.employee_id AND l.superseded_at IS NULL
  JOIN   public.guard_request_postings qp  ON qp.request_id = pr.request_id AND qp.movement_id = pr.movement_id AND qp.employee_id = pr.employee_id AND qp.ledger_op_id = pr.id
  JOIN   public.guard_movement_reports pmv ON pmv.id = qp.movement_id AND pmv.guard_id = pr.employee_id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')
  JOIN   public.guard_request_postings q   ON q.request_id = l.request_id AND q.movement_id = l.movement_id AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
  JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id AND lmv.guard_id = l.employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
  JOIN   public.guard_request_postings p   ON p.ledger_op_id = l.id AND p.employee_id = l.employee_id
  JOIN   public.guard_requests m           ON m.id = p.request_id AND m.subject_guard_id = l.employee_id AND m.status = 'approved' AND m.request_type = l.applied_status
                                          AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id AND mv.guard_id = l.employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  WHERE  pr.request_id = OLD.id AND pr.employee_id = OLD.subject_guard_id AND qp.movement_id = OLD.materialized_movement_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. licence_dayoff_chain_proof: the 20270124120100 body plus the released-OWNER branch (third shape)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
  SELECT COALESCE(
  (SELECT CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END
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
  LIMIT 1),
  (SELECT CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END
  FROM   public.employees e
  JOIN   public.guard_request_postings p   ON p.request_id = p_request_id AND p.employee_id = e.id
  JOIN   public.guard_requests m           ON m.id = p.request_id
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id
  JOIN   public.licence_applied_ops l      ON l.id = p.ledger_op_id AND l.employee_id = e.id AND l.superseded_at IS NULL
  JOIN   public.guard_request_postings q   ON q.request_id = l.request_id AND q.movement_id = l.movement_id AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
  JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id
  -- the evidence of the released predecessor, bound to the returning posting p and to the live row l (a swap posted onto l's row after the release has no evidence), and the predecessor's superseded row
  JOIN   public.licence_dayoff_released_lenders x ON x.shape = 'chain' AND x.employee_id = p.employee_id AND x.survivor_request_id = p.request_id AND x.survivor_movement_id = p.movement_id AND x.ledger_op_id = l.id
  JOIN   public.licence_applied_ops pr     ON pr.id = x.predecessor_op_id AND pr.superseded_by = l.id AND pr.employee_id = e.id AND pr.request_id = x.lender_request_id AND pr.movement_id = x.lender_movement_id
  LEFT JOIN public.guard_movement_reports pmv ON pmv.id = x.lender_movement_id
  WHERE  e.id = p_employee_id
  AND    m.subject_guard_id = e.id AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  AND    lmv.guard_id = e.id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
  -- (R1-B1) the predecessor's movement as the first branch reads it, at use time: gone (the release deleted it) or still there and live
  AND    (pmv.id IS NULL OR (pmv.guard_id = e.id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')))
  -- (R3-B1) and never a movement a revoke has recorded
  AND    NOT EXISTS (SELECT 1 FROM public.licence_dayoff_revoked_movements rv WHERE rv.movement_id = x.lender_movement_id)
  AND    l.prior_status IN ('swap_day_off', 'consecutive_day_off') AND l.prior_status <> l.applied_status
  AND    l.applied_status = e.status AND l.applied_status = m.request_type
  AND    pr.request_id IS NOT NULL
  AND    pr.applied_status = l.prior_status AND pr.prior_status = 'on_duty'
  AND    pr.prior_detachment_id IS NOT DISTINCT FROM pr.applied_detachment_id
  AND    pr.applied_detachment_id IS NOT DISTINCT FROM l.prior_detachment_id
  AND    l.prior_detachment_id IS NOT DISTINCT FROM l.applied_detachment_id
  AND    l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id
  AND    e.detachment_id IS NOT DISTINCT FROM p_new_det
  -- calendar: P's request (from the evidence), then L's request, then R; and nothing newer owns the status
  AND    (x.predecessor_start_date, x.lender_request_id) < (q.start_date, q.request_id)
  AND    (q.start_date, q.request_id) <= (m.start_date, m.id)
  AND    public.licence_dayoff_owns_status(p_request_id, p_employee_id, COALESCE(p_undo, false))
  LIMIT 1),
  -- The third shape (#21): the MIDDLE request of a mixed chain was released (C consecutive, B swap onto C's row, B2 swap onto B's row; B cancelled), so the ledger OWNER's posting q and movement lmv are gone and the
  -- 'borrow' evidence row captured for B2 stands in for them (the first branch with q / lmv replaced; P's posting and movement are live as in the first branch). It is bound to the returning posting p (guard, request,
  -- movement and the ledger row l, all equal the evidence), to the live row l NOW (the request and movement the evidence names), to P's superseded row (pr.superseded_by = l) and live posting, and to the calendar order
  -- read from the evidence (B's start date was kept at the release); a swap posted onto l's row after the release has no evidence row, and a row captured before this shape existed has no date: both fail closed.
  (SELECT CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END
  FROM   public.employees e
  JOIN   public.guard_request_postings p   ON p.request_id = p_request_id AND p.employee_id = e.id
  JOIN   public.guard_requests m           ON m.id = p.request_id
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id
  JOIN   public.licence_applied_ops l      ON l.id = p.ledger_op_id AND l.employee_id = e.id AND l.superseded_at IS NULL
  JOIN   public.licence_dayoff_released_lenders x ON x.shape = 'borrow' AND x.employee_id = p.employee_id AND x.survivor_request_id = p.request_id AND x.survivor_movement_id = p.movement_id AND x.ledger_op_id = l.id
                                                 AND x.lender_request_id = l.request_id AND x.lender_movement_id = l.movement_id
  LEFT JOIN public.guard_movement_reports lmv ON lmv.id = x.lender_movement_id
  JOIN   public.licence_applied_ops pr     ON pr.superseded_by = l.id AND pr.employee_id = e.id
  JOIN   public.guard_request_postings qp  ON qp.request_id = pr.request_id AND qp.movement_id = pr.movement_id AND qp.employee_id = pr.employee_id AND qp.ledger_op_id = pr.id
  JOIN   public.guard_movement_reports pmv ON pmv.id = qp.movement_id
  WHERE  e.id = p_employee_id
  AND    m.subject_guard_id = e.id AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  -- the ledger owner's movement as the evidence branches above read it, at use time: gone (the release deleted it) or still there and live; and never one a revoke has recorded
  AND    (lmv.id IS NULL OR (lmv.guard_id = e.id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')))
  AND    NOT EXISTS (SELECT 1 FROM public.licence_dayoff_revoked_movements rv WHERE rv.movement_id = x.lender_movement_id)
  AND    pmv.guard_id = e.id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')
  AND    l.prior_status IN ('swap_day_off', 'consecutive_day_off') AND l.prior_status <> l.applied_status
  AND    l.applied_status = e.status AND l.applied_status = m.request_type
  AND    pr.request_id IS NOT NULL
  AND    pr.applied_status = l.prior_status AND pr.prior_status = 'on_duty'
  AND    pr.prior_detachment_id IS NOT DISTINCT FROM pr.applied_detachment_id
  AND    pr.applied_detachment_id IS NOT DISTINCT FROM l.prior_detachment_id
  AND    l.prior_detachment_id IS NOT DISTINCT FROM l.applied_detachment_id
  AND    l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id
  AND    e.detachment_id IS NOT DISTINCT FROM p_new_det
  -- calendar: P's request (its live posting), then the released owner's request (from the evidence), then R; and nothing newer owns the status
  AND    (qp.start_date, qp.request_id) < (x.lender_start_date, x.lender_request_id)
  AND    (x.lender_start_date, x.lender_request_id) <= (m.start_date, m.id)
  AND    public.licence_dayoff_owns_status(p_request_id, p_employee_id, COALESCE(p_undo, false))
  LIMIT 1));
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. grants and comments (CREATE OR REPLACE keeps them; restated so the file stands alone)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.licence_dayoff_release_capture() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_release_capture() IS 'AFTER UPDATE trigger function of guard_requests (#3123, #21): when an approved swap / consecutive day-off request stops being approved, copies the facts the K1 / K2 return proofs read (the lender''s or predecessor''s posting, ledger row and movement, and every surviving posting pinned to the live row; for a lender also its start date) into licence_dayoff_released_lenders before guard_requests_postings_invalidate drops the request''s posting row. Reads only, takes no lock, writes only that table. SECURITY DEFINER, search_path pinned, EXECUTE for nobody.';
COMMENT ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K2): ok | defer | NULL. The two-step inverse of a mixed-type chain (a swap day-off then a consecutive one, or the reverse): the request''s posting pins the live ledger row L, L''s posting pins L back, L replaced exactly one row P whose own posting pins P; statuses, every store and the calendar order agree and no newer request owns the status. When P''s request was released (#3123) the evidence row captured at the release stands in for P''s posting and movement; when L''s own request, the ledger owner, was released (#21, the middle request of the chain) the borrow evidence row of the returning request stands in for L''s posting and movement. defer when L was written by this transaction.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_middle_release$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  v_role text;
  r record;
  v_src text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'licence_dayoff_released_lenders' AND column_name = 'lender_start_date' AND data_type = 'date' AND is_nullable = 'YES') THEN
    v_bad := v_bad || 'licence_dayoff_released_lenders.lender_start_date is missing or not a nullable date; ';
  END IF;
  -- the evidence table stays owner-only
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'public.licence_dayoff_released_lenders', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN v_bad := v_bad || v_role || ' holds a privilege on licence_dayoff_released_lenders; '; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.licence_dayoff_released_lenders'::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on licence_dayoff_released_lenders; '; END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.licence_dayoff_released_lenders'::regclass AND a.attacl IS NOT NULL) THEN v_bad := v_bad || 'licence_dayoff_released_lenders has a column privilege; '; END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, p.proowner, p.provolatile FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('licence_dayoff_release_capture', 'licence_dayoff_chain_proof') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) rr(role_name) WHERE has_function_privilege(rr.role_name, r.sig, 'EXECUTE'))
       OR (r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0)) THEN
      v_bad := v_bad || r.sig || ' is executable by a session role or PUBLIC; ';
    END IF;
    IF r.sig = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure AND r.provolatile <> 's' THEN v_bad := v_bad || r.sig || ' is no longer STABLE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('licence_dayoff_release_capture', 'licence_dayoff_chain_proof')) <> 2 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure) IS DISTINCT FROM 'e9c6e3eb17acd953dbdb03813c626cb6' THEN v_bad := v_bad || 'licence_dayoff_chain_proof is not the new body; '; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_release_capture()'::regprocedure) IS DISTINCT FROM 'adfbc1125568659ff098cf0bc279e8be' THEN v_bad := v_bad || 'licence_dayoff_release_capture is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure;
  IF v_src NOT LIKE '%x.lender_start_date%' OR v_src NOT LIKE '%x.shape = ''borrow''%' OR v_src NOT LIKE '%x.shape = ''chain''%' OR v_src NOT LIKE '%txid_current()%' OR v_src NOT LIKE '%licence_dayoff_revoked_movements%' THEN
    v_bad := v_bad || 'licence_dayoff_chain_proof does not read the middle-release evidence; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.licence_dayoff_release_capture()'::regprocedure;
  IF v_src NOT LIKE '%q.start_date%' THEN v_bad := v_bad || 'licence_dayoff_release_capture does not keep the lender start date; '; END IF;
  -- the trigger still binds the capture function and is enabled
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_licence_release_capture' AND t.tgenabled = 'O' AND t.tgfoid = 'public.licence_dayoff_release_capture()'::regprocedure) THEN
    v_bad := v_bad || 'the capture trigger is missing, disabled or bound to another function; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_middle_release postcondition not met: %', v_bad;
  END IF;
END
$post_dayoff_middle_release$;
