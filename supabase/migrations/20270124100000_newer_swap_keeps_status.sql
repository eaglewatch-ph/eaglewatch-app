-- Undoing an OLDER day-off request keeps the status of a NEWER swap that still runs today, with or without a consecutive day-off (#2964), and a movement a request MADE is recorded when the
-- request creates it, so an undo or cancel that keeps the movement never turns it into a standalone swap (#3115).
--
-- BEFORE: gm_dayoff_restore_target (20270117100800, #2795) answered 'swap_day_off' for a newer live swap only INSIDE the "another approved, materialized consecutive request covers
-- today" EXISTS, which gated both answers. A guard with an older swap (Monday) and a newer still-approved swap (Tuesday) and NO consecutive request: cancelling or un-approving the
-- Monday swap got NULL from the helper, so the wrapper took the on-duty path and ended Tuesday's day-off while Tuesday's swap stayed approved and applied. The helper also joined only a
-- swap_day_off request being undone, so undoing an older CONSECUTIVE day-off while a newer swap runs today had the same result (owner decision 2026-12-05: the same fix covers it).
-- A movement no request links was read as a standalone swap, but an undo or a cancel can KEEP its movement (an AWOL case or an arrival escalation still points at it, gm_revert_request_restoring_guard
-- absorbs the foreign_key_violation) and an undo to pending then clears the link: nothing said the movement was a request's, and rounds 4 to 6 guessed it from request dates, movement dates and audit-row
-- times, each guess with a hole.
-- NOW:
--  1. NEW table guard_request_materialized_movements (movement_id PK, request_id with NO foreign key, applied_seq, recorded_at): "this movement was made for request X". RLS on, no write privilege for any
--     client role; authenticated reads only movement_id and applied_seq (column grant) and only rows of movements it can already read; service_role reads all. The row follows its movement (ON DELETE / ON UPDATE
--     CASCADE: a deleted movement takes its row, a re-keyed movement carries it) and never depends on the request: deleting the request leaves it.
--  2. NEW trigger guard_request_postings_record_movement (AFTER INSERT OR UPDATE OF movement_id, request_id on guard_request_postings, SECURITY DEFINER): writes the record from the posting proof, which only
--     materialize_one_request (the single production writer, owner-only table) writes right after it INSERTs a fresh movement for the request. The undo and the restore RPC write nothing. Later deletion of the
--     posting row (invalidation on undo / cancel / link change) does not touch the record: that is the point.
--  3. BACKFILL from the current posting rows only (a posting row exists only while its approved request still links the movement it created and that movement stayed applied, so each row is a proven pair);
--     nothing else is back-filled (a current link is not proof) and no date or audit guess is reintroduced. What stays uncovered is counted after the apply.
--  4. gm_dayoff_restore_target (one function replaced, same signature, STABLE, SECURITY INVOKER, same search_path):
--     a. the request being undone may be a swap_day_off or a consecutive_day_off of the guard;
--     b. the newer-owner test (a newer approved, materialized swap request that started today or later, or another live swap movement that runs today, the request's own movement excluded) is a WHEN of its own
--        and no longer needs a covering consecutive request: 'swap_day_off', the wrapper's status write is then a no-op;
--     c. a movement owns the status when (i) a still-approved swap request holds it, whichever was applied first (R4-B1), or (ii) no approved request holds it, it carries no record or its record shows an
--        application other than its current one (it was applied AGAIN on its own, e.g. a Deployment editor returned it to pending review and acknowledged it again; a kept cancel leaves the link, so this also
--        covers a linked, not-approved movement), AND it was applied after the undone request's own movement in the order gm_commit_revert_checked uses: applied_seq when both carry it, the stamped one when
--        exactly one does (#2703), the audit apply time, reviewed_at, created_at and id only between two unstamped ones. A movement made for a request that still carries that application never owns it,
--        whoever let go of the link. The helper no longer reads guard_request_audit, request dates or the movement's as-filed dates;
--     d. else, as before, 'consecutive_day_off' when ANOTHER approved, materialized consecutive request covers today (start_date .. start_date + 1, PHT); else NULL: the undo goes on duty exactly as before.
--     Precedence is unchanged (R1-B1: the newer swap wins over a covering consecutive request). NOT replaced: gm_revert_request_restoring_guard (#3122), gm_restore_guard_after_request_revert,
--     licence_grant_reversal_request: both callers read the answer as before (non-NULL = no return to duty, so an expired licence cannot refuse the undo and nothing is granted).
-- Vacation_leave and transfer undo are out of scope (#3116).
--
-- KNOWN LIMITS (owner 2026-12-08, accepted): (a) a still-approved request DELETED by a Deployment editor (API / SQL only, no screen offers it) leaves its live movement unlinked with a matching record, so that
-- movement stops counting as the guard's swap; refusing such deletes is #3254. (b) A request-made movement re-assigned to another guard by hand never becomes that guard's standalone swap. (c) An editor pointing an
-- approved request's link at another movement makes that movement the request's (link semantics unchanged). (d) Dynamic SQL that writes guard_request_postings is beyond the text check of section 0 and of the pgTAP
-- test that repeats it. (R5-B3, a return to duty between two swaps, stays #3211.)
--
-- LIVE ORDER. Database objects only, no application dependency. Claude applies the merged bytes after the owner's merge (owner 2026-12-03; never supabase db push). Afterwards, read-only: (a) md5(prosrc) of the helper
-- and of the trigger function equal the md5 values in sections 0 / 6 below; trigger enabled ('O'); the table's ACL, RLS on, the one policy; has_column_privilege('authenticated', <table>, 'movement_id' / 'applied_seq',
-- 'SELECT') true, 'request_id' false, has_table_privilege('authenticated', <table>, 'INSERT') false (has_table_privilege SELECT is FALSE with a column-only grant: not a failed apply); (b) counts only, no repair
-- unless asked: guards put on duty by the old bug; posting rows without a record (expected 0); unlinked swap movements with no record (upper bound, subset referenced by awol_cases.closing_movement_id or
-- arrival_discipline_escalation_dates.movement_id); linked swap movements with no record by request status (upper bound). Of those, the exposed ones are swap movements with no record in
-- guard_request_materialized_movements whose effective_date is ON OR AFTER the apply day (PHT, licence_posting_today()): an unrecorded pre-migration movement can own the status on any day it is
-- effective (the helper's standalone arm checks only that it is effective on the undo day, not when it was dated), and a start-date edit deletes the posting and nothing re-mints it. Those effective on
-- the apply day are hand-checked after the apply; future-dated ones are listed and hand-checked on their own effective date. No backfill (it would be a guess).
--
-- BACKOUT (separate owner scripts, one transaction each, md5-guarded; kept beside the plan notes, not in the repo):
--   READER ROLLBACK (the only backout offered once the table holds rows): assert the helper is this file's body, CREATE OR REPLACE the 20270117100800 helper body AND its COMMENT verbatim, assert md5
--   1a3e01790770a7fd22eb9cf8ebe1f5d9. The table, trigger, policy and grants stay, so capture continues and a re-apply finds the evidence intact (section 0 accepts the restored body).
--   FULL TEARDOWN (TEST DATABASES ONLY: on live the table is never empty after the backfill): LOCK TABLE guard_request_postings, guard_request_materialized_movements IN SHARE ROW EXCLUSIVE MODE first, raise unless
--   the record table is empty (it cannot be rebuilt once it holds rows: run the reader rollback), restore the 20270117100800 helper body AND COMMENT and assert the md5 (the helper must never be left reading a
--   dropped table), then DROP TRIGGER, DROP FUNCTION, DROP TABLE (the policy goes with it).
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the helper is exactly the body this migration was written against (or the body this file writes:
-- a re-run), both callers still call it the way this file relies on, and the record's trust premise holds.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define and reads catalogs; it names no production row and holds on a from-zero replay.
DO $guard_newer_swap_keeps_status$
DECLARE
  v_md5 text;
  v_src text;
  v_bad text := '';
  v_mat oid;
BEGIN
  -- the helper: exactly one, 20270117100800's body (md5 of the text between the $function$ quotes, what pg_proc.prosrc holds) or this file's (a re-run)
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_dayoff_restore_target') <> 1
     OR to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)') IS NULL THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: gm_dayoff_restore_target is missing or overloaded (nothing changed)';
  END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)');
  IF v_md5 NOT IN ('1a3e01790770a7fd22eb9cf8ebe1f5d9', '19ef86d806a1bf2dc1579d50fb06f187') THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: gm_dayoff_restore_target is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
  -- the two callers are owned by other changes: not md5-pinned (a pin on another PR's function would make this one unmergeable whenever it moves), only checked to still ask the helper the way this file relies on
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard') <> 1
     OR to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)') IS NULL THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: gm_revert_request_restoring_guard is missing, overloaded or not the 10-argument form (nothing changed)';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
  IF v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given)%' THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: gm_revert_request_restoring_guard no longer calls the helper (nothing changed)';
  END IF;
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'licence_grant_reversal_request') <> 1 THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: licence_grant_reversal_request is missing or overloaded (nothing changed)';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_grant_reversal_request';
  IF v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given) IS NOT NULL%' THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: licence_grant_reversal_request no longer asks the helper (nothing changed)';
  END IF;

  -- the record's trust premise: materialize_one_request is the ONLY function that writes guard_request_postings, right after it INSERTs a fresh movement for the request
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'materialize_one_request') <> 1
     OR to_regprocedure('public.materialize_one_request(uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: materialize_one_request is missing or overloaded (nothing changed)';
  END IF;
  v_mat := to_regprocedure('public.materialize_one_request(uuid,text)');
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = v_mat;
  IF v_src NOT LIKE '%RETURNING id INTO v_movement_id%' OR v_src NOT LIKE '%INSERT INTO public.guard_request_postings (request_id, movement_id%' THEN
    v_bad := v_bad || 'materialize_one_request no longer inserts the movement and its posting row the way the record relies on; ';
  END IF;
  -- no OTHER function in any schema but the system ones writes the table (lower-case, unqualified, quoted and MERGE writers included; dynamic SQL stays out of reach). \y is the Postgres word boundary.
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(temp|toast)' AND p.oid <> v_mat
                AND p.prosrc ~* '(insert\s+into|update|merge\s+into|copy)\s+("?public"?\s*\.\s*)?"?guard_request_postings"?\y') THEN
    v_bad := v_bad || 'another function writes guard_request_postings; ';
  END IF;
  IF to_regclass('public.guard_request_postings') IS NULL THEN
    v_bad := v_bad || 'guard_request_postings is missing; ';
  ELSE
    IF (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.guard_request_postings'::regclass) <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
      v_bad := v_bad || 'guard_request_postings is not owned by the migration role; ';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisprimary AND i.indnatts = 1 AND a.attnum = i.indkey[0]
                    WHERE a.attrelid = 'public.guard_request_postings'::regclass AND a.attname = 'request_id' AND a.atttypid = 'uuid'::regtype) THEN
      v_bad := v_bad || 'guard_request_postings.request_id is not its uuid primary key; ';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.guard_request_postings'::regclass AND a.attname = 'movement_id' AND a.atttypid = 'uuid'::regtype AND a.attnotnull AND NOT a.attisdropped) THEN
      v_bad := v_bad || 'guard_request_postings.movement_id is not uuid NOT NULL; ';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r(role_name), unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) pv(priv)
                WHERE has_table_privilege(r.role_name, 'public.guard_request_postings', pv.priv))
       OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                   WHERE c.oid = 'public.guard_request_postings'::regclass AND a.grantee = 0 AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')) THEN
      v_bad := v_bad || 'a client role (or PUBLIC) can write guard_request_postings; ';
    END IF;
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'newer_swap_keeps_status: the trust premise of the record does not hold (nothing changed): %', v_bad;
  END IF;
