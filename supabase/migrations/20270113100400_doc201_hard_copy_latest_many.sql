-- Resignation records PR 3a, part 2 (#2607 part 3, follow-up #2768): one receipt lookup for a page of guards.
--
-- WHY. The Resigning Guards list reads the paper receipt of every listed guard that has no projection row (a guard who has left is not in
-- doc201_copy_rows) with one doc201_hard_copy_latest call PER GUARD: a list of 150 guards is 150 round trips.
--
-- WHAT. public.doc201_hard_copy_latest_many(p_employee_ids uuid[], p_doc_key text) = unnest(ids) CROSS JOIN LATERAL the single function. The
-- receipt rule (a received row, or a cleared row that undoes a receipt; the current-version lane) stays in ONE function; this one only
-- repeats it per id. A guard with no receipt yields no row. LANGUAGE sql STABLE, SECURITY INVOKER like the single function (the receipts RLS
-- policy, the same predicate as edr_read, applies to the caller), pinned search_path. Same ACL as the single function: PUBLIC and anon
-- revoked, authenticated and service_role granted.
--
-- BACKOUT: DROP FUNCTION public.doc201_hard_copy_latest_many(uuid[], text); the app's loader calls it (revert resigning-guards.ts with it).
-- Proven in supabase/tests/doc201_hard_copy_ledger.test.sql (T14).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.doc201_hard_copy_latest_many(p_employee_ids uuid[], p_doc_key text)
RETURNS TABLE (employee_id uuid, id bigint, action text, for_generation uuid)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT e.eid, l.id, l.action, l.for_generation
    FROM unnest(p_employee_ids) AS e(eid)
   CROSS JOIN LATERAL public.doc201_hard_copy_latest(e.eid, p_doc_key) l
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_latest_many(uuid[], text) IS
  'doc201_hard_copy_latest for a page of guards in one call (#2768): the same current-version-lane receipt rule (it calls the single function per id), one row per guard that has a received / undone-receipt row, none for a guard without. SECURITY INVOKER: the receipts RLS applies to the caller.';

REVOKE ALL ON FUNCTION public.doc201_hard_copy_latest_many(uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_latest_many(uuid[], text) TO authenticated, service_role;

DO $post$
BEGIN
  IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = 'public.doc201_hard_copy_latest_many(uuid[], text)'::regprocedure)
     OR NOT (SELECT p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = 'public.doc201_hard_copy_latest_many(uuid[], text)'::regprocedure) THEN
    RAISE EXCEPTION 'doc201_hard_copy_latest_many: must be SECURITY INVOKER with a pinned search_path';
  END IF;
  IF has_function_privilege('anon', 'public.doc201_hard_copy_latest_many(uuid[], text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.doc201_hard_copy_latest_many(uuid[], text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.doc201_hard_copy_latest_many(uuid[], text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'doc201_hard_copy_latest_many: EXECUTE must be authenticated + service_role only';
  END IF;
END
$post$;
