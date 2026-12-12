-- Joined queue views that expose guard + detachment display names as real,
-- sortable columns so the Guard Movement / Guard Request admin queue tables can
-- ORDER BY name (A–Z / Z–A) while keeping server-side `.range()` pagination.
--
-- Why this is needed:
--   The queue pages resolve the guard + detachment names AFTER the paginated
--   query (movements: a post-query fan-out; requests: PostgREST to-one embeds).
--   Neither lets the DB ORDER BY the name with pagination, so the old "A–Z"
--   sorts never actually reordered:
--     * Guard Movement "Detachment" ordered by detachment_id (a UUID) — random.
--     * Guard Request "Guard"/"Detachment" used referencedTable ordering, which
--       orders the *embedded* to-one row, not the parent — a no-op.
--   Moving the names onto the row (via these views) lets a plain `.order()`
--   work with `.range()`, the same way every other column already sorts.
--
-- security_invoker = true  → the view executes with the *querying* admin's
-- privileges, so base-table RLS still applies (no anon / RLS bypass; this is the
-- Supabase advisor 0010 requirement for views over RLS-protected tables).

CREATE OR REPLACE VIEW public.v_guard_movement_queue
WITH (security_invoker = true) AS
SELECT
  gmr.*,
  e.full_name AS guard_full_name,
  d.name      AS detachment_name
FROM public.guard_movement_reports gmr
LEFT JOIN public.employees   e ON e.id = gmr.guard_id
LEFT JOIN public.detachments d ON d.id = gmr.detachment_id;

-- The request view denormalises every guard display field the queue needs
-- (name / code / position / photo) so the page can drop the PostgREST embed
-- entirely and select + search + sort on plain columns.
CREATE OR REPLACE VIEW public.v_guard_request_queue
WITH (security_invoker = true) AS
SELECT
  gr.*,
  e.full_name  AS guard_full_name,
  e.guard_code AS guard_code,
  e.position   AS guard_position,
  e.photo_url  AS guard_photo_url,
  d.name       AS detachment_name
FROM public.guard_requests gr
LEFT JOIN public.employees   e ON e.id = gr.subject_guard_id
LEFT JOIN public.detachments d ON d.id = gr.detachment_id;

-- Admin-only surfaces: no anon read. Revoke defensively, then grant the two
-- roles the app actually uses.
REVOKE ALL ON public.v_guard_movement_queue FROM anon;
REVOKE ALL ON public.v_guard_request_queue  FROM anon;
GRANT SELECT ON public.v_guard_movement_queue TO authenticated;
GRANT SELECT ON public.v_guard_request_queue  TO authenticated;
GRANT ALL    ON public.v_guard_movement_queue TO service_role;
GRANT ALL    ON public.v_guard_request_queue  TO service_role;
