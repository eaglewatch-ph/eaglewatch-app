-- A Security Assistant newly added on a store's Supervisors tab joins the store group the SA already has (issue #3447).
--
-- BEFORE: adding SA Y to a store in another SA's group made the store a stray of that group (the renumber gives a stray its own NEW
-- number), and adding Y to a store with store_group NULL left it NULL. Y re-added to five stores one by one got five groups; the admin
-- fixed each by hand with Manpower "Assign group".
-- NOW: sync_detachment_supervisors (the ONLY Supervisors-tab save path; it DELETEs and re-INSERTs the roster) remembers the store's
-- Security Assistant employees BEFORE the delete and, after the insert, calls store_groups_join_new_sa(store, those ids). The helper
-- moves the store into Y's group G when
--   * the store's client has gapless_store_groups and the store is active (operational / single_post),
--   * store_group_sa_key(store) = an employee that was NOT one of the store's SAs before the save (a "newly added" SA; the D6 rule
--     decides who the store's SA is: a real 'sa' beats a promoted supervisor listed as Security Assistant), and
--   * Y's OTHER active stores of that client (same sa_key, store_group NOT NULL) sit in exactly ONE group G, and the store is not in G.
-- It sets detachments.store_group = G and writes a store_group_renumber_log row (kind 'branch', trigger_source 'sa_post_join').
-- Anything else changes nothing (today's behaviour): Y with no other grouped store, Y spread over two or more groups, a non-SA position,
-- a client without the flag. Re-saving with the SAME SA never joins (the SA is in the before-list), so an admin's deliberate
-- "Assign group" choice is never undone by a re-save. The commit-time renumber (store_groups_zz_commit_*) then keeps the store in G:
-- the UPDATE marks the client dirty through the existing detachments triggers.
-- No row triggers, no GUC bookkeeping, no undo: the decision is one function call at the end of one transaction (the redesign of #3471).
--
-- OUT OF SCOPE ON PURPOSE (owner decision 2026-12-10): sa_territory_apply and the restore runbook (they settle groups themselves and
-- renumber once at the end), reclassify / role change / any other insert path, and in-place UPDATEs of a detachment_supervisors row
-- do NOT join; they behave exactly as before. A service_role caller saves the roster as before and joins nothing.
--
-- PRIVILEGES (review round 1: R1-B1, R1-B2). The join needs to UPDATE detachments.store_group and INSERT store_group_renumber_log, which
-- session roles cannot do for every caller (see the PRIVILEGES NOTE of 20261005120000), and the "was this SA there before" list must come
-- from the save itself, never from a caller. So:
--   * store_groups_join_new_sa(store, before_sa_ids) is an INTERNAL SECURITY DEFINER helper (pinned search_path): EXECUTE is revoked from
--     PUBLIC, anon, authenticated and service_role, so no session can call it with a made-up before-list. Only sync (owned by the same
--     owner) reaches it.
--   * sync_detachment_supervisors therefore becomes SECURITY DEFINER (pinned search_path) and authorizes the caller ITSELF, first, before
--     it reads or writes anything. The gate reproduces every write policy on detachment_supervisors as they stand in
--     docs/rls/policies.snapshot.json (admin_insert / admin_update / admin_delete: is_active_user() AND is_admin_tier(); the table has
--     no other write policy, no SA-role one), so nobody who could write the roster through RLS before is refused and nobody else is let
--     in, PLUS can_edit_admin_section('clients') (20270121130000): the Clients section rule that the save action already enforces with
--     requireSectionEdit('clients') (an admin whose classification makes Clients read-only is refused by the action today; the database
--     now refuses them too). A failed gate raises 42501.
--   * service_role (auth.uid() is NULL, the JWT claim role = 'service_role'; coalesce is load-bearing, a claimless session is not
--     service_role) passes as it did when RLS was bypassed, and joins nothing. A claimless superuser session is refused.
--   * Everything the DEFINER does is unchanged apart from running as the owner: the same DELETE + INSERT, the same triggers
--     (store_groups_lock_sup, the SA-uniqueness check, the sa_store_assignments mirror), RLS on the table no longer applies to the
--     statements but the gate above is the same predicate. Grants stay authenticated + service_role (restated; anon and PUBLIC revoked).
--
-- LOCKING (review round 1: R1-B3, R1-F1; round 2: R2-B1). One lock order, the one of every store-group writer: the 'store_group_renumber'
-- advisory lock FIRST, then sa_territory_write (statement trigger on the roster write), then row locks. sync takes the renumber lock itself,
-- ALWAYS and BEFORE it reads the gapless flag and the before-list. Activation (20261006170100) takes the same lock before it sets
-- clients.gapless_store_groups and holds it to its commit, so once sync holds the lock the flag cannot change under it: a flag read before
-- the lock could be false, then activation commit before the roster DELETE, and the join would be skipped for good (the store would stay
-- ungrouped, a retry finds the SA already on the roster). Taking it first is also the only safe place: taking it after the roster write
-- (after sa_territory_write) would be the inverse of sa_territory_apply (R1-B3). The helper is called only when a gapless client exists, takes
-- no lock of its own and relies on the held lock; it takes the detachment row FOR NO KEY UPDATE (store_group is a non-key column, so the
-- foreign-key share locks of inserts that reference the store do not wait; sa_territory_apply locks stores the same way). Cost: on a stack
-- with no gapless client a roster save now also waits for a running renumber / activation (it already did whenever a client has the flag).
--
-- sync_detachment_supervisors keeps its signature, SET search_path (plus pg_temp), the dedupe by employee_id (first occurrence) and the
-- atomic delete + insert. CREATE OR REPLACE (no DROP).
--
-- ROLLBACK: restore the body of 20260618040000 with CREATE OR REPLACE (SECURITY INVOKER); DROP FUNCTION
-- public.store_groups_join_new_sa(uuid, uuid[]). Groups already moved stay where they are.

CREATE OR REPLACE FUNCTION public.store_groups_join_new_sa(p_detachment_id uuid, p_before_sa_ids uuid[])
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_client uuid;
  v_status text;
  v_group  integer;
  v_key    text;
  v_sa     uuid;
  v_target integer;
  v_groups integer;
BEGIN
  -- internal: called only by sync_detachment_supervisors, which has authorized the caller and holds the store_group_renumber lock
  SELECT d.client_id, d.status, d.store_group INTO v_client, v_status, v_group
    FROM public.detachments d JOIN public.clients c ON c.id = d.client_id AND c.gapless_store_groups
   WHERE d.id = p_detachment_id
     FOR NO KEY UPDATE OF d;
  IF NOT FOUND OR v_status NOT IN ('operational', 'single_post') THEN RETURN false; END IF;

  -- the store's real SA (D6) must be an employee, and one that was not an SA of this store before the save
  v_key := public.store_group_sa_key(p_detachment_id);
  IF v_key = 'unassigned' OR v_key LIKE 'raw:%' THEN RETURN false; END IF;
  v_sa := v_key::uuid;
  IF v_sa = ANY (coalesce(p_before_sa_ids, '{}'::uuid[])) THEN RETURN false; END IF;

  -- the SA's OTHER active, grouped stores of this client
  SELECT min(s.g), count(DISTINCT s.g) INTO v_target, v_groups FROM (
    SELECT o.store_group AS g
      FROM public.detachments o
     WHERE o.client_id = v_client AND o.id <> p_detachment_id
       AND o.store_group IS NOT NULL AND o.status IN ('operational', 'single_post')
       AND public.store_group_sa_key(o.id) = v_key) s;
  IF v_groups <> 1 OR v_group IS NOT DISTINCT FROM v_target THEN RETURN false; END IF;

  UPDATE public.detachments SET store_group = v_target WHERE id = p_detachment_id;
  INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
  VALUES (gen_random_uuid(), v_client, p_detachment_id, 'branch', v_group, v_target, 'sa_post_join', auth.uid());
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.store_groups_join_new_sa(uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_detachment_supervisors(
  p_detachment_id uuid,
  p_rows jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_service boolean := coalesce(auth.role(), '') = 'service_role';
  v_gapless boolean;
  v_before  uuid[] := '{}'::uuid[];
BEGIN
  -- Authorize FIRST (see PRIVILEGES): the detachment_supervisors write policies + the Clients section edit right. service_role bypassed RLS before.
  IF NOT v_service AND NOT ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND public.can_edit_admin_section('clients')) THEN
    RAISE EXCEPTION 'Not authorized to save supervisor assignments' USING ERRCODE = '42501';
  END IF;

  -- advisory lock FIRST, before the flag and the before-list are read (activation sets the flag under this lock: R2-B1; the order of every store-group writer)
  PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
  v_gapless := EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups);
  IF v_gapless THEN
    SELECT coalesce(array_agg(ds.employee_id), '{}'::uuid[]) INTO v_before
      FROM public.detachment_supervisors ds
     WHERE ds.detachment_id = p_detachment_id AND ds.position = 'Security Assistant';
  END IF;

  DELETE FROM public.detachment_supervisors WHERE detachment_id = p_detachment_id;

  INSERT INTO public.detachment_supervisors
    (detachment_id, employee_id, position, shift, promotion_order_label)
  SELECT DISTINCT ON (x.employee_id)
    p_detachment_id, x.employee_id, x.position, x.shift, x.promotion_order_label
  FROM (
    SELECT (elem->>'employee_id')::uuid                AS employee_id,
           nullif(elem->>'position', '')              AS position,
           nullif(elem->>'shift', '')                 AS shift,
           nullif(elem->>'promotion_order_label', '') AS promotion_order_label,
           ord
    FROM jsonb_array_elements(coalesce(p_rows, '[]'::jsonb))
         WITH ORDINALITY AS t(elem, ord)
  ) x
  WHERE x.employee_id IS NOT NULL
  ORDER BY x.employee_id, x.ord;

  -- a newly added SA joins the group the SA already has (see the header); never for service_role, and only while a gapless client exists
  IF v_gapless AND NOT v_service THEN
    PERFORM public.store_groups_join_new_sa(p_detachment_id, v_before);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_detachment_supervisors(uuid, jsonb) TO authenticated, service_role;
