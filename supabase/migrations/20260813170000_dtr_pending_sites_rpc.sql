SET check_function_bodies = off;

-- One row per detachment with pending (unconfirmed) DTR cells in a window.
--
-- Powers the "DTR confirmations pending" dashboard card AND the drill page at
-- /dashboard/admin/audit-log/dtr-confirmations/pending. Replaces the card's
-- old approach of paging ~6,000 raw dtr_entries rows through PostgREST
-- (7 round-trips at the 1000-row cap) just to count them in JS.
--
-- The one-row-per-detachment guarantee that used to live in
-- lib/dashboard/dtr-confirmations-pending-pure.ts:aggregatePendingSites now
-- lives in this GROUP BY. Accountable-party resolution (command → SA →
-- nobody) deliberately STAYS in TypeScript (lib/detachment/accountable.ts) —
-- do not fold it in here; its precedence rules are pinned by unit tests.
--
-- SECURITY INVOKER: RLS on dtr_entries applies to the caller exactly as the
-- old direct SELECT did.
CREATE OR REPLACE FUNCTION public.dtr_pending_sites(
  p_window_start date,
  p_window_end   date
)
RETURNS TABLE(
  detachment_id    uuid,
  detachment_name  text,
  client_name      text,
  area             text,
  pending_cells    bigint,
  oldest_work_date date
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT d.detachment_id,
         det.name         AS detachment_name,
         c.name           AS client_name,
         det.area,
         COUNT(*)::bigint AS pending_cells,
         MIN(d.work_date) AS oldest_work_date
  FROM public.dtr_entries d
  LEFT JOIN public.detachments det ON det.id = d.detachment_id
  LEFT JOIN public.clients c       ON c.id = det.client_id
  WHERE d.confirmed_at IS NULL
    AND d.detachment_id IS NOT NULL
    AND d.work_date BETWEEN p_window_start AND p_window_end
  GROUP BY d.detachment_id, det.name, c.name, det.area
  ORDER BY COUNT(*) DESC, det.name ASC
$$;

REVOKE EXECUTE ON FUNCTION public.dtr_pending_sites(date, date) FROM PUBLIC;
-- The project's ALTER DEFAULT PRIVILEGES rule auto-grants EXECUTE on new
-- public-schema functions directly to anon (not via PUBLIC), so the PUBLIC
-- revoke above doesn't remove it — revoke it explicitly too.
REVOKE EXECUTE ON FUNCTION public.dtr_pending_sites(date, date) FROM anon;
GRANT EXECUTE ON FUNCTION public.dtr_pending_sites(date, date) TO authenticated, service_role;

-- Partial index serving the RPC's WHERE clause. Without it the query is a
-- full scan of dtr_entries (fine at today's 17k rows, not as it accumulates)
-- — this RPC sits behind the admin dashboard card AND the drill page.
CREATE INDEX IF NOT EXISTS idx_dtr_entries_pending_work_date
  ON public.dtr_entries (work_date)
  WHERE confirmed_at IS NULL AND detachment_id IS NOT NULL;
