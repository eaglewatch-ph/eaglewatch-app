-- 20261125100100_mcdo_last_soundoffs.sql
-- McDonald's Stores Reconcile: the guard figures' "last sound-off" lookback in ONE grouped call instead of one query per detachment.
--
-- loadGuardCoverage (lib/mcdo-stores/coverage-load.ts) needs, for every detachment with nobody on shift, the date of its latest live
-- sound-off inside the lookback window. It ran one `... WHERE detachment_id = $1 AND deleted_at IS NULL AND submitted_at >= $since
-- ORDER BY submitted_at DESC LIMIT 1` read per detachment, 20 at a time, which is the slow part of the page's first load (hundreds of
-- stores).
--
-- public.mcdo_last_soundoffs(p_detachment_ids, p_since) returns (detachment_id, last_submitted_at): one row per given id that has a live
-- sound-off at or after p_since (ids with none are simply absent), holding that detachment's latest submitted_at. It is the same read
-- per id: unnest the ids and LATERAL a `ORDER BY submitted_at DESC LIMIT 1`, so each id walks idx_guard_soundoffs_det_submitted
-- (detachment_id, submitted_at DESC) exactly as the old per-id read did and stops at its first row; no sort, no scan of the whole table.
-- Filters are the old ones: deleted_at IS NULL, submitted_at >= p_since, any sound-off type.
--
-- SECURITY INVOKER, on purpose, and granted to authenticated: the caller is the signed-in user's RLS client, and guard_soundoffs'
-- "read own or higher" policy must keep deciding which sound-offs that user can see, exactly as the per-id reads did (a function that
-- ran as its owner would show every user every detachment's last sound-off). EXECUTE: revoked from PUBLIC and anon (an anonymous caller
-- is refused with 42501), granted to authenticated and service_role.
CREATE OR REPLACE FUNCTION public.mcdo_last_soundoffs(
  p_detachment_ids uuid[],
  p_since timestamptz
) RETURNS TABLE (detachment_id uuid, last_submitted_at timestamptz)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
  SELECT u.id, l.submitted_at
    FROM (SELECT DISTINCT x AS id FROM unnest(p_detachment_ids) AS x WHERE x IS NOT NULL) u
   CROSS JOIN LATERAL (
     SELECT g.submitted_at
       FROM public.guard_soundoffs g
      WHERE g.detachment_id = u.id
        AND g.deleted_at IS NULL
        AND g.submitted_at >= p_since
      ORDER BY g.submitted_at DESC
      LIMIT 1
   ) l
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_last_soundoffs(uuid[], timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcdo_last_soundoffs(uuid[], timestamptz) TO authenticated, service_role;

COMMENT ON FUNCTION public.mcdo_last_soundoffs(uuid[], timestamptz) IS
  'Latest live sound-off per detachment since p_since, one indexed LIMIT 1 per id (idx_guard_soundoffs_det_submitted). SECURITY INVOKER: guard_soundoffs RLS applies to the caller. Used by the McDo Reconcile guard figures.';
