-- Day-off return after BOTH older requests of a mixed chain are released (#39, continues #21 / 20270210100400): the fourth evidence shape of licence_dayoff_chain_proof.
--
-- BEFORE (20270210100400): a guard with an older consecutive day-off C, a swap B entered onto C's row and a newer swap B2 posted onto B's row (B2 pinned to the row B owns). The third shape covers a release of B alone
-- (the 'borrow' row stands in for B's gone posting; C's posting is live), the second shape a release of C alone (the 'chain' row stands in for C's gone posting; B's posting is live). When BOTH C and B were cancelled
-- or un-approved while B2 still runs, nothing covered the return: in the order C then B the chain row of C and the borrow row of B both exist but each branch needs the posting the OTHER release deleted; in the order
-- B then C the capture of C's release joined the ledger owner's posting q, which B's release had already deleted, so C's release captured no chain row at all. In enforce mode with an expired licence B2's nightly
-- return was held (EWL01: hold + blocked_licence_return notice), and so was its undo. Nothing was returned wrongly. licence_dayoff_record_proof does not cover it (checked: the dispatcher answers unproven for
-- this chain in both orders, with the movement records of the fixtures in place), so the chain proof is the place to close it.
-- NOW (the same use-time tests as the other shapes, nothing weaker):
--  1. licence_dayoff_release_capture (replaced from its only predecessor, 20270210100400, with every SET and the closed EXECUTE): the 'chain' insert reads the ledger owner's posting q and movement lmv as OPTIONAL and
--     accepts, in their place, the 'borrow' evidence row already captured for the same survivor p (shape borrow, bound to p's request and movement, the live row l and l's request and movement: the facts the released
--     owner's own release recorded). So releasing C after B still records the chain row that the proof needs. Without a live q and lmv AND without that borrow row nothing is captured (as before). Reads only, no lock, one table.
--  2. licence_dayoff_chain_proof (replaced from its latest definition, 20270210100400): COALESCE(the first three branches unchanged, the combined branch). The fourth branch is the first branch with the owner's posting
--     q and movement lmv replaced by the borrow row x and the predecessor's posting qp and movement pmv replaced by the chain row y, both keyed by THIS survivor and the live row l: x names l's request and movement, y
--     names the superseded row pr (pr.superseded_by = l) and its request and movement, each released movement is read at use time (gone, or live and not in licence_dayoff_revoked_movements), the calendar order is
--     read from the two evidence dates (y.predecessor_start_date, then x.lender_start_date, then R), and employee state, every store, OWN and 'defer' while l was written by this transaction are read now, as in the
--     other branches. The evidence is keyed by its survivor, so it proves the return of that request only: not another request that posts onto l later, not another guard, not another ledger row.
--  The dispatcher licence_dayoff_return_grant is unchanged (it calls the chain proof after its own candidates, and grants on 'ok'). No column or table changes.
--
-- KNOWN LIMITS: those of 20270124120100 (b)-(f) stand (all fail CLOSED: hold + notice, nobody is wrongly returned). The shapes above are closed for a chain of three requests (C, B, B2) in either release order. Still held:
-- evidence captured BEFORE this apply that the shape needs and the old capture never wrote (a B-then-C pair of releases that both happened before this apply has a borrow row but no chain row, and a borrow row captured
-- before 20270210100400 has no lender_start_date); a chain deeper than three requests (the proof reads one superseded row P and the live row l); and the capture-time races of 20270124120100 (b) (the capture takes no lock).
--
-- LIVE ORDER. Database objects only, no application dependency. Claude applies the merged bytes after the owner's merge (never supabase db push). Afterwards, read-only: md5(prosrc) of licence_dayoff_chain_proof and
-- licence_dayoff_release_capture equal the values in the postcondition, both functions are still SECURITY DEFINER with a pinned search_path and no EXECUTE for PUBLIC or a session role.
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE licence_dayoff_chain_proof with the body of 20270210100400 (md5 e9c6e3eb17acd953dbdb03813c626cb6) and licence_dayoff_release_capture
-- with the body of 20270210100400 (md5 adfbc1125568659ff098cf0bc279e8be) verbatim and assert both md5 values. The fourth shape stops at once, nothing was written to the ledger or the posting table; chain rows the new
-- capture wrote stay as unread evidence.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the two replaced functions are exactly the bodies this migration was written against (or the bodies it writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_both_older$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('licence_dayoff_chain_proof',     'e9c6e3eb17acd953dbdb03813c626cb6', '077d429c9a99fb895fdfd76135fedac7'),
    ('licence_dayoff_release_capture', 'adfbc1125568659ff098cf0bc279e8be', '69a6cd68dbdcfb709ca5a925abb52168')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_both_older: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_both_older: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
  IF to_regclass('public.licence_dayoff_released_lenders') IS NULL OR to_regclass('public.licence_dayoff_revoked_movements') IS NULL THEN
    RAISE EXCEPTION 'dayoff_both_older: the evidence tables of 20270124120100 are missing (nothing changed)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'licence_dayoff_released_lenders' AND column_name = 'lender_start_date') THEN
    RAISE EXCEPTION 'dayoff_both_older: licence_dayoff_released_lenders.lender_start_date of 20270210100400 is missing (nothing changed)';
  END IF;
END
$guard_dayoff_both_older$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. licence_dayoff_release_capture: the 20270210100400 body, the chain insert accepts the survivor's borrow row in place of the released owner's posting
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_dayoff_release_capture()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- borrow (K1, the lender half; its start date is kept for the middle-release shapes of licence_dayoff_chain_proof): OLD's live ledger row l, OLD's posting q pinned to it, q's movement live now; one row per OTHER posting p pinned to l whose request is approved and linked and whose movement is live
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
  -- chain (K2, the predecessor half): the row P of OLD (pr.request_id = OLD.id) was superseded by the live row l; OLD's posting qp pinned to P, its movement live now; l's own posting q pinned to l, or, when l's
  -- request was released BEFORE OLD (#39: its posting and movement are gone), the 'borrow' row that release captured for the same survivor p (xb: bound to p, l and l's request and movement, so it stands in for q);
  -- one row per posting p pinned to l whose request is approved, linked and of l's status, and whose movement is live
  INSERT INTO public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, predecessor_op_id, predecessor_start_date, survivor_request_id, survivor_movement_id)
  SELECT 'chain', l.employee_id, OLD.id, qp.movement_id, l.id, pr.id, qp.start_date, p.request_id, p.movement_id
  FROM   public.licence_applied_ops pr
  JOIN   public.licence_applied_ops l      ON l.id = pr.superseded_by AND l.employee_id = pr.employee_id AND l.superseded_at IS NULL
  JOIN   public.guard_request_postings qp  ON qp.request_id = pr.request_id AND qp.movement_id = pr.movement_id AND qp.employee_id = pr.employee_id AND qp.ledger_op_id = pr.id
  JOIN   public.guard_movement_reports pmv ON pmv.id = qp.movement_id AND pmv.guard_id = pr.employee_id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')
  LEFT JOIN public.guard_request_postings q   ON q.request_id = l.request_id AND q.movement_id = l.movement_id AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
  LEFT JOIN public.guard_movement_reports lmv ON lmv.id = q.movement_id AND lmv.guard_id = l.employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
  JOIN   public.guard_request_postings p   ON p.ledger_op_id = l.id AND p.employee_id = l.employee_id
  JOIN   public.guard_requests m           ON m.id = p.request_id AND m.subject_guard_id = l.employee_id AND m.status = 'approved' AND m.request_type = l.applied_status
                                          AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id AND mv.guard_id = l.employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  LEFT JOIN public.licence_dayoff_released_lenders xb ON xb.shape = 'borrow' AND xb.employee_id = l.employee_id AND xb.ledger_op_id = l.id AND xb.survivor_request_id = p.request_id AND xb.survivor_movement_id = p.movement_id
                                                     AND xb.lender_request_id = l.request_id AND xb.lender_movement_id = l.movement_id
  WHERE  pr.request_id = OLD.id AND pr.employee_id = OLD.subject_guard_id AND qp.movement_id = OLD.materialized_movement_id
  AND    (lmv.id IS NOT NULL OR xb.shape IS NOT NULL)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. licence_dayoff_chain_proof: the 20270210100400 body plus the combined (borrow row + chain row) branch (fourth shape)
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
  LIMIT 1),
  -- The fourth shape (#39): BOTH older requests of the mixed chain were released while the newest still runs (C consecutive, B swap onto C's row, B2 swap onto B's row; C and B cancelled, in either order). The
  -- ledger owner B and the predecessor C have no posting or movement left, so two evidence rows of THIS survivor stand in for them: the 'borrow' row of B's release (the owner, as in the third shape) and the 'chain' row
  -- of C's release (the predecessor, as in the second shape; in the order B then C the capture writes it from the borrow row alone). Every binding of both shapes holds at once: both rows are keyed by the returning
  -- posting p (guard, request, movement) and by the live row l; the borrow row names l's request and movement, the chain row names the superseded row pr and its request and movement; each released movement is gone
  -- or live and not revoked; the calendar order comes from the two evidence dates (C, then B, then R). A row of one shape without the other, a swap posted after the releases and a borrow row without its date all fail closed.
  (SELECT CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END
  FROM   public.employees e
  JOIN   public.guard_request_postings p   ON p.request_id = p_request_id AND p.employee_id = e.id
  JOIN   public.guard_requests m           ON m.id = p.request_id
  JOIN   public.guard_movement_reports mv  ON mv.id = p.movement_id
  JOIN   public.licence_applied_ops l      ON l.id = p.ledger_op_id AND l.employee_id = e.id AND l.superseded_at IS NULL
  JOIN   public.licence_dayoff_released_lenders x ON x.shape = 'borrow' AND x.employee_id = p.employee_id AND x.survivor_request_id = p.request_id AND x.survivor_movement_id = p.movement_id AND x.ledger_op_id = l.id
                                                 AND x.lender_request_id = l.request_id AND x.lender_movement_id = l.movement_id
  LEFT JOIN public.guard_movement_reports lmv ON lmv.id = x.lender_movement_id
  JOIN   public.licence_dayoff_released_lenders y ON y.shape = 'chain' AND y.employee_id = p.employee_id AND y.survivor_request_id = p.request_id AND y.survivor_movement_id = p.movement_id AND y.ledger_op_id = l.id
  JOIN   public.licence_applied_ops pr     ON pr.id = y.predecessor_op_id AND pr.superseded_by = l.id AND pr.employee_id = e.id AND pr.request_id = y.lender_request_id AND pr.movement_id = y.lender_movement_id
  LEFT JOIN public.guard_movement_reports pmv ON pmv.id = y.lender_movement_id
  WHERE  e.id = p_employee_id
  AND    m.subject_guard_id = e.id AND m.materialized_movement_id = p.movement_id AND m.request_type = p.request_type AND m.start_date = p.start_date
  AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
  -- both released movements as the evidence branches above read them, at use time: gone (the release deleted it) or still there and live; and never one a revoke has recorded
  AND    (lmv.id IS NULL OR (lmv.guard_id = e.id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')))
  AND    NOT EXISTS (SELECT 1 FROM public.licence_dayoff_revoked_movements rv WHERE rv.movement_id = x.lender_movement_id)
  AND    (pmv.id IS NULL OR (pmv.guard_id = e.id AND pmv.applied_to_status AND pmv.review_status NOT IN ('cancelled', 'withdrawn')))
  AND    NOT EXISTS (SELECT 1 FROM public.licence_dayoff_revoked_movements rv WHERE rv.movement_id = y.lender_movement_id)
  AND    l.prior_status IN ('swap_day_off', 'consecutive_day_off') AND l.prior_status <> l.applied_status
  AND    l.applied_status = e.status AND l.applied_status = m.request_type
  AND    pr.request_id IS NOT NULL
  AND    pr.applied_status = l.prior_status AND pr.prior_status = 'on_duty'
  AND    pr.prior_detachment_id IS NOT DISTINCT FROM pr.applied_detachment_id
  AND    pr.applied_detachment_id IS NOT DISTINCT FROM l.prior_detachment_id
  AND    l.prior_detachment_id IS NOT DISTINCT FROM l.applied_detachment_id
  AND    l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id
  AND    e.detachment_id IS NOT DISTINCT FROM p_new_det
  -- calendar: the predecessor's request (its evidence date), then the released owner's request (its evidence date), then R; and nothing newer owns the status
  AND    (y.predecessor_start_date, y.lender_request_id) < (x.lender_start_date, x.lender_request_id)
  AND    (x.lender_start_date, x.lender_request_id) <= (m.start_date, m.id)
  AND    public.licence_dayoff_owns_status(p_request_id, p_employee_id, COALESCE(p_undo, false))
  LIMIT 1));
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. grants and comments (CREATE OR REPLACE keeps them; restated so the file stands alone)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.licence_dayoff_release_capture() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_release_capture() IS 'AFTER UPDATE trigger function of guard_requests (#3123, #21, #39): when an approved swap / consecutive day-off request stops being approved, copies the facts the K1 / K2 return proofs read (the lender''s or predecessor''s posting, ledger row and movement, and every surviving posting pinned to the live row; for a lender also its start date) into licence_dayoff_released_lenders before guard_requests_postings_invalidate drops the request''s posting row. A predecessor''s chain row is also kept when the ledger owner''s own posting is already gone, on the strength of the survivor''s borrow row. Reads only, takes no lock, writes only that table. SECURITY DEFINER, search_path pinned, EXECUTE for nobody.';
COMMENT ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K2): ok | defer | NULL. The two-step inverse of a mixed-type chain (a swap day-off then a consecutive one, or the reverse): the request''s posting pins the live ledger row L, L''s posting pins L back, L replaced exactly one row P whose own posting pins P; statuses, every store and the calendar order agree and no newer request owns the status. When P''s request was released (#3123) the evidence row captured at the release stands in for P''s posting and movement; when L''s own request, the ledger owner, was released (#21, the middle request of the chain) the borrow evidence row of the returning request stands in for L''s posting and movement; when both were released (#39) both evidence rows stand in. defer when L was written by this transaction.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_both_older$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r record;
  v_src text;
BEGIN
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
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure) IS DISTINCT FROM '077d429c9a99fb895fdfd76135fedac7' THEN v_bad := v_bad || 'licence_dayoff_chain_proof is not the new body; '; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_release_capture()'::regprocedure) IS DISTINCT FROM '69a6cd68dbdcfb709ca5a925abb52168' THEN v_bad := v_bad || 'licence_dayoff_release_capture is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure;
  IF v_src NOT LIKE '%y.predecessor_start_date%' OR v_src NOT LIKE '%x.lender_start_date%' OR v_src NOT LIKE '%y.shape = ''chain''%' OR v_src NOT LIKE '%x.shape = ''borrow''%' OR v_src NOT LIKE '%txid_current()%' OR v_src NOT LIKE '%licence_dayoff_revoked_movements%' THEN
    v_bad := v_bad || 'licence_dayoff_chain_proof does not read the combined evidence; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.licence_dayoff_release_capture()'::regprocedure;
  IF v_src NOT LIKE '%xb.shape = ''borrow''%' OR v_src NOT LIKE '%q.start_date%' THEN v_bad := v_bad || 'licence_dayoff_release_capture does not read the borrow row of the survivor; '; END IF;
  -- the capture trigger still binds the capture function and is enabled
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_licence_release_capture' AND t.tgenabled = 'O' AND t.tgfoid = 'public.licence_dayoff_release_capture()'::regprocedure) THEN
    v_bad := v_bad || 'the capture trigger is missing, disabled or bound to another function; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_both_older postcondition not met: %', v_bad;
  END IF;
END
$post_dayoff_both_older$;