END
$guard_newer_swap_keeps_status$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the record: this movement was made for request X (written only by the trigger below, from the posting proof)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.guard_request_materialized_movements (
  movement_id uuid        PRIMARY KEY REFERENCES public.guard_movement_reports (id) ON DELETE CASCADE ON UPDATE CASCADE,
  request_id  uuid        NOT NULL,   -- no foreign key on purpose: deleting the request must not erase the fact that its kept movement was made for it
  applied_seq bigint,                 -- the movement's applied_seq when the materializer posted it (its application); NULL = an unstamped (legacy) application
  recorded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.guard_request_materialized_movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.guard_request_materialized_movements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT (movement_id, applied_seq) ON public.guard_request_materialized_movements TO authenticated;   -- never request_id / recorded_at: a movement reader must not learn which request made it
GRANT SELECT ON public.guard_request_materialized_movements TO service_role;
DO $drop_grmm_pol$
BEGIN
  DROP POLICY IF EXISTS "grmm: read with the movement" ON public.guard_request_materialized_movements;
END
$drop_grmm_pol$;
CREATE POLICY "grmm: read with the movement" ON public.guard_request_materialized_movements
  AS PERMISSIVE FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.guard_movement_reports m WHERE m.id = guard_request_materialized_movements.movement_id));
