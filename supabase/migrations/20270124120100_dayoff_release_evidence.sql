-- The released lender's evidence for the day-off return proof (#3123): the return of a day-off that was borrowed from, or chained onto, a request that was cancelled or un-approved is no longer held.
--
-- BEFORE (20270111100300 K1, 20270113100200 K2): the return proof of a swap / consecutive day-off R reads the posting row of ANOTHER request, the lender: K1 (a swap on an unchanged swap status borrows the older
-- swap's ledger row) joins the lender's posting row q and its movement, K2 (a mixed-type chain) joins the predecessor's posting row q_P and movement. Cancelling or un-approving that other request is a
-- supported workflow (owner 2026-12-05, #2964: the newer day-off keeps the guard on leave), and it deletes exactly those rows (the invalidation trigger of guard_requests drops the request's posting row;
-- gm_revert_request_restoring_guard deletes the movement). The ledger history is untouched and still proves the return, but the proof can no longer find its lender: in enforce mode with an expired licence the newer
-- day-off's nightly return was held (EWL01: hold + blocked_licence_return notice), and so was its own undo.
-- NOW (design: keep the evidence when the lender is released, check it at use time, with every test K1 / K2 make, including the retained movement's state, see 5):
--  1. NEW table licence_dayoff_released_lenders (owner-only: RLS on, no policy, no privilege for PUBLIC / anon / authenticated / service_role; natural primary key, no identity column, no foreign key so a row outlives the
--     requests it names). One row per surviving posting: shape 'borrow' (K1: the lender's live ledger row l, its posting q, its movement; the borrowing posting p) or 'chain' (K2: the released predecessor's superseded
--     row, its posting and movement, its start date; the live row l, pinned by the surviving posting p, and l's own posting).
--  2. NEW trigger guard_requests_licence_release_capture (AFTER UPDATE on guard_requests, WHEN an approved swap / consecutive day-off request stops being approved, whichever statement did it) and its owner-only
--     function licence_dayoff_release_capture: READS the facts K1 / K2 read, at the last moment they exist (the trigger name sorts before guard_requests_postings_invalidate, which drops the lender's posting row), and
--     INSERTs the evidence ON CONFLICT DO NOTHING. It takes no lock and writes nothing but its own table: no ledger row, no posting row, no grant (so no unique-index wait on the one-live-row index, no request -> guard lock
--     inversion, whatever statement released the request: the restore wrapper, a restricted admin's status-only undo, an owner write).
--  3. licence_dayoff_return_grant (replaced from its only definition, 20270111100300): ONE more candidate source (ord 2) next to K0 / K1: the evidence row joined to the survivor's LIVE posting (request, movement,
--     ledger row, guard all equal), its request and movement as K1 reads them now, and the ledger row l live now with l.request_id = the lender and l.movement_id = the lender's movement. Everything after the candidate
--     list is unchanged: employee state = l.applied_*, prior_status = on_duty, the destination, OWN on the undo path (every candidate but K0), the reversal core with the lender's request id.
--  4. licence_dayoff_chain_proof (replaced from its latest definition, 20270113100200): COALESCE(the existing branch, the released branch). The released branch is the existing body with the predecessor's posting row and
--     movement replaced by the evidence row (bound to the predecessor's superseded ledger row, request and movement) and the calendar order read from the evidence (predecessor start date, then request id); the survivor's
--     posting, the live row l, l's own posting, every store and OWN are read now; 'defer' while l was written by this transaction is kept.
--  5. THE RETAINED MOVEMENT (both readers + the revoke triggers): a status-only undo keeps the lender's / predecessor's movement, and the capture holds only its id. (a) The evidence branches read that movement
--     NOW, as K1 / K2 do: absent (the wrapper's release deleted it) or present and live (guard, applied_to_status, review_status not cancelled / withdrawn). (b) A flip back must not restore the proof, as for the
--     posting row (20270106110000, guard_movement_reports_postings_invalidate): trigger guard_movement_reports_licence_release_revoke (AFTER UPDATE, the WHEN of that trigger: cancelled / withdrawn, not applied,
--     re-assigned, plus a re-key, the id of the sibling tombstone trigger 20270117100500) and one AFTER DELETE trigger on guard_movement_reports, one owner-only function licence_dayoff_release_revoke: DELETE the
--     evidence rows whose lender / predecessor movement is OLD.id. (c) The delete that keeps its evidence is the restore wrapper's own, and only that (R3-B3, R4-B1): the wrapper is SECURITY INVOKER, so its DELETE runs as the editor's role, which a direct DELETE by the same editor shares,
--     and the state the wrapper leaves before its DELETE (a status UPDATE, an audit row) is state an editor can write himself, so neither a role nor a row is the boundary. ONE AFTER DELETE trigger
--     (guard_movement_reports_licence_release_revoke_del) calls the revoke function, which reads its own call stack (GET DIAGNOSTICS PG_CONTEXT): when the DELETE runs inside the PL/pgSQL frame of
--     gm_revert_request_restoring_guard, the rows captured by THIS transaction survive (captured_txid = txid_current()), every other row of that movement goes; any other delete (a direct editor or service
--     DELETE, a DO block, gm_delete_movement, owner SQL, a later transaction through the wrapper itself) deletes every row of the movement. The context repeats the TEXT of every SQL statement a PL/pgSQL block runs
--     (a caller can write that text: a comment in a DO block's DELETE can start a line that looks like a frame), so only the LAST line of the context is read: the outermost frame, which no statement text can
--     precede, and which for the wrapper, called top-level (select public.gm_revert_request_restoring_guard(...), as PostgREST runs it), is its own frame line. No GUC, no table row, no role, no statement text. A rename of the wrapper fails CLOSED (nothing is exempt: the evidence is revoked, the return is held as before this change; the section 0 guard names the wrapper).
--     (d) A DURABLE record (R3-B1): the capture takes no lock, so one whose snapshot still saw the movement live can commit evidence AFTER the
--     revoke of a concurrent cancel ran and before that cancel committed; the revoke deleted nothing it could see, and a later flip back would make that row usable. Every revoke of a movement that was live, of ANY type (R4-B2: gm_edit_movement can retype a live swap_day_off
--     to another type, so a type test would let a retyped lender dodge the record; neither reader reads the movement's type), and every re-key, therefore also INSERTs the movement id into the owner-only licence_dayoff_revoked_movements (written only by the revoke function), and both readers refuse evidence whose lender / predecessor
--     movement is listed there, so such a row is dead for good; nothing is locked and the capture is unchanged. Residue: a delete with triggers disabled (owner / replica role) is not seen.
--  Evidence follows ordinary K1 / K2 reactivation semantics: rule 2 of the ledger trigger may reactivate the same ledger row after an exact inverse, rule 3 may update a same-transaction live row in place; the
--  evidence is NOT invalidated by an intervening change as such, it simply stops matching when the row it names is superseded or changed (any later noted employee change supersedes l).
--
-- KNOWN LIMITS (all fail CLOSED: the return is held with a hold + notice exactly as before, nobody is wrongly returned): (a) releasing the MIDDLE request of a mixed chain (C, B, B2; B cancelled) is not covered
-- (its borrowing posting fails the on-duty prior test and the released branch replaces only the predecessor); (b) the capture takes no lock, so a restricted admin's status-only undo of A that races an
-- UNCOMMITTED materialize_one_request(N) onto A's row captures no evidence for N, and a status-only undo of A followed by N materializing later onto the unchanged status (pinned to A's row) finds the release
-- preceding the borrow; (c) invalidations with no request status change are not captured: a link / guard / start-date edit that fires guard_requests_postings_invalidate (20270106110000:99-106) and the
-- movement-side invalidation (:125-131); (d) a movement that was live, left the live state and flipped back is refused as a lender for good, even for a genuine later release (the id stays in
-- licence_dayoff_revoked_movements; the return is held as before this change); (e) a delete of the retained movement by a LATER transaction through the restore wrapper revokes (follow-up #3332, R3-F1: fails closed),
-- and so does a delete in the capturing transaction by anything but the wrapper (item 5c); (f) the
-- tombstone table takes a row for every movement of any type that was live and leaves the live state (cancel, withdraw, un-apply, re-assign, re-key, delete): one uuid and a timestamp each, read by primary key.
-- NOT closed (item 5c): the exemption matches the wrapper by the NAME of the OUTERMOST PL/pgSQL frame (statement text and DO blocks are not enough: a DO block is its own outermost frame, and a comment in its DELETE
-- precedes that frame line), so only a direct SQL session that defines a function of that name, calls it top-level and deletes from inside it (no session role the API reaches can) keeps the evidence of a movement it released in that transaction; the end state is the wrapper's own, a release plus the delete of the retained movement.
--
-- LIVE ORDER. Database objects only, no application dependency. Claude applies the merged bytes after the owner's merge (never supabase db push). Afterwards, read-only: md5(prosrc) of licence_dayoff_return_grant,
-- licence_dayoff_chain_proof and licence_dayoff_release_capture equal the values in section 0 / the postcondition; the trigger is enabled ('O') and sorts first; the two tables' relacl is NULL or empty for every session
-- role, RLS on, no policy. No backfill: a request released BEFORE this apply left no evidence, so its survivor's return stays held (fails closed); a read-only count of held returns of such guards follows the apply.
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): READER ROLLBACK, the only backout needed: assert the two readers are this file's bodies, CREATE OR REPLACE licence_dayoff_return_grant with the body of
-- 20270111100300 (md5 6f9f36311b1dbfccd3bd93083dc2c68c) and licence_dayoff_chain_proof with the body of 20270113100200 (md5 701d3e4f0d376b2cdbf4cd4029ae5e5b) verbatim and assert both md5 values: every use of
-- the evidence stops at once, nothing was written to the ledger or the posting table, so later operations need no repair and dependent returns fall back to hold + notice. Optional afterwards: DROP TRIGGER and
-- DROP FUNCTION licence_dayoff_release_capture, and of the three guard_movement_reports_licence_release_revoke* triggers and licence_dayoff_release_revoke; keep both tables until they are known empty (the precedent of 20270124100000).
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the two replaced functions are exactly the bodies this migration was written against (or the
-- bodies this file writes: a re-run) and the bodies it relies on are unchanged.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_dayoff_release_evidence$
DECLARE
  r record;
  v_md5 text;
  v_n int;
  v_src text;
  v_bad text := '';
BEGIN
  -- the two replaced functions: exactly one each, the body this file was written against or the body it writes (a re-run)
  FOR r IN SELECT * FROM (VALUES
    ('licence_dayoff_return_grant', '6f9f36311b1dbfccd3bd93083dc2c68c', 'b2708f75b500e186bb6fd88a43a50340'),
    ('licence_dayoff_chain_proof',  '701d3e4f0d376b2cdbf4cd4029ae5e5b', '653db2dac8e307c1dff4719bd0472562')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'dayoff_release_evidence: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'dayoff_release_evidence: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
  -- the bodies the evidence relies on (pinned: a later change must re-verify the property named beside each)
  FOR r IN SELECT * FROM (VALUES
    ('licence_grant_reversal_core',                 '635b7835990e6f728b7ddb9a33ef9a59', 'the core finds the lender''s live row by request id and checks the exact inverse of the return'),
    ('licence_dayoff_owns_status',                  '21256412460cecd0520b51840a5c318c', 'OWN: no newer approved, materialized day-off request owns the status'),
    ('guard_requests_postings_invalidate',          'f24605cb6a1433db8f0645b91e1a3c81', 'a request''s posting row is deleted AFTER the capture trigger (it sorts after it)'),
    ('guard_movement_reports_postings_invalidate',  'bd6f5f52cecf856a30db0d9e081909d0', 'a movement''s posting row is deleted when the movement changes')
  ) AS t(fname, pin, why)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 OR v_md5 IS DISTINCT FROM r.pin THEN
      v_bad := v_bad || format('%s is missing, overloaded or changed (relied on: %s); ', r.fname, r.why);
    END IF;
  END LOOP;
  -- the release path is owned by other work (#3122): not md5-pinned, only the order this file relies on: the guard's own write, then the request's status UPDATE, then the movement DELETE
  SELECT count(*) INTO v_n FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard';
  IF v_n <> 1 THEN
    v_bad := v_bad || 'gm_revert_request_restoring_guard is missing or overloaded; ';
  ELSE
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard';
    IF strpos(v_src, 'UPDATE public.employees e SET status = v_dst') = 0 OR strpos(v_src, 'UPDATE public.guard_requests r SET %s') = 0 OR strpos(v_src, 'DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid') = 0
       OR NOT (strpos(v_src, 'UPDATE public.employees e SET status = v_dst') < strpos(v_src, 'UPDATE public.guard_requests r SET %s')
               AND strpos(v_src, 'UPDATE public.guard_requests r SET %s') < strpos(v_src, 'DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid')) THEN
      v_bad := v_bad || 'gm_revert_request_restoring_guard no longer writes the guard, then the request status, then deletes the movement; ';
    END IF;
  END IF;
  -- the trust premise: materialize_one_request is the ONLY function that writes guard_request_postings (so a posting row is a proof)
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(temp|toast)' AND p.oid <> 'public.materialize_one_request(uuid,text)'::regprocedure
                AND p.prosrc ~* '(insert\s+into|update|merge\s+into|copy)\s+("?public"?\s*\.\s*)?"?guard_request_postings"?\y') THEN
    v_bad := v_bad || 'another function writes guard_request_postings; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_release_evidence: the premises of this migration do not hold (nothing changed): %', v_bad;
  END IF;
END
$guard_dayoff_release_evidence$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. licence_dayoff_released_lenders (owner-only)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.licence_dayoff_released_lenders (
  shape                  text        NOT NULL CHECK (shape IN ('borrow', 'chain')),
  employee_id            uuid        NOT NULL,
  lender_request_id      uuid        NOT NULL,   -- the released request (borrow: the lender, whose live ledger row is borrowed; chain: the predecessor's request)
  lender_movement_id     uuid        NOT NULL,   -- the movement its posting named (borrow: = the live ledger row's movement; chain: = the predecessor row's movement)
  ledger_op_id           bigint      NOT NULL,   -- the live ledger row l the survivor's posting is pinned to
  predecessor_op_id      bigint,                 -- chain: the superseded row P (P.superseded_by = l)
  predecessor_start_date date,                   -- chain: the predecessor request's start date (calendar order, with lender_request_id as the tie break)
  survivor_request_id    uuid        NOT NULL,   -- the request whose return the evidence serves
  survivor_movement_id   uuid        NOT NULL,   -- the movement its posting named
  captured_txid          bigint      NOT NULL DEFAULT txid_current(),
  captured_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shape, survivor_request_id, lender_request_id, ledger_op_id),   -- natural key: no identity column, no sequence; no foreign key, so a row outlives the requests it names
  CHECK ((shape = 'chain') = (predecessor_op_id IS NOT NULL AND predecessor_start_date IS NOT NULL))
);
ALTER TABLE public.licence_dayoff_released_lenders ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: licence_dayoff_released_lenders: no role holds any privilege and there is no policy; a row is evidence that a released day-off request was the lender of a surviving request, written only by the SECURITY DEFINER trigger function licence_dayoff_release_capture and read only by the two SECURITY DEFINER proofs (owner).
REVOKE ALL ON public.licence_dayoff_released_lenders FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX IF NOT EXISTS licence_dayoff_released_lenders_lender_movement_idx ON public.licence_dayoff_released_lenders (lender_movement_id);   -- the revoke triggers filter on it (the primary key leads with other columns)
COMMENT ON TABLE public.licence_dayoff_released_lenders IS 'Owner-only evidence (#3123): when an approved swap / consecutive day-off request stops being approved, one row per surviving posting that borrowed from it (shape borrow) or chains onto it (shape chain), captured from the posting / ledger / movement facts the K1 / K2 proofs read, at the last moment they exist. Written only by licence_dayoff_release_capture (trigger guard_requests_licence_release_capture), read only by licence_dayoff_return_grant and licence_dayoff_chain_proof, which re-check the survivor and the live ledger row at use time. No foreign key on purpose: a row outlives the requests it names.';

-- the durable fact a revoke leaves behind (R3-B1): the capture is lock-free, so one that ran after a concurrent cancel's revoke (its snapshot still saw the movement live) can commit evidence the revoke never saw; the
-- readers refuse any evidence whose lender / predecessor movement is listed here, so such a row stays dead even when the movement later flips back to live. A natural key, no foreign key, no sequence.
CREATE TABLE IF NOT EXISTS public.licence_dayoff_revoked_movements (
  movement_id uuid        PRIMARY KEY,
  revoked_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.licence_dayoff_revoked_movements ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: licence_dayoff_revoked_movements: no role holds any privilege and there is no policy; a row says a movement that was live was later cancelled, un-applied, re-assigned, re-keyed or deleted, written only by the SECURITY DEFINER trigger function licence_dayoff_release_revoke and read only by the two SECURITY DEFINER proofs (owner).
REVOKE ALL ON public.licence_dayoff_revoked_movements FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.licence_dayoff_revoked_movements IS 'Owner-only (#3123): the ids of movements (any type) that left the live state (cancelled, withdrawn, un-applied, re-assigned, re-keyed, deleted) after having been live. Written only by licence_dayoff_release_revoke; read by licence_dayoff_return_grant and licence_dayoff_chain_proof, which refuse released-lender evidence naming a listed movement (a capture that committed after the revoke ran must not become usable when the movement flips back). No foreign key on purpose.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the capture trigger (reads, then INSERTs its own table: no lock, no ledger or posting write)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_dayoff_release_capture()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- borrow (K1, the lender half): OLD's live ledger row l, OLD's posting q pinned to it, q's movement live now; one row per OTHER posting p pinned to l whose request is approved and linked and whose movement is live
  INSERT INTO public.licence_dayoff_released_lenders (shape, employee_id, lender_request_id, lender_movement_id, ledger_op_id, survivor_request_id, survivor_movement_id)
  SELECT 'borrow', l.employee_id, OLD.id, q.movement_id, l.id, p.request_id, p.movement_id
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
REVOKE ALL ON FUNCTION public.licence_dayoff_release_capture() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_release_capture() IS 'AFTER UPDATE trigger function of guard_requests (#3123): when an approved swap / consecutive day-off request stops being approved, copies the facts the K1 / K2 return proofs read (the lender''s or predecessor''s posting, ledger row and movement, and every surviving posting pinned to the live row) into licence_dayoff_released_lenders before guard_requests_postings_invalidate drops the request''s posting row. Reads only, takes no lock, writes only that table. SECURITY DEFINER, search_path pinned, EXECUTE for nobody.';
DO $drop_dayoff_release_trg$
BEGIN
  DROP TRIGGER IF EXISTS guard_requests_licence_release_capture ON public.guard_requests;
END
$drop_dayoff_release_trg$;
-- no OF status: a status set by a BEFORE trigger is caught too. Sorts before guard_requests_postings_invalidate (the same event, after it the lender's posting row is gone).
CREATE TRIGGER guard_requests_licence_release_capture
  AFTER UPDATE ON public.guard_requests
  FOR EACH ROW
  WHEN (OLD.status = 'approved' AND NEW.status IS DISTINCT FROM 'approved' AND OLD.request_type IN ('swap_day_off', 'consecutive_day_off'))
  EXECUTE FUNCTION public.licence_dayoff_release_capture();

-- the movement side (R2-B1, R2-B2, R3-B1..B3): a retained lender / predecessor movement that is later cancelled, un-applied, re-assigned, re-keyed or deleted ends its evidence for good (a flip back restores nothing)
CREATE OR REPLACE FUNCTION public.licence_dayoff_release_revoke()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_ctx text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    GET DIAGNOSTICS v_ctx = PG_CONTEXT;
  END IF;
  -- the context lists the frames innermost first and repeats the TEXT of each SQL statement a PL/pgSQL block runs, which a caller can write (a comment in a DO block's DELETE): only the LAST line, the outermost frame,
  -- which no statement text can precede, is trusted; the wrapper is called top-level (as PostgREST runs it), so its own frame is that line
  IF TG_OP = 'DELETE' AND v_ctx ~ '\nPL/pgSQL function gm_revert_request_restoring_guard\([^)\n]*\) line [0-9]+ at SQL statement$' THEN
    -- the restore wrapper's own DELETE (this statement runs inside its frame; it deletes the movement it releases after its status UPDATE): rows captured by this very transaction stay
    DELETE FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id AND captured_txid <> txid_current();
    IF EXISTS (SELECT 1 FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id) THEN
      RETURN NULL;
    END IF;
  ELSE
    -- every other delete (a direct DELETE by any role, gm_delete_movement, owner SQL) and every update: by the OLD id (a re-key leaves nothing under the new one)
    DELETE FROM public.licence_dayoff_released_lenders WHERE lender_movement_id = OLD.id;
  END IF;
  -- the durable record (see the table): a movement that WAS live, of any type (a type edit keeps it live and keeps its posting), or whose id changes
  IF (TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id)
     OR (OLD.applied_to_status IS TRUE AND COALESCE(OLD.review_status, '') NOT IN ('cancelled', 'withdrawn')) THEN
    INSERT INTO public.licence_dayoff_revoked_movements (movement_id) VALUES (OLD.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.licence_dayoff_release_revoke() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_release_revoke() IS 'AFTER UPDATE / DELETE trigger function of guard_movement_reports (#3123): deletes the released-lender evidence rows whose lender / predecessor movement is cancelled, withdrawn, no longer applied, re-assigned (the conditions of guard_movement_reports_postings_invalidate), re-keyed or deleted, and records every movement that was live, of any type, in licence_dayoff_revoked_movements. A delete run inside the PL/pgSQL frame of the restore wrapper gm_revert_request_restoring_guard, the outermost frame of the call stack (the last line of the context: not a role, a marker or statement text) keeps the rows captured by the same transaction and records nothing then. SECURITY DEFINER, search_path pinned, EXECUTE for nobody.';
DO $drop_dayoff_release_revoke_trg$
BEGIN
  DROP TRIGGER IF EXISTS guard_movement_reports_licence_release_revoke ON public.guard_movement_reports;
  DROP TRIGGER IF EXISTS guard_movement_reports_licence_release_revoke_del ON public.guard_movement_reports;
  DROP TRIGGER IF EXISTS guard_movement_reports_licence_release_revoke_del_wrapper ON public.guard_movement_reports;
END
$drop_dayoff_release_revoke_trg$;
CREATE TRIGGER guard_movement_reports_licence_release_revoke
  AFTER UPDATE ON public.guard_movement_reports
  FOR EACH ROW
  WHEN (NEW.review_status IN ('cancelled', 'withdrawn')
        OR NEW.applied_to_status IS NOT TRUE
        OR OLD.guard_id IS DISTINCT FROM NEW.guard_id
        OR OLD.id IS DISTINCT FROM NEW.id)
  EXECUTE FUNCTION public.licence_dayoff_release_revoke();
-- ONE delete trigger, no WHEN: the function reads its call stack (a role is no boundary: the wrapper is SECURITY INVOKER and an editor's direct DELETE runs as the same role).
CREATE TRIGGER guard_movement_reports_licence_release_revoke_del
  AFTER DELETE ON public.guard_movement_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.licence_dayoff_release_revoke();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. licence_dayoff_return_grant: the 20270111100300 body plus one candidate source (ord 2, the released lender)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_dayoff_return_grant(
  p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_mode text, p_label text, p_actor uuid)
 RETURNS text
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_undo boolean;
  v_cs   text;
  v_cd   uuid;
  c      record;
  v_res  text;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('nightly', 'undo') THEN
    RAISE EXCEPTION 'licence_dayoff_return_grant: mode must be nightly or undo' USING ERRCODE = '22023';
  END IF;
  v_undo := p_mode = 'undo';
  -- 1. the guard, then the request (both FOR NO KEY UPDATE: already held on both paths; guard -> request, as materialize_one_request)
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_employee_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN 'unproven';
  END IF;
  PERFORM 1 FROM public.guard_requests g WHERE g.id = p_request_id FOR NO KEY UPDATE;
  -- 2. not a posting: nothing to authorise (the core's own first check)
  IF NOT public.licence_is_posting(v_cs, v_cd, 'on_duty', p_new_det, false) THEN
    RETURN 'ok';
  END IF;
  -- 3. K0 (the request's own live row), 4. K1 (the lender: #2658's join, moved verbatim) and K1b (the released lender's evidence, #3123). Each candidate must pass the core's exact inverse predicate (F:371-376);
  -- the core is then called once, for that request, and issues the grant. K1 on the undo path also needs OWN(R, true).
  FOR c IN
    SELECT 0 AS ord, l.request_id, l.applied_status, l.applied_detachment_id, l.prior_status, l.prior_detachment_id
    FROM   public.licence_applied_ops l
    WHERE  l.employee_id = p_employee_id AND l.superseded_at IS NULL AND l.request_id = p_request_id
    UNION ALL
    SELECT 1, l.request_id, l.applied_status, l.applied_detachment_id, l.prior_status, l.prior_detachment_id
    FROM   public.guard_request_postings p
    JOIN   public.guard_requests m          ON m.id = p.request_id
    JOIN   public.guard_movement_reports mv ON mv.id = p.movement_id
    JOIN   public.licence_applied_ops l     ON l.id = p.ledger_op_id
    JOIN   public.guard_request_postings q  ON q.request_id = l.request_id AND q.movement_id = l.movement_id
                                           AND q.employee_id = l.employee_id AND q.ledger_op_id = l.id
    JOIN   public.guard_movement_reports lmv ON lmv.id = q.movement_id
    WHERE  p.request_id = p_request_id
    AND    l.employee_id = p_employee_id AND l.superseded_at IS NULL
    AND    p.employee_id = p_employee_id AND m.subject_guard_id = p_employee_id
    AND    m.materialized_movement_id = p.movement_id
    AND    m.request_type = p.request_type AND m.start_date = p.start_date
    AND    mv.guard_id = p_employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
    -- (R1-B2) the CURRENT state of both movements, not only the posting rows
    AND    lmv.guard_id = p_employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')
    UNION ALL
    -- K1b (#3123): the lender was RELEASED (cancelled / un-approved) after R borrowed from it: its posting row and movement are gone, the evidence row captured at the release stands in for them. Bound to R's
    -- LIVE posting p (guard, request, movement and ledger row all equal the evidence), R's request and movement as K1 reads them now, and the lender's ledger row l live NOW with the request and the movement
    -- the evidence names. The core is called with the lender's request id exactly as for K1.
    SELECT 2, x.lender_request_id, l.applied_status, l.applied_detachment_id, l.prior_status, l.prior_detachment_id
    FROM   public.licence_dayoff_released_lenders x
    JOIN   public.guard_request_postings p  ON p.request_id = x.survivor_request_id AND p.movement_id = x.survivor_movement_id AND p.employee_id = x.employee_id AND p.ledger_op_id = x.ledger_op_id
    JOIN   public.guard_requests m          ON m.id = p.request_id
    JOIN   public.guard_movement_reports mv ON mv.id = p.movement_id
    JOIN   public.licence_applied_ops l     ON l.id = x.ledger_op_id AND l.request_id = x.lender_request_id AND l.movement_id = x.lender_movement_id AND l.employee_id = x.employee_id
    LEFT JOIN public.guard_movement_reports lmv ON lmv.id = x.lender_movement_id
    WHERE  x.shape = 'borrow' AND x.survivor_request_id = p_request_id AND x.employee_id = p_employee_id
    AND    l.superseded_at IS NULL
    AND    p.employee_id = p_employee_id AND m.subject_guard_id = p_employee_id
    AND    m.materialized_movement_id = p.movement_id
    AND    m.request_type = p.request_type AND m.start_date = p.start_date
    AND    mv.guard_id = p_employee_id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn')
    -- (R1-B1) the lender's movement as K1 reads it, at use time: gone (the release deleted it) or still there and live. A status-only undo keeps it, and a later cancel / un-apply / re-assignment of it ends the evidence
    AND    (lmv.id IS NULL OR (lmv.guard_id = p_employee_id AND lmv.applied_to_status AND lmv.review_status NOT IN ('cancelled', 'withdrawn')))
    -- (R3-B1) and never a movement a revoke has recorded: evidence captured concurrently with the revoke stays dead after a flip back
    AND    NOT EXISTS (SELECT 1 FROM public.licence_dayoff_revoked_movements rv WHERE rv.movement_id = x.lender_movement_id)
    ORDER BY 1
  LOOP
    IF c.applied_status IS NOT DISTINCT FROM v_cs AND c.applied_detachment_id IS NOT DISTINCT FROM v_cd
       AND 'on_duty' IS NOT DISTINCT FROM c.prior_status
       AND (   p_new_det IS NOT DISTINCT FROM c.prior_detachment_id
            OR (p_new_det IS NULL AND public.gm_closed_store_conflict(v_cs, v_cd, c.prior_status, c.prior_detachment_id, false) IS NOT NULL)
            OR (p_new_det IS NULL AND public.is_permanent_out_status(c.applied_status)))
       AND (c.ord = 0 OR NOT v_undo OR public.licence_dayoff_owns_status(p_request_id, p_employee_id, true))
    THEN
      -- the core re-checks the same predicate and issues the grant (the volatile call is its own statement, never inside the condition above)
      IF public.licence_grant_reversal_core(NULL, c.request_id, p_employee_id, 'on_duty', p_new_det, p_label, p_actor) THEN
        RETURN 'ok';
      END IF;
    END IF;
  END LOOP;
  -- 5. K2 (a chain proof; PR-B)
  v_res := public.licence_dayoff_chain_proof(p_request_id, p_employee_id, p_new_det, v_undo);
  IF v_res = 'ok' THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id)
    VALUES ('reversal', p_employee_id, 'on_duty', p_new_det, p_label, p_actor);
    RETURN 'ok';
  ELSIF v_res = 'defer' THEN
    RETURN 'defer';
  END IF;
  -- 6. K3 (the status-change record; PR-C)
  IF public.licence_dayoff_record_proof(p_request_id, p_employee_id, p_new_det, v_undo) THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id)
    VALUES ('reversal', p_employee_id, 'on_duty', p_new_det, p_label, p_actor);
    RETURN 'ok';
  END IF;
  -- 7. unproven: in report mode ONE label names the path (enforce: the caller's UPDATE is refused EWL01)
  IF public.licence_posting_mode() = 'report' THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path)
    VALUES ('label', p_employee_id, 'on_duty', p_new_det, p_label);
  END IF;
  RETURN 'unproven';
END;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. licence_dayoff_chain_proof: the 20270113100200 body, then the released branch
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The released branch: P's request was released, so P's posting row and movement are gone and the evidence row stands in for them. It is bound to the RETURNING posting p (employee, request, movement and the
-- ledger row l), to P's superseded ledger row (id, request, movement, superseded_by = l) and to the calendar order captured from P's request; everything about the survivor and L is read now.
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
  LIMIT 1));
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. grants and comments (CREATE OR REPLACE keeps them; restated so the file stands alone)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.licence_dayoff_return_grant(uuid, uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.licence_dayoff_return_grant(uuid, uuid, uuid, text, text, uuid) IS 'Owner-only dispatcher of the day-off return proof (#2648): ok (not a posting, or a reversal grant issued) | unproven (none; report mode wrote one label) | defer. p_mode is nightly or undo and is chosen by the owner-code caller; p_label is only the text of the grant''s path column. Tries the request''s own live ledger row, the lender''s (#2579), the released lender''s evidence (#3123), then the chain and record proofs.';
COMMENT ON FUNCTION public.licence_dayoff_chain_proof(uuid, uuid, uuid, boolean) IS 'Owner-only (#2648, K2): ok | defer | NULL. The two-step inverse of a mixed-type chain (a swap day-off then a consecutive one, or the reverse): the request''s posting pins the live ledger row L, L''s posting pins L back, L replaced exactly one row P whose own posting pins P; statuses, every store and the calendar order agree and no newer request owns the status. When P''s request was released (#3123) the evidence row captured at the release stands in for P''s posting and movement. defer when L was written by this transaction.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $post_dayoff_release_evidence$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  v_role text;
  v_tbl  text;
  r record;
  v_src text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['licence_dayoff_released_lenders', 'licence_dayoff_revoked_movements'] LOOP
    IF to_regclass('public.' || v_tbl) IS NULL THEN
      v_bad := v_bad || v_tbl || ' is missing; ';
    ELSE
      IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = ('public.' || v_tbl)::regclass) THEN v_bad := v_bad || v_tbl || ' has no RLS; '; END IF;
      IF (SELECT count(*) FROM pg_policy WHERE polrelid = ('public.' || v_tbl)::regclass) <> 0 THEN v_bad := v_bad || v_tbl || ' has a policy; '; END IF;
      FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF has_table_privilege(v_role, 'public.' || v_tbl, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN v_bad := v_bad || v_role || ' holds a privilege on ' || v_tbl || '; '; END IF;
      END LOOP;
      IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = ('public.' || v_tbl)::regclass AND a.grantee = 0) THEN v_bad := v_bad || 'PUBLIC holds a privilege on ' || v_tbl || '; '; END IF;
      IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = ('public.' || v_tbl)::regclass AND a.attacl IS NOT NULL) THEN v_bad := v_bad || v_tbl || ' has a column privilege; '; END IF;
      IF (SELECT c.relowner FROM pg_class c WHERE c.oid = ('public.' || v_tbl)::regclass) <> v_me THEN v_bad := v_bad || v_tbl || ' is not owned by the migration role; '; END IF;
      IF EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = ('public.' || v_tbl)::regclass AND k.contype = 'f') THEN v_bad := v_bad || v_tbl || ' must have no foreign key; '; END IF;
      IF EXISTS (SELECT 1 FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S' WHERE d.refobjid = ('public.' || v_tbl)::regclass) THEN v_bad := v_bad || v_tbl || ' owns a sequence; '; END IF;
    END IF;
  END LOOP;
  IF to_regclass('public.licence_dayoff_released_lenders_lender_movement_idx') IS NULL THEN v_bad := v_bad || 'the lender_movement_id index is missing; '; END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('licence_dayoff_release_capture', 'licence_dayoff_release_revoke', 'licence_dayoff_chain_proof', 'licence_dayoff_return_grant') LOOP
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) rr(role_name) WHERE has_function_privilege(rr.role_name, r.sig, 'EXECUTE'))
       OR (r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0)) THEN
      v_bad := v_bad || r.sig || ' is executable by a session role or PUBLIC; ';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('licence_dayoff_release_capture', 'licence_dayoff_release_revoke', 'licence_dayoff_chain_proof', 'licence_dayoff_return_grant')) <> 4 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  -- the two readers are the bodies this file wrote
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_return_grant(uuid,uuid,uuid,text,text,uuid)'::regprocedure) IS DISTINCT FROM 'b2708f75b500e186bb6fd88a43a50340' THEN v_bad := v_bad || 'licence_dayoff_return_grant is not the new body; '; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.licence_dayoff_chain_proof(uuid,uuid,uuid,boolean)'::regprocedure) IS DISTINCT FROM '653db2dac8e307c1dff4719bd0472562' THEN v_bad := v_bad || 'licence_dayoff_chain_proof is not the new body; '; END IF;
  -- the trigger: enabled, a row trigger AFTER UPDATE, and no enabled AFTER row trigger on the table sorts before it (it runs before guard_requests_postings_invalidate drops the posting row)
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_licence_release_capture' AND t.tgenabled = 'O'
                  AND t.tgfoid = 'public.licence_dayoff_release_capture()'::regprocedure AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) = 16) THEN
    v_bad := v_bad || 'the capture trigger is missing, disabled or not an AFTER UPDATE row trigger; ';
  END IF;
  -- (prod holds trigger bindings no migration names: the check is on what such a trigger DOES, not on its mere presence)
  IF EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc fp ON fp.oid = t.tgfoid
              WHERE t.tgrelid = 'public.guard_requests'::regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D' AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) = 16
                AND t.tgname COLLATE "C" < 'guard_requests_licence_release_capture' COLLATE "C"
                AND fp.prosrc ~* 'delete\s+from\s+("?public"?\s*\.\s*)?"?guard_request_postings"?\y') THEN
    v_bad := v_bad || 'an AFTER UPDATE trigger that deletes posting rows sorts before the capture trigger; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_postings_invalidate' AND t.tgenabled = 'O') THEN
    v_bad := v_bad || 'guard_requests_postings_invalidate is missing or disabled; ';
  END IF;
  -- the movement-side revoke: an AFTER UPDATE row trigger and an AFTER DELETE row trigger on guard_movement_reports, both enabled, calling the revoke function
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_licence_release_revoke' AND t.tgenabled = 'O'
                  AND t.tgfoid = 'public.licence_dayoff_release_revoke()'::regprocedure AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) = 16 AND (t.tgtype & 8) = 0) THEN
    v_bad := v_bad || 'the movement update revoke trigger is missing, disabled or not an AFTER UPDATE row trigger; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_licence_release_revoke_del' AND t.tgenabled = 'O'
                  AND t.tgfoid = 'public.licence_dayoff_release_revoke()'::regprocedure AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 0 AND (t.tgtype & 8) = 8 AND t.tgqual IS NULL) THEN
    v_bad := v_bad || 'the movement delete revoke trigger is missing, disabled, has a WHEN or is not an AFTER DELETE row trigger; ';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_licence_release_revoke_del_wrapper') THEN
    v_bad := v_bad || 'the role-split delete trigger of an earlier draft is still there; ';
  END IF;
  -- the only writers of the evidence table are the capture and the revoke function
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(temp|toast)' AND p.oid NOT IN ('public.licence_dayoff_release_capture()'::regprocedure, 'public.licence_dayoff_release_revoke()'::regprocedure)
                AND p.prosrc ~* '(insert\s+into|update|merge\s+into|copy|delete\s+from|truncate(\s+table)?)\s+(only\s+)?("?public"?\s*\.\s*)?"?licence_dayoff_released_lenders"?\y') THEN
    v_bad := v_bad || 'another function writes licence_dayoff_released_lenders; ';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(temp|toast)' AND p.oid <> 'public.licence_dayoff_release_revoke()'::regprocedure
                AND p.prosrc ~* '(insert\s+into|update|merge\s+into|copy|delete\s+from|truncate(\s+table)?)\s+(only\s+)?("?public"?\s*\.\s*)?"?licence_dayoff_revoked_movements"?\y') THEN
    v_bad := v_bad || 'another function writes licence_dayoff_revoked_movements; ';
  END IF;
  -- the body markers
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_return_grant';
  IF v_src NOT LIKE '%licence_dayoff_released_lenders%' OR v_src NOT LIKE '%x.lender_movement_id%' OR v_src NOT LIKE '%licence_dayoff_revoked_movements%' THEN v_bad := v_bad || 'licence_dayoff_return_grant does not read the evidence; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_dayoff_chain_proof';
  IF v_src NOT LIKE '%licence_dayoff_released_lenders%' OR v_src NOT LIKE '%x.predecessor_start_date%' OR v_src NOT LIKE '%txid_current()%' OR v_src NOT LIKE '%licence_dayoff_revoked_movements%' THEN v_bad := v_bad || 'licence_dayoff_chain_proof does not read the evidence; '; END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'dayoff_release_evidence postcondition failed: %', v_bad;
  END IF;
END
$post_dayoff_release_evidence$;
