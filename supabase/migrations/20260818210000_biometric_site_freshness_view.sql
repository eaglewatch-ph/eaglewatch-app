-- 20260818210000_biometric_site_freshness_view.sql
--
-- One row per biometrics-tagged detachment with its attendance-source freshness:
-- when its scans start/stop, and when data was last uploaded for it.
--
-- WHY A VIEW — the `biometrics-staleness` anomaly rule needs max(scanned_at)
-- PER SITE on every admin-dashboard render. PostgREST cannot GROUP BY, and the
-- alternatives are both wrong at scale: pulling scan rows into JS is unbounded
-- (3.2k rows today, millions once the rollout starts), and one `limit(1)`
-- round-trip per site is ~64 requests per dashboard load. The lateral below is
-- a single statement, and each per-site min/max is an index probe on the
-- existing biometric_scans_detachment_time_idx (detachment_id, scanned_at) —
-- constant cost regardless of how many scans accumulate.
--
-- Scoped to `timekeeping_mode = 'biometrics'` because that is the whole
-- question: which sites are SUPPOSED to be producing scans. Status is exposed
-- rather than filtered so callers pick their own active set.
--
-- Batch columns come from biometric_import_batches (one row per CSV upload,
-- tiny table). They separate the two ways a biometrics site goes dark:
--   * no uploads since the last scan  → nobody has imported the vendor CSV
--   * uploads covering days AFTER the last scan → the device/enrollment died
-- 'failed' batches are excluded: a rejected upload delivered no data.

CREATE OR REPLACE VIEW public.v_biometric_site_freshness
WITH (security_invoker = true) AS
SELECT
  d.id                    AS detachment_id,
  d.name                  AS detachment_name,
  d.status                AS status,
  d.timekeeping_mode      AS timekeeping_mode,
  s.first_scanned_at,
  s.last_scanned_at,
  b.last_period_end,
  b.last_uploaded_at,
  COALESCE(b.batch_count, 0) AS batch_count
FROM public.detachments d
LEFT JOIN LATERAL (
  SELECT min(bs.scanned_at) AS first_scanned_at,
         max(bs.scanned_at) AS last_scanned_at
  FROM public.biometric_scans bs
  WHERE bs.detachment_id = d.id
) s ON true
LEFT JOIN LATERAL (
  SELECT max(ib.period_end)  AS last_period_end,
         max(ib.uploaded_at) AS last_uploaded_at,
         count(*)            AS batch_count
  FROM public.biometric_import_batches ib
  WHERE ib.detachment_id = d.id
    AND ib.status <> 'failed'
) b ON true
WHERE d.timekeeping_mode = 'biometrics';

COMMENT ON VIEW public.v_biometric_site_freshness IS
  'Per-site biometric attendance freshness (first/last scan, last upload). security_invoker: readers see only the scans their RLS allows.';

REVOKE ALL ON public.v_biometric_site_freshness FROM anon;
GRANT SELECT ON public.v_biometric_site_freshness TO authenticated, service_role;