COMMENT ON TABLE public.guard_request_materialized_movements IS 'Which request a swap or day-off movement was MADE for (#3115): written by the trigger on guard_request_postings when the materializer posts the movement, kept when an undo or cancel keeps the movement, gone with the movement (cascade). request_id has no foreign key on purpose. authenticated reads movement_id and applied_seq of movements it can already read; no client role writes.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the writer: a trigger on the owner-only posting table (its only production writer is materialize_one_request)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_request_postings_record_movement()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  INSERT INTO public.guard_request_materialized_movements (movement_id, request_id, applied_seq)
  SELECT m.id, NEW.request_id, m.applied_seq
  FROM public.guard_movement_reports m WHERE m.id = NEW.movement_id
  ON CONFLICT (movement_id) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_request_postings_record_movement() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.guard_request_postings_record_movement() IS 'AFTER INSERT OR UPDATE OF movement_id, request_id trigger of guard_request_postings (#3115): records which request the posted movement was made for (applied_seq = the movement''s application now). SECURITY DEFINER, search_path pinned, EXECUTE for nobody. The posting row''s later deletion does not touch the record.';
DO $drop_grp_trg$
BEGIN
  DROP TRIGGER IF EXISTS guard_request_postings_record_movement ON public.guard_request_postings;
END
$drop_grp_trg$;
CREATE TRIGGER guard_request_postings_record_movement
  AFTER INSERT OR UPDATE OF movement_id, request_id ON public.guard_request_postings
  FOR EACH ROW EXECUTE FUNCTION public.guard_request_postings_record_movement();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. backfill from the trusted proof only (a posting row = an approved request that still links the movement it created, the movement still applied)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: copies the posting rows that exist; a from-zero replay has none, so nothing is copied.
