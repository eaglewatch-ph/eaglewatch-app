-- #2971 + #2972: a table-level guard on the assignment order a completed back-to-duty request points at, and on the link itself.
--
-- WHAT WAS OPEN. A completed request (movement_type request_back_to_duty, review_status back_to_duty) points at the assignment order that closed it through
-- guard_movement_reports.resulting_movement_id (REFERENCES guard_movement_reports(id) ON DELETE SET NULL, partial index on the column; 20260531120000).
--   #2971: submitMovement files the order (committed), then in a LATER call links the request to it (lib/movements/submit.ts, gm_commit_transition step 1). An admin who is read-only on
--     Deployment can cancel the order in that gap: the app's pre-lookup sees no link, the RPC's R11-B1 check (a plain read before every lock) sees none either, and the completion then
--     links the request to a cancelled order. Nothing locked the order row between the two writes.
--   #2972: a direct write of a linked order by a session that is not a Deployment editor (the "gmv: admin update" policy admits every active admin-tier user and restricts only
--     back-to-duty ROWS, 20270115100300), e.g. clearing applied_to_status, cancelling or deleting it (the FK then drops the link silently).
-- The #2972 payload through gm_commit_transition is already refused on main by step 1c and the snapshot guard (20270117100800); this migration refuses it first, by name, and closes the
-- table-API and link-race routes those two do not reach.
--
-- WHAT THIS DOES. Two SECURITY INVOKER trigger functions and two triggers on guard_movement_reports. No table, policy, grant or existing function changes (so no policy snapshot
-- change, and nothing here conflicts with a replacement of gm_commit_transition by another open PR).
--   THE SYSTEM (T2 returns at once; T1 skips only the editor test, see R1-B3 below): current_user postgres or supabase_admin (migrations, owner SQL, SECURITY DEFINER functions, FK actions run as the table owner), or
--     service_role with no user sub and claims that are absent or say role service_role (cron, the sound-off sweep, IAS cleanup: PR A's rule, 20270117100900, restated for INVOKER).
--     Claims alone never make the system: SET ROLE authenticated plus a service_role claim is a session. A named service session (service_role + sub) is judged as that user.
--   THE EDITOR TEST: public.licence_can_override() = active + admin tier + Deployment edit for auth.uid() (licence_override_actor_ok, 20261227100000), the SQL twin of
--     requireSectionEdit('deployment'). Every app writer of these rows is a Deployment action, so no legitimate non-editor ever changes a linked order or request.
--   T2 guard_movement_reports_rbtd_order_guard, BEFORE UPDATE OR DELETE FOR EACH ROW, WHEN the old row is an assignment_order OR a completed linked request:
--     - assignment_order: when a completed request points at it (a plain indexed read) and the session is not the system and not an editor -> 42501. EVERY column and DELETE, not a column
--       list: a list is the blocklist that silently admits the next column.
--       R1-B1: that read uses the transaction snapshot under REPEATABLE READ, which can predate a just-committed link (completion only share-locks the order: no row version conflicts), so a non-editor
--       outside READ COMMITTED is refused (42501) on ANY assignment order, linked or not (storage_ref pattern, 20261019121900). Editors and the system are not asked.
--       R1-B5: the guard keys on the order's TYPE, so the type of an order a completed request points at cannot change (22023, everybody but the system): a retype would otherwise drop both
--       guards, a read-only admin could delete the row and the FK's SET NULL would clear the link (#2972). Chosen over probing the link for every row: the trigger's WHEN stays narrow.
--     - completed linked request (review_status back_to_duty, resulting_movement_id not null): the same refusal (42501) with no EXISTS. It is the trigger twin of the two RESTRICTIVE request
--       policies for a session that skips RLS (a named service session): without it that session could clear the link first, then change the order (the EXISTS above would find nothing).
--       The FK's ON DELETE SET NULL runs as the table owner (the system), so deleting an order as an editor still works.
--   T1 guard_movement_reports_rbtd_link_guard, BEFORE INSERT OR UPDATE OF review_status, resulting_movement_id, movement_type, guard_id FOR EACH ROW, WHEN the new row is a completed
--     linked request: a request that names itself (resulting_movement_id = id, an order retyped in place: the lookup reads the OLD row) -> 22023 (as gm_commit_transition); not the system and not
--     an editor -> 42501; else the order is read FOR SHARE and must be an APPLIED assignment_order of the SAME guard that is not cancelled / withdrawn (22023, the snapshot guard's code), else the
--     write is refused. R1-B2: applied, because an undo of the order back to pending between filing and linking clears applied_to_status without cancelling it. An UPDATE that changes none of
--     those four columns returns early (UPDATE OF fires on the column list, not on a change), so a repair of an already-linked row that touches other columns is never judged.
--     R1-B3: the system skips only the editor test, not the lock and the order check: a service_role completion with no user sub could otherwise link to an order a concurrent cancel is changing.
--     No writer known today completes a link as the system; a migration or owner repair that CREATES or CHANGES a completed link to a dead order is now refused as anybody's would be.
--   LOCK ORDER (why #2971 closes). A completion holds the request row (its UPDATE) and then the order row FOR SHARE (T1). A cancel of the order locks the order row before its BEFORE
--     triggers run. (a) Cancel first: the completion's FOR SHARE waits, then reads the cancelled order and is refused (22023); the request stays approved_back_to_duty, nothing is half
--     written. (b) Link first: the non-editor's cancel waits on the share lock, then T2 reads the committed link in a fresh statement snapshot (the function is volatile) and refuses.
--     No deadlock for app flows: a cancel that carries `linked` found a COMMITTED link, so that request row is not held by a completion in flight.
--   RESIDUAL, stated. An editor-vs-editor cancel whose app lookup missed a just-committed link still leaves a completed request on a cancelled order. That equals the app's own accepted
--     state (status-transitions.ts: a completed request may keep pointing at a cancelled order when the guard has another open request, or the lookup fails) and both actors are
--     authorised; closing it needs gm_commit_transition replaced (owner decision 2026-12-05: not here). Existing rows in that state are left alone.
--   Not covered by design: a non-editor's change of an order NO completed request points at (that is the table-wide Deployment-edit policy's job, open PR #3050).
--
-- BACKOUT (owner script, ONE transaction; nothing else to restore: no data, policy or function changed):
--   BEGIN;
--   DROP TRIGGER guard_movement_reports_rbtd_link_guard ON public.guard_movement_reports;
--   DROP TRIGGER guard_movement_reports_rbtd_order_guard ON public.guard_movement_reports;
--   DROP FUNCTION public.guard_movement_reports_rbtd_link_guard();
--   DROP FUNCTION public.guard_movement_reports_rbtd_order_guard();
--   DO $backout_rbtd_guard$ BEGIN
--     IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN ('guard_movement_reports_rbtd_link_guard', 'guard_movement_reports_rbtd_order_guard') AND NOT tgisinternal)
--        OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('guard_movement_reports_rbtd_link_guard', 'guard_movement_reports_rbtd_order_guard')) THEN
--       RAISE EXCEPTION 'backout check failed: roll back and look';
--     END IF;
--   END $backout_rbtd_guard$;
--   COMMIT;
--
-- POST-APPLY CHECKS (read-only, supabase db query --read-only --remote): both triggers and functions exist and are enabled; md5(prosrc) equals this file's; has_function_privilege is false
-- for anon / authenticated / service_role; the trigger count on guard_movement_reports is as expected. Informational baseline: completed requests whose order is cancelled /
-- withdrawn / missing (this migration does not touch existing rows).
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, if a function or trigger of this name already exists, if either licence helper
-- is not the body this file was written against, or if the link column lost its ON DELETE SET NULL key or its partial index.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: catalog checks only (function bodies, constraints, indexes this repo's own migrations define); it names no production row and holds on a from-zero replay.
DO $guard_rbtd_link$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('guard_movement_reports_rbtd_link_guard', 'guard_movement_reports_rbtd_order_guard'))
     OR EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname IN ('guard_movement_reports_rbtd_link_guard', 'guard_movement_reports_rbtd_order_guard')) THEN
    RAISE EXCEPTION 'linked_order_table_guard: a function or trigger of this name already exists (nothing changed)';
  END IF;

  -- md5 of the text between the $$ quotes (what pg_proc.prosrc holds) of the helpers the editor test leans on: a changed rule must be re-read, not silently inherited
  FOR r IN SELECT * FROM (VALUES
    ('licence_can_override',      '3f71fe9cc31a9f0e7215564349611f67'),
    ('licence_override_actor_ok', '8d7b546864d8376f6085e1e23a98bcd8')
  ) AS t(fname, pinned_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'linked_order_table_guard: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 <> r.pinned_md5 THEN
      RAISE EXCEPTION 'linked_order_table_guard: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;

  -- the link column, its FK ON DELETE SET NULL (the action the order guard reasons about) and the partial index (the guard's EXISTS read)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
                  WHERE c.conrelid = 'public.guard_movement_reports'::regclass AND c.contype = 'f' AND c.confrelid = 'public.guard_movement_reports'::regclass
                    AND array_length(c.conkey, 1) = 1 AND a.attname = 'resulting_movement_id' AND c.confdeltype = 'n') THEN
    RAISE EXCEPTION 'linked_order_table_guard: guard_movement_reports.resulting_movement_id has no self-referencing foreign key ON DELETE SET NULL (nothing changed)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                  WHERE i.indrelid = 'public.guard_movement_reports'::regclass AND i.indpred IS NOT NULL AND i.indnkeyatts = 1 AND a.attname = 'resulting_movement_id') THEN
    RAISE EXCEPTION 'linked_order_table_guard: guard_movement_reports has no partial index on resulting_movement_id (nothing changed)';
  END IF;

  -- the trigger count now, read by the postcondition (a rename cannot hide another trigger)
  PERFORM set_config('linked_order_table_guard.triggers_before',
    (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND NOT t.tgisinternal)::text, true);
END
$guard_rbtd_link$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. T1 guard_movement_reports_rbtd_link_guard: completing a request against an order needs Deployment edit, and the order must be live and the guard's own
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.guard_movement_reports_rbtd_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_claims  text := nullif(current_setting('request.jwt.claims', true), '');
  v_system  boolean := current_user IN ('postgres', 'supabase_admin')
                       OR (current_user = 'service_role' AND (SELECT auth.uid()) IS NULL
                           AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role'));
  v_found   boolean;
  v_status  text;
  v_type    text;
  v_guard   uuid;
  v_applied boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- UPDATE OF fires on the column list, not on a change: a write that leaves all four columns as they were adds no link
    IF NEW.review_status IS NOT DISTINCT FROM OLD.review_status AND NEW.resulting_movement_id IS NOT DISTINCT FROM OLD.resulting_movement_id
       AND NEW.movement_type IS NOT DISTINCT FROM OLD.movement_type AND NEW.guard_id IS NOT DISTINCT FROM OLD.guard_id THEN
      RETURN NEW;
    END IF;
  END IF;

  -- the retype route: this is a BEFORE UPDATE trigger, so the lookup below reads the row's OLD version (an assignment order) and would accept the row itself as its own order
  IF NEW.resulting_movement_id = NEW.id THEN
    RAISE EXCEPTION 'guard_movement_reports: a completed back-to-duty request cannot point at itself' USING ERRCODE = '22023';
  END IF;

  -- the system is exempt from the EDITOR test only (42501): its completion still takes the lock and meets the order check below, so no writer can link to a dead order
  IF NOT v_system AND NOT public.licence_can_override() THEN
    RAISE EXCEPTION 'guard_movement_reports: completing a back-to-duty request against an assignment order needs Deployment edit access' USING ERRCODE = '42501';
  END IF;

  -- the order row is locked FOR SHARE: a concurrent cancel (which locks the order row before its triggers run) either committed first and is read here, or waits for this transaction
  SELECT true, o.review_status, o.movement_type, o.guard_id, o.applied_to_status INTO v_found, v_status, v_type, v_guard, v_applied
    FROM public.guard_movement_reports o WHERE o.id = NEW.resulting_movement_id FOR SHARE;
  IF NOT COALESCE(v_found, false) THEN
    -- the FK guarantees the order existed when the link was written: not visible to this session (row-level security), or deleted by a concurrent transaction
    RAISE EXCEPTION 'guard_movement_reports: the assignment order a completed back-to-duty request points at cannot be read by this session (hidden by row-level security, or deleted meanwhile)' USING ERRCODE = '42501';
  END IF;
  -- applied_to_status: gm_file_movement files a live order applied; an undo of the order (back to pending) clears it, and that undo is not a cancel
  IF v_type IS DISTINCT FROM 'assignment_order' OR v_guard IS DISTINCT FROM NEW.guard_id OR v_status IN ('cancelled', 'withdrawn') OR v_applied IS NOT TRUE THEN
    RAISE EXCEPTION 'guard_movement_reports: a completed back-to-duty request must point at a live, applied assignment order of the same guard' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_rbtd_link_guard() FROM PUBLIC, anon, authenticated, service_role;   -- trigger-only: no EXECUTE for anybody (the firing needs none)
COMMENT ON FUNCTION public.guard_movement_reports_rbtd_link_guard() IS 'BEFORE INSERT OR UPDATE OF (review_status, resulting_movement_id, movement_type, guard_id) guard on guard_movement_reports, WHEN the new row is a completed back-to-duty request with a link (#2971): the request cannot point at itself (22023); outside the system, completing / re-pointing the link needs Deployment edit (licence_can_override, 42501); for everybody including the system, when the write creates or changes the link the order is read FOR SHARE and must be an applied assignment_order of the same guard that is not cancelled / withdrawn (22023). SECURITY INVOKER (current_user is the caller): the system skips only the editor test.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. T2 guard_movement_reports_rbtd_order_guard: a non-editor session cannot change or delete a linked order or a completed linked request
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.guard_movement_reports_rbtd_order_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_claims  text := nullif(current_setting('request.jwt.claims', true), '');
  v_system  boolean := current_user IN ('postgres', 'supabase_admin')
                       OR (current_user = 'service_role' AND (SELECT auth.uid()) IS NULL
                           AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role'));
BEGIN
  IF NOT v_system THEN
    IF OLD.movement_type = 'assignment_order' THEN
      IF NOT public.licence_can_override() THEN
        -- the link read below uses the transaction snapshot under REPEATABLE READ / SERIALIZABLE, which can predate a link an editor just committed (completion only share-locks the
        -- order, so no row version conflicts): a non-editor must be on READ COMMITTED, as storage_ref (20261019121900)
        IF current_setting('transaction_isolation') <> 'read committed' THEN
          RAISE EXCEPTION 'guard_movement_reports: changing an assignment order needs a READ COMMITTED transaction unless the caller has Deployment edit access' USING ERRCODE = '42501';
        END IF;
        -- a plain indexed read, as R11-B1 in gm_commit_transition: a completed request that points at this order (a volatile function: a fresh snapshot after any lock wait)
        IF EXISTS (SELECT 1 FROM public.guard_movement_reports r
                    WHERE r.resulting_movement_id = OLD.id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
          RAISE EXCEPTION 'guard_movement_reports: changing an assignment order a completed back-to-duty request points at needs Deployment edit access' USING ERRCODE = '42501';
        END IF;
      ELSIF TG_OP = 'UPDATE' AND NEW.movement_type IS DISTINCT FROM OLD.movement_type THEN
        -- an editor's retype reads the link with the same transaction snapshot, which can predate a link another editor just committed (completion only share-locks the order,
        -- so no row version conflicts and no serialization failure fires): the retype needs READ COMMITTED too, checked before the read. Editor cancels and other updates are untouched.
        IF current_setting('transaction_isolation') <> 'read committed' THEN
          RAISE EXCEPTION 'guard_movement_reports: changing the type of an assignment order needs a READ COMMITTED transaction' USING ERRCODE = '42501';
        END IF;
        IF EXISTS (SELECT 1 FROM public.guard_movement_reports r
                    WHERE r.resulting_movement_id = OLD.id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
          -- this trigger and T1 key on the order TYPE: a retyped order would leave its completed request pointing at a row neither guard covers (a read-only admin could then
          -- delete it and the FK would clear the link). So the type of a linked order does not change; the system (a migration repair) may.
          RAISE EXCEPTION 'guard_movement_reports: the type of an assignment order a completed back-to-duty request points at cannot be changed' USING ERRCODE = '22023';
        END IF;
      END IF;
    ELSIF NOT public.licence_can_override() THEN
      -- the WHEN clause admits only a completed request with a link here: detaching it first would hide the order from the read above
      RAISE EXCEPTION 'guard_movement_reports: changing a completed back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_rbtd_order_guard() FROM PUBLIC, anon, authenticated, service_role;   -- trigger-only: no EXECUTE for anybody (the firing needs none)
COMMENT ON FUNCTION public.guard_movement_reports_rbtd_order_guard() IS 'BEFORE UPDATE OR DELETE guard on guard_movement_reports, WHEN the old row is an assignment_order or a completed back-to-duty request with a link (#2971, #2972): outside the system, a session that is not a Deployment editor (licence_can_override) cannot change any column of, or delete, an assignment order a completed request points at (nor change one at all outside READ COMMITTED), nor change or delete that completed linked request (42501); nobody outside the system retypes a linked order (22023), and an editor retypes an assignment order only inside READ COMMITTED (42501). SECURITY INVOKER (current_user is the caller): migrations, definer functions, FK actions and the service key with no user pass.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. the triggers (idempotent, in a DO block so no top-level DROP)
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $trg_rbtd_guard$
BEGIN
  DROP TRIGGER IF EXISTS guard_movement_reports_rbtd_link_guard ON public.guard_movement_reports;
  CREATE TRIGGER guard_movement_reports_rbtd_link_guard
    BEFORE INSERT OR UPDATE OF review_status, resulting_movement_id, movement_type, guard_id ON public.guard_movement_reports
    FOR EACH ROW
    WHEN (NEW.movement_type = 'request_back_to_duty' AND NEW.review_status = 'back_to_duty' AND NEW.resulting_movement_id IS NOT NULL)
    EXECUTE FUNCTION public.guard_movement_reports_rbtd_link_guard();

  DROP TRIGGER IF EXISTS guard_movement_reports_rbtd_order_guard ON public.guard_movement_reports;
  CREATE TRIGGER guard_movement_reports_rbtd_order_guard
    BEFORE UPDATE OR DELETE ON public.guard_movement_reports
    FOR EACH ROW
    WHEN (OLD.movement_type = 'assignment_order'
          OR (OLD.movement_type = 'request_back_to_duty' AND OLD.review_status = 'back_to_duty' AND OLD.resulting_movement_id IS NOT NULL))
    EXECUTE FUNCTION public.guard_movement_reports_rbtd_order_guard();
END
$trg_rbtd_guard$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. postcondition (catalog only): the triggers and functions are as designed, and nothing else on the table changed
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: catalog checks only; it names no production row and holds on a from-zero replay.
DO $post_rbtd_guard$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- name, tgtype (ROW 1 + BEFORE 2 + INSERT 4 + DELETE 8 + UPDATE 16), a source fragment the body must contain
    ('guard_movement_reports_rbtd_link_guard',  23, 'FOR SHARE'),
    ('guard_movement_reports_rbtd_order_guard', 27, 'licence_can_override')
  ) AS t(fname, ttype, frag)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                    WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND NOT t.tgisinternal AND t.tgname = r.fname AND t.tgenabled = 'O'
                      AND t.tgtype = r.ttype AND t.tgqual IS NOT NULL AND p.pronamespace = 'public'::regnamespace AND p.proname = r.fname
                      AND NOT p.prosecdef AND position(r.frag IN p.prosrc) > 0 AND position('licence_can_override' IN p.prosrc) > 0
                      AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')) THEN
      RAISE EXCEPTION 'linked_order_table_guard postcondition: trigger / function % is not as designed (enabled BEFORE row trigger with a WHEN, SECURITY INVOKER, pinned search_path)', r.fname;
    END IF;
    IF has_function_privilege('anon', format('public.%I()', r.fname), 'EXECUTE') OR has_function_privilege('authenticated', format('public.%I()', r.fname), 'EXECUTE')
       OR has_function_privilege('service_role', format('public.%I()', r.fname), 'EXECUTE') OR has_function_privilege('public', format('public.%I()', r.fname), 'EXECUTE') THEN
      RAISE EXCEPTION 'linked_order_table_guard postcondition: % is executable by anon, authenticated, service_role or PUBLIC', r.fname;
    END IF;
  END LOOP;
  -- the count taken by section 0 (a transaction-local setting; absent when the file runs outside one transaction, then this check is skipped)
  IF nullif(current_setting('linked_order_table_guard.triggers_before', true), '') IS NOT NULL
     AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND NOT t.tgisinternal)
         <> current_setting('linked_order_table_guard.triggers_before')::int + 2 THEN
    RAISE EXCEPTION 'linked_order_table_guard postcondition: the trigger count on guard_movement_reports is not the count before plus two';
  END IF;
END
$post_rbtd_guard$;
