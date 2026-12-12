-- supabase/migrations/20261013080000_sa_first_soundoff_dates.sql
--
-- SA payroll PR 3 (anomaly card), cost fix (d): ONE batched read of every SA's FIRST sound-off instead of one
-- `order by submitted_at limit 1` request per SA. The per-SA reads were one request per SA (about 30)
-- on every anomaly-card load (see the ledger's task-6-bench.md). MIN(submitted_at) per sa_id has no PostgREST group-by spelling, hence the RPC.
--
-- SECURITY INVOKER on purpose: RLS on sa_soundoffs applies to the caller exactly as it does to the per-SA reads this
-- replaces (an admin sees every SA's first date; an SA sees only the rows its policy admits; service_role bypasses RLS).
-- Soft-deleted rows (Trash) are ignored, as before. An SA with no live sound-off is ABSENT from the result: the caller
-- reads absence as "never filed", so an RLS-hidden SA and a genuinely empty SA look the same, exactly as in the old reads.
--
-- Bound: at most 500 ids per call (the client chunks). NULL or a bigger array is a programming error -> 22023, never an
-- empty answer (an empty answer would read as "no pre-data exemption" and make every old period look owed).
-- Indexing: sa_soundoffs_not_deleted_idx (submitted_at desc, partial) and idx_sa_soundoffs_sa_id (sa_id) already exist; there is
-- no (sa_id, submitted_at) composite, so MIN scans each requested SA's rows through the sa_id index. No index is added here.

-- BEGIN FSD
CREATE OR REPLACE FUNCTION public.sa_first_soundoff_dates(p_sa_ids uuid[])
RETURNS TABLE (sa_id uuid, first_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_sa_ids IS NULL OR cardinality(p_sa_ids) > 500 THEN
    RAISE EXCEPTION 'sa_first_soundoff_dates: 0 to 500 SA ids are required' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT s.sa_id, min(s.submitted_at)
      FROM public.sa_soundoffs s
     WHERE s.sa_id = ANY(p_sa_ids)
       AND s.deleted_at IS NULL
     GROUP BY s.sa_id;
END
$$;
REVOKE ALL ON FUNCTION public.sa_first_soundoff_dates(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_first_soundoff_dates(uuid[]) TO authenticated, service_role;

-- Postcondition (house pattern: accumulate, raise once). Reads the catalog, not the repo.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_sig    text := 'public.sa_first_soundoff_dates(uuid[])';
  v_oid    oid  := to_regprocedure('public.sa_first_soundoff_dates(uuid[])');
BEGIN
  IF v_oid IS NULL THEN
    problems := problems || format('%s does not exist', v_sig);
  ELSE
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN
      problems := problems || format('%s is SECURITY DEFINER', v_sig);
    END IF;
    IF NOT coalesce((SELECT p.proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      problems := problems || format('%s does not pin search_path', v_sig);
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      problems := problems || format('service_role cannot EXECUTE %s', v_sig);
    END IF;
    IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      problems := problems || format('authenticated cannot EXECUTE %s', v_sig);
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      problems := problems || format('anon can EXECUTE %s', v_sig);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      problems := problems || format('PUBLIC can EXECUTE %s', v_sig);
    END IF;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_first_soundoff_dates postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $post$;
-- END FSD