INSERT INTO public.guard_request_materialized_movements (movement_id, request_id, applied_seq, recorded_at)
SELECT m.id, p.request_id, m.applied_seq, p.posted_at
FROM public.guard_request_postings p
JOIN public.guard_movement_reports m ON m.id = p.movement_id
ON CONFLICT (movement_id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. gm_dayoff_restore_target: the standalone-swap arm reads the record (INVOKER, so the caller's RLS applies to every read)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- One row at most: the guard's own row (status swap_day_off or consecutive_day_off now, the store the caller names, if any, equal to it) and the swap or consecutive request being reverted. First WHEN: the
-- guard is on swap_day_off and a NEWER live swap owns that status: a swap request of the guard, approved, materialized, movement live, (start_date, id) later than the request being undone and start_date today or
-- later; or another live swap movement of the guard that runs today (effective_date <= today AND > yesterday, the nightly #2663 skip's own bound; a swap that ended yesterday owns nothing, R3-B1; one effective the
-- SAME day counts too, R1-B2) that is (a) held by a still-approved swap request (R4-B1), or (b) not held by an approved request, not a movement a request made that still carries that application (record
-- guard_request_materialized_movements; a movement applied again on its own since is judged as standalone) AND applied after the request's own movement (applied_seq when both carry it, the stamped one
-- when exactly one does, #2703; apply event, reviewed_at, created_at and id only between two unstamped ones). The request's own movement never counts (R1-B4). Second WHEN: ANOTHER approved, materialized
-- consecutive request covers the PHT day as the nightly return reads it (start_date .. start_date + 1; a cancelled one is not 'approved', one that ended yesterday does not cover today, one whose movement was
-- cancelled or never applied did not put the guard on leave). Neither: NULL.
CREATE OR REPLACE FUNCTION public.gm_dayoff_restore_target(p_guard_id uuid, p_request_id uuid, p_restore_det uuid, p_restore_det_given boolean)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN e.status = 'swap_day_off' AND (EXISTS (
                SELECT 1
                FROM   public.guard_requests n
                JOIN   public.guard_movement_reports nmv ON nmv.id = n.materialized_movement_id
                WHERE  n.subject_guard_id = e.id AND n.request_type = 'swap_day_off' AND n.status = 'approved'
                AND    (n.start_date, n.id) > (s.start_date, s.id)
                AND    n.start_date >= public.licence_posting_today()
                AND    nmv.guard_id = e.id AND nmv.applied_to_status AND nmv.review_status NOT IN ('cancelled', 'withdrawn'))
              OR  EXISTS (
                SELECT 1
                FROM   public.guard_movement_reports smv
                WHERE  smv.guard_id = e.id AND smv.movement_type = 'swap_day_off'
                AND    smv.applied_to_status AND smv.review_status NOT IN ('cancelled', 'withdrawn') AND smv.duplicate_of IS NULL
                AND    smv.id IS DISTINCT FROM s.materialized_movement_id
                AND    smv.effective_date <= public.licence_posting_today() AND smv.effective_date > public.licence_posting_today() - 1
                AND    (EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id AND o.status = 'approved')
                        OR ((NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id)
                             -- a movement still linked to a request that is not approved (a kept cancel keeps the link) but applied AGAIN since it was made is an independent application too
                             OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS DISTINCT FROM smv.applied_seq))
                            -- made for a request and still carrying that application: never a standalone swap, whoever let go of it
                            AND NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS NOT DISTINCT FROM smv.applied_seq)
                            AND (NOT EXISTS (SELECT 1 FROM public.guard_movement_reports om WHERE om.id = s.materialized_movement_id)
                        OR EXISTS (
                          SELECT 1
                          FROM   public.guard_movement_reports om
                          CROSS JOIN LATERAL (
                            SELECT COALESCE((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                                              WHERE au.movement_id = om.id
                                                AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                                     OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                                            om.reviewed_at, om.created_at) AS t) oa
                          CROSS JOIN LATERAL (
                            SELECT COALESCE((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                                              WHERE au.movement_id = smv.id
                                                AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                                     OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                                            smv.reviewed_at, smv.created_at) AS t) sa
                          WHERE  om.id = s.materialized_movement_id
                          AND    (CASE WHEN smv.applied_seq IS NOT NULL AND om.applied_seq IS NOT NULL THEN smv.applied_seq > om.applied_seq
                                       WHEN smv.applied_seq IS NOT NULL OR om.applied_seq IS NOT NULL THEN smv.applied_seq IS NOT NULL   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
                                       ELSE sa.t > oa.t OR (sa.t = oa.t AND (smv.created_at > om.created_at OR (smv.created_at = om.created_at AND smv.id > om.id))) END)))))))
              THEN 'swap_day_off'
              WHEN EXISTS (
                SELECT 1
                FROM   public.guard_requests c
                JOIN   public.guard_movement_reports mv ON mv.id = c.materialized_movement_id
                WHERE  c.subject_guard_id = e.id AND c.id <> s.id
                AND    c.request_type = 'consecutive_day_off' AND c.status = 'approved'
                AND    c.start_date <= public.licence_posting_today()
                AND    c.start_date + 1 >= public.licence_posting_today()
                AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn'))
              THEN 'consecutive_day_off'
         END
  FROM   public.employees e
  JOIN   public.guard_requests s ON s.id = p_request_id AND s.subject_guard_id = e.id AND s.request_type IN ('swap_day_off', 'consecutive_day_off')
  WHERE  e.id = p_guard_id
  AND    e.status IN ('swap_day_off', 'consecutive_day_off')
  AND    (NOT COALESCE(p_restore_det_given, false) OR p_restore_det IS NOT DISTINCT FROM e.detachment_id);
$function$;

-- CREATE OR REPLACE keeps the owner and the ACL; restated so a drifted ACL is repaired (PUBLIC / anon never)
REVOKE ALL ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) IS 'Where the undo of a swap or consecutive day-off sends the guard (#2795, #2964, #3115): swap_day_off when the guard is on swap_day_off and a newer approved, materialized swap request or another swap movement that runs today owns the status (left alone; no consecutive request needed): a movement owns it when a still-approved swap request holds it, or when no approved request holds it, it was not made for a request (guard_request_materialized_movements) or was applied again on its own since, and it was applied after the undone request''s own movement (applied_seq; a stamped one is newer than an unstamped one, #2703; audit time only between two unstamped ones); else consecutive_day_off when another consecutive_day_off request of the guard is approved, materialized (movement applied, not cancelled / withdrawn) and covers today (PHT, start_date .. start_date + 1, as the nightly return); else NULL (the undo goes on duty as before). The guard must be on swap_day_off or consecutive_day_off and the caller must name no other store than the guard''s own. SECURITY INVOKER, STABLE: read by gm_revert_request_restoring_guard and licence_grant_reversal_request.';

