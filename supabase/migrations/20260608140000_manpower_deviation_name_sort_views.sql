-- Flattened deviation-stream views so the Manpower Deviation admin queue can
-- ORDER BY guard / detachment name A–Z while keeping server-side `.range()`
-- pagination.
--
-- Why this is needed:
--   The page read the base tables (duty_extensions / undertime_reports /
--   unmanned_post_reviews) and resolved the guard + detachment names via
--   PostgREST to-one embeds. `applyDeviationSort` then did
--     .order('name',      { referencedTable: 'detachments' })
--     .order('full_name', { referencedTable: 'employees' })
--   which orders the *embedded* to-one row, not the parent rows — a no-op. So
--   the "A–Z" Guard / Detachment sorts shipped earlier never actually
--   reordered (same bug fixed for the Guard Movement / Guard Request queues in
--   #234). Moving the names onto the row (via these views) lets a plain
--   `.order()` work with `.range()`, exactly how the Date sort already works.
--   This mirrors v_guard_movement_queue / v_guard_request_queue from #234.
--
-- JOIN semantics MUST match the old embeds exactly, or row counts silently
-- regress (the `count` drives pagination):
--   detachments → INNER  — the old embed used `detachments!detachment_id!inner`
--                          (an orphaned detachment_id was excluded from both the
--                          rows AND the count); keep that parity.
--   employees   → LEFT   — plain `employees!guard_id` embed (guard may be null).
--   profiles    → LEFT   — plain `auditor:profiles!audited_by_user_id` embed.
--
-- security_invoker = true → the view executes with the *querying* admin's
-- privileges so base-table RLS still applies (no anon / RLS bypass; Supabase
-- advisor 0010 for views over RLS-protected tables).
--
-- The flat shift-time columns are deliberately named `duty_ds_start` /
-- `duty_ds_end` / `duty_ns_start` / `duty_ns_end` so a flat view row satisfies
-- the page's `DetTimes` shape directly (pickShiftStart/End take the row as-is).

CREATE OR REPLACE VIEW public.v_duty_extensions_deviation
WITH (security_invoker = true) AS
SELECT
  de.*,
  d.name          AS detachment_name,
  d.client_id     AS detachment_client_id,
  d.duty_ds_start AS duty_ds_start,
  d.duty_ds_end   AS duty_ds_end,
  d.duty_ns_start AS duty_ns_start,
  d.duty_ns_end   AS duty_ns_end,
  e.full_name     AS guard_full_name,
  e.photo_url     AS guard_photo_url,
  p.full_name     AS auditor_full_name
FROM public.duty_extensions de
JOIN      public.detachments d ON d.id = de.detachment_id
LEFT JOIN public.employees   e ON e.id = de.guard_id
LEFT JOIN public.profiles    p ON p.id = de.audited_by_user_id;

CREATE OR REPLACE VIEW public.v_undertime_reports_deviation
WITH (security_invoker = true) AS
SELECT
  ur.*,
  d.name          AS detachment_name,
  d.client_id     AS detachment_client_id,
  d.duty_ds_start AS duty_ds_start,
  d.duty_ds_end   AS duty_ds_end,
  d.duty_ns_start AS duty_ns_start,
  d.duty_ns_end   AS duty_ns_end,
  e.full_name     AS guard_full_name,
  e.photo_url     AS guard_photo_url,
  p.full_name     AS auditor_full_name
FROM public.undertime_reports ur
JOIN      public.detachments d ON d.id = ur.detachment_id
LEFT JOIN public.employees   e ON e.id = ur.guard_id
LEFT JOIN public.profiles    p ON p.id = ur.audited_by_user_id;

-- Unmanned reviews are post-level (no guard_id) — no guard columns. The page
-- passes hasGuard=false for this stream so the guard sort is never applied.
CREATE OR REPLACE VIEW public.v_unmanned_post_reviews_deviation
WITH (security_invoker = true) AS
SELECT
  up.*,
  d.name          AS detachment_name,
  d.client_id     AS detachment_client_id,
  d.duty_ds_start AS duty_ds_start,
  d.duty_ds_end   AS duty_ds_end,
  d.duty_ns_start AS duty_ns_start,
  d.duty_ns_end   AS duty_ns_end,
  p.full_name     AS auditor_full_name
FROM public.unmanned_post_reviews up
JOIN      public.detachments d ON d.id = up.detachment_id
LEFT JOIN public.profiles    p ON p.id = up.audited_by_user_id;

-- Admin-only surfaces: no anon read. Revoke defensively, then grant the two
-- roles the app actually uses.
REVOKE ALL ON public.v_duty_extensions_deviation       FROM anon;
REVOKE ALL ON public.v_undertime_reports_deviation     FROM anon;
REVOKE ALL ON public.v_unmanned_post_reviews_deviation FROM anon;
GRANT SELECT ON public.v_duty_extensions_deviation       TO authenticated;
GRANT SELECT ON public.v_undertime_reports_deviation     TO authenticated;
GRANT SELECT ON public.v_unmanned_post_reviews_deviation TO authenticated;
GRANT ALL    ON public.v_duty_extensions_deviation       TO service_role;
GRANT ALL    ON public.v_undertime_reports_deviation     TO service_role;
GRANT ALL    ON public.v_unmanned_post_reviews_deviation TO service_role;