-- ---- 6. postcondition: the effect, or everything rolls back -----------------------------------------------------------------------
-- replay-ok: asserts the catalog state this file just wrote (functions, trigger, table, grants) and that every posting row has its record; a from-zero replay has no posting rows, so the last check is vacuous there.
DO $post_newer_swap_keeps_status$
DECLARE
  v_bad text := '';
  v_src text;
  v_owner int;
  v_cons int;
  v_me oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r record;
BEGIN
  -- the helper
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_dayoff_restore_target') <> 1 THEN
    v_bad := v_bad || 'gm_dayoff_restore_target is missing or overloaded; ';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.provolatile, p.proowner, p.proacl, p.proconfig, p.oid::regprocedure::text AS sig INTO r
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_dayoff_restore_target';
    v_src := r.prosrc;
    IF md5(v_src) <> '19ef86d806a1bf2dc1579d50fb06f187' THEN v_bad := v_bad || 'the helper is not the body of this file; '; END IF;
    -- the owner test (first WHEN, the swap answer) comes BEFORE the covering-consecutive WHEN, and the outer EXISTS gate is gone
    v_owner := strpos(v_src, 'THEN ''swap_day_off''');
    v_cons := strpos(v_src, 'WHEN EXISTS');
    IF v_owner = 0 OR v_cons = 0 OR v_owner > v_cons THEN v_bad := v_bad || 'the owner test no longer comes before the consecutive WHEN; '; END IF;
    IF v_src NOT LIKE '%s.request_type IN (''swap_day_off'', ''consecutive_day_off'')%' THEN v_bad := v_bad || 'the helper no longer accepts both request types; '; END IF;
    IF v_src NOT LIKE '%guard_request_materialized_movements%' THEN v_bad := v_bad || 'the helper does not read the record; '; END IF;
    IF v_src NOT LIKE '%WHEN smv.applied_seq IS NOT NULL OR om.applied_seq IS NOT NULL THEN smv.applied_seq IS NOT NULL%' THEN v_bad := v_bad || 'the helper lost the #2703 comparator arm; '; END IF;
    IF v_src LIKE '%guard_request_audit%' THEN v_bad := v_bad || 'the helper still reads guard_request_audit; '; END IF;
    IF r.prosecdef OR r.provolatile <> 's' THEN v_bad := v_bad || 'the helper is not STABLE SECURITY INVOKER; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || 'the helper lost its search_path; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || 'the helper is executable by PUBLIC or anon; ';
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      v_bad := v_bad || 'the helper lost its authenticated / service_role EXECUTE; ';
    END IF;
  END IF;
  -- both callers still call the helper
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
  IF v_src IS NULL OR v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given)%' THEN v_bad := v_bad || 'gm_revert_request_restoring_guard no longer calls the helper; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_grant_reversal_request';
  IF v_src IS NULL OR v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given) IS NOT NULL%' THEN v_bad := v_bad || 'licence_grant_reversal_request no longer asks the helper; '; END IF;

  -- the table: owner, columns, constraints, RLS, the one policy, the privileges
  IF (SELECT c.relowner FROM pg_class c WHERE c.oid = 'public.guard_request_materialized_movements'::regclass) <> v_me THEN v_bad := v_bad || 'the record table is not owned by the migration role; '; END IF;
  IF (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ',' ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid = 'public.guard_request_materialized_movements'::regclass AND a.attnum > 0 AND NOT a.attisdropped)
     IS DISTINCT FROM 'movement_id:uuid:true,request_id:uuid:true,applied_seq:bigint:false,recorded_at:timestamp with time zone:true' THEN
    v_bad := v_bad || 'the record table does not have exactly the four expected columns; ';
  END IF;
  -- contype IN ('p','f') only: Postgres 18 catalogues NOT NULL as constraints; the repo runs 17
  IF (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = 'public.guard_request_materialized_movements'::regclass AND c.contype IN ('p', 'f')) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.guard_request_materialized_movements'::regclass AND c.contype = 'p'
                      AND (SELECT array_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = ARRAY['movement_id']::name[])
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.guard_request_materialized_movements'::regclass AND c.contype = 'f'
                      AND c.confrelid = 'public.guard_movement_reports'::regclass AND c.confdeltype = 'c' AND c.confupdtype = 'c'
                      AND (SELECT array_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) = ARRAY['movement_id']::name[]
                      AND (SELECT array_agg(a.attname) FROM pg_attribute a WHERE a.attrelid = c.confrelid AND a.attnum = ANY (c.confkey)) = ARRAY['id']::name[]) THEN
    v_bad := v_bad || 'the record table constraints are not exactly the primary key and the cascading movement foreign key; ';
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.guard_request_materialized_movements'::regclass) THEN v_bad := v_bad || 'RLS is off on the record table; '; END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'guard_request_materialized_movements') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'guard_request_materialized_movements' AND p.policyname = 'grmm: read with the movement'
                      AND p.permissive = 'PERMISSIVE' AND p.cmd = 'SELECT' AND p.roles = '{authenticated}' AND p.qual LIKE '%guard_movement_reports%') THEN
    v_bad := v_bad || 'the record table does not carry exactly the one named read policy; ';
  END IF;
  -- PUBLIC and anon hold nothing; service_role holds SELECT and nothing else; authenticated holds no table-level privilege and column SELECT on exactly movement_id and applied_seq
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
              WHERE c.oid = 'public.guard_request_materialized_movements'::regclass
                AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))
                     OR (a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'service_role') AND a.privilege_type <> 'SELECT'))) THEN
    v_bad := v_bad || 'the record table grants more than SELECT to service_role, or anything to PUBLIC / anon / authenticated at table level; ';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.guard_request_materialized_movements', 'SELECT') THEN v_bad := v_bad || 'service_role lost SELECT on the record table; '; END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) pv(priv),
                           unnest(ARRAY['anon', 'authenticated', 'service_role']) rl(role_name)
              WHERE has_table_privilege(rl.role_name, 'public.guard_request_materialized_movements', pv.priv)) THEN
    v_bad := v_bad || 'a client role holds a write-class privilege on the record table; ';
  END IF;
  IF NOT has_column_privilege('authenticated', 'public.guard_request_materialized_movements', 'movement_id', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.guard_request_materialized_movements', 'applied_seq', 'SELECT')
     OR has_column_privilege('authenticated', 'public.guard_request_materialized_movements', 'request_id', 'SELECT')
     OR has_column_privilege('authenticated', 'public.guard_request_materialized_movements', 'recorded_at', 'SELECT')
     OR EXISTS (SELECT 1 FROM pg_attribute a, aclexplode(a.attacl) x
                 WHERE a.attrelid = 'public.guard_request_materialized_movements'::regclass AND x.grantee <> (SELECT oid FROM pg_roles WHERE rolname = 'authenticated') AND x.grantee <> v_me)
     OR EXISTS (SELECT 1 FROM pg_attribute a, aclexplode(a.attacl) x
                 WHERE a.attrelid = 'public.guard_request_materialized_movements'::regclass AND x.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'authenticated') AND x.privilege_type <> 'SELECT') THEN
    v_bad := v_bad || 'the column grants of authenticated are not exactly SELECT on movement_id and applied_seq; ';
  END IF;

  -- the trigger function
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_request_postings_record_movement') <> 1 THEN
    v_bad := v_bad || 'guard_request_postings_record_movement is missing or overloaded; ';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proowner, p.proacl, p.proconfig, p.oid::regprocedure::text AS sig INTO r
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'guard_request_postings_record_movement';
    IF md5(r.prosrc) <> '5d7d4abc22fff512c696511aa655ee42' THEN v_bad := v_bad || 'the trigger function is not the body of this file; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || 'the trigger function is not SECURITY DEFINER; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || 'the trigger function is not owned by the migration role; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || 'the trigger function has no search_path; '; END IF;
    IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) rl(role_name) WHERE has_function_privilege(rl.role_name, r.sig, 'EXECUTE'))
       OR EXISTS (SELECT 1 FROM aclexplode(coalesce(r.proacl, acldefault('f', r.proowner))) a WHERE a.grantee = 0) THEN
      v_bad := v_bad || 'the trigger function is executable by PUBLIC, anon, authenticated or service_role; ';
    END IF;
  END IF;
  -- the trigger: exactly one, enabled, row-level AFTER INSERT OR UPDATE (tgtype 21 = ROW 1 + INSERT 4 + UPDATE 16), OF exactly {movement_id, request_id} (compared as a set), no WHEN
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_request_postings'::regclass AND t.tgname = 'guard_request_postings_record_movement') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t
                     WHERE t.tgrelid = 'public.guard_request_postings'::regclass AND t.tgname = 'guard_request_postings_record_movement' AND NOT t.tgisinternal AND t.tgenabled = 'O'
                       AND t.tgfoid = to_regprocedure('public.guard_request_postings_record_movement()') AND t.tgtype = 21 AND t.tgqual IS NULL
                       AND (SELECT array_agg(a.attname ORDER BY a.attname) FROM unnest(t.tgattr::int2[]) u(n) JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = u.n) = ARRAY['movement_id', 'request_id']::name[]) THEN
    v_bad := v_bad || 'the record trigger is not exactly the enabled AFTER INSERT OR UPDATE OF movement_id, request_id row trigger; ';
  END IF;
  -- every posting row whose movement exists has its record with the SAME movement and request (the backfill and the trigger agree)
  IF EXISTS (SELECT 1 FROM public.guard_request_postings p JOIN public.guard_movement_reports m ON m.id = p.movement_id
              WHERE NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = p.movement_id AND k.request_id = p.request_id)) THEN
    v_bad := v_bad || 'a posting row has no matching record; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'newer_swap_keeps_status postcondition failed: %', v_bad;
  END IF;
END
$post_newer_swap_keeps_status$;
