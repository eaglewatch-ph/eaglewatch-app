-- 201 Files: (A) the "No licence date" list of the Licences tab and (B) the Hard copies card + headline past-due tile from ONE projection run
-- (issue #2064). New objects only; nothing existing is redefined.
--
-- WHAT.
--   (A) public.doc201_licence_no_date_rows(...): one row per ACTIVE GUARD whose employees.license_expiry_date IS NULL, with the list's scope,
--       search, sort and paging as arguments. It is the complement of doc201_licence_due_rows (20261203100000, section 10), whose population
--       starts at "license_expiry_date IS NOT NULL": every active guard is in exactly one of the two lists. Same 13 OUT columns, same order
--       and types, so the app maps both through one row type; licence_expiry_date and last_notice_at are constant NULL here (no date = no
--       notice about a date), and hard_copy_state is constant NULL (doc201_hard_copy_current sets found := FOUND AND v_expiry IS NOT NULL, so it
--       is NULL for every no-date guard anyway: the laterals are skipped).
--       Scope, status set, pending-renewal suppression (p_include_pending), renewal_in_review, submission_marker_missing, search (name, guard
--       code, detachment; % _ \ escaped) and supervisor_names are COPIED from doc201_licence_due_rows. The ONE addition is
--       employee_type = 'guard' (owner decision 2026-11-16: the list is guards only; office staff, who also have no licence date, are not
--       listed). Sort: name | detachment (+ :asc | :desc); 'expiry' or anything else = name; then lower(full_name), employee_id, so the order is
--       unique (h17). total_count = the unpaged count on every row.
--   (B) public.doc201_hard_copy_overview_json(p_today): {"counts": [...], "past_due_total": n} from ONE doc201_copy_rows run.
--       counts = exactly doc201_hard_copy_counts_by_detachment_json (same rows, same ordering); past_due_total = the headline tile's number,
--       doc201_copy_status_count(p_today, NULL, NULL, 'promise_overdue'), i.e. the SAME predicate without the counts' "detachment IS NOT NULL
--       AND NOT is_expired" filter (so it also includes guards with no detachment and overdue promises on expired documents; a plain
--       SUM(overdue) would differ).
--       WHY (#2064). The Overview reads the card (counts) and the tile (past-due total) separately, which ran the ~1.1 s projection twice. One
--       function = one pass. doc201_copy_rows is LANGUAGE sql, STABLE, SECURITY INVOKER, no SET and a single SELECT, so the planner inlines it;
--       selecting only the 8 columns the two aggregates read lets it drop the name look-ups. The saving is the second pass.
--
-- ACCESS. (A) SECURITY DEFINER with a pinned search_path, EXECUTE for service_role ONLY (REVOKE PUBLIC, anon, authenticated; h28). The caller
--       authorizes exactly as for doc201_licence_due_rows: p_all = true only after the admin 201 Files gate, otherwise p_scope is the
--       supervisor's roster scope; p_all false with a NULL or empty p_scope returns NO rows, never "all". A guard with no detachment is in the
--       "all" population and in no scope.
--       (B) SECURITY INVOKER (RLS applies to the caller, like both of its siblings), SET search_path = public, EXECUTE for authenticated and
--       service_role (REVOKE PUBLIC, anon), like doc201_hard_copy_counts_by_detachment_json.
--
-- DEPLOY. Owner go, then apply (dry run first). Additive and instant. The app falls back to the two old calls when (B) is missing (PGRST202 /
-- 42883), so code may deploy before this migration; (A) has no fallback, so apply it BEFORE the code merges.
-- BACKOUT (code first, then DB; no data, table, trigger or policy to restore):
--   DROP FUNCTION IF EXISTS public.doc201_licence_no_date_rows(boolean, uuid[], boolean, text, text, integer, integer);
--   DROP FUNCTION IF EXISTS public.doc201_hard_copy_overview_json(date);

-- ---------------------------------------------------------------------------
-- (A) the no-licence-date guards
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_licence_no_date_rows(
  p_include_pending boolean,
  p_scope           uuid[],
  p_all             boolean,
  p_search          text,
  p_sort            text,
  p_limit           integer,
  p_offset          integer
)
RETURNS TABLE (
  employee_id              uuid,
  full_name                text,
  guard_code               text,
  status                   text,
  detachment_id            uuid,
  detachment_name          text,
  supervisor_names         text[],
  licence_expiry_date      date,
  renewal_in_review        boolean,
  submission_marker_missing boolean,
  hard_copy_state          text,
  last_notice_at           timestamptz,
  total_count              bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH args AS (
    SELECT
      CASE WHEN split_part(COALESCE(p_sort, ''), ':', 1) IN ('name', 'detachment')
           THEN split_part(p_sort, ':', 1) ELSE 'name' END AS sort_key,
      (split_part(COALESCE(p_sort, ''), ':', 2) = 'desc') AS sort_desc,
      CASE WHEN btrim(COALESCE(p_search, '')) = '' THEN NULL
           ELSE '%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%', '\%'), '_', '\_') || '%' END AS pattern
  ),
  base AS (
    SELECT e.id AS employee_id,
           e.full_name,
           e.guard_code,
           e.status,
           e.detachment_id,
           d.name AS detachment_name,
           EXISTS (
             SELECT 1 FROM public.employee_document_records pr
             JOIN public.document_types pdt ON pdt.id = pr.document_type_id
             WHERE pr.employee_id = e.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL
           ) AS renewal_in_review,
           (EXISTS (
             SELECT 1 FROM public.doc201_renewal_submissions s
             JOIN public.document_types sdt ON sdt.id = s.document_type_id
             WHERE s.employee_id = e.id AND sdt.key = 'security_license' AND s.status = 'pending'
           ) AND NOT EXISTS (
             SELECT 1 FROM public.employee_document_records pr
             JOIN public.document_types pdt ON pdt.id = pr.document_type_id
             WHERE pr.employee_id = e.id AND pdt.key = 'security_license' AND pr.pending_renewal_id IS NOT NULL
           )) AS submission_marker_missing
    FROM public.employees e
    LEFT JOIN public.detachments d ON d.id = e.detachment_id
    CROSS JOIN args a
    WHERE e.license_expiry_date IS NULL
      AND e.employee_type = 'guard'
      AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
      AND (
        COALESCE(p_include_pending, false)
        OR NOT EXISTS (
          SELECT 1 FROM public.employee_document_records pr
          JOIN public.document_types pdt ON pdt.id = pr.document_type_id
          WHERE pr.employee_id = e.id
            AND pdt.key = 'security_license'
            AND pr.pending_renewal_id IS NOT NULL
        )
      )
      AND (
        COALESCE(p_all, false)
        OR (p_scope IS NOT NULL AND e.detachment_id = ANY (p_scope))
      )
      AND (
        a.pattern IS NULL
        OR e.full_name ILIKE a.pattern
        OR e.guard_code ILIKE a.pattern
        OR d.name ILIKE a.pattern
      )
  ),
  ranked AS (
    SELECT b.*,
           count(*) OVER () AS total_count,
           row_number() OVER (
             ORDER BY
               CASE WHEN a.sort_key = 'name' AND NOT a.sort_desc THEN lower(b.full_name) END ASC,
               CASE WHEN a.sort_key = 'name' AND a.sort_desc THEN lower(b.full_name) END DESC,
               CASE WHEN a.sort_key = 'detachment' AND NOT a.sort_desc THEN lower(b.detachment_name) END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'detachment' AND a.sort_desc THEN lower(b.detachment_name) END DESC NULLS LAST,
               lower(b.full_name) ASC,
               b.employee_id ASC
           ) AS rn
    FROM base b CROSS JOIN args a
  )
  SELECT r.employee_id,
         r.full_name,
         r.guard_code,
         r.status,
         r.detachment_id,
         r.detachment_name,
         COALESCE((
           SELECT array_agg(sup.full_name ORDER BY lower(sup.full_name), sup.id)
           FROM public.detachment_supervisors ds
           JOIN public.employees sup ON sup.id = ds.employee_id
           WHERE ds.detachment_id = r.detachment_id
             AND sup.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
         ), ARRAY[]::text[]) AS supervisor_names,
         NULL::date AS licence_expiry_date,
         r.renewal_in_review,
         r.submission_marker_missing,
         NULL::text AS hard_copy_state,          -- doc201_hard_copy_current is never "found" without an expiry date, so it is NULL for every row here
         NULL::timestamptz AS last_notice_at,    -- a notice is about a licence date; none on file
         r.total_count
  FROM ranked r
  WHERE r.rn > GREATEST(COALESCE(p_offset, 0), 0)
    AND (p_limit IS NULL OR r.rn <= GREATEST(COALESCE(p_offset, 0), 0) + p_limit)
  ORDER BY r.rn
$$;

REVOKE ALL ON FUNCTION public.doc201_licence_no_date_rows(boolean, uuid[], boolean, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_no_date_rows(boolean, uuid[], boolean, text, text, integer, integer)
  TO service_role;

COMMENT ON FUNCTION public.doc201_licence_no_date_rows(boolean, uuid[], boolean, text, text, integer, integer) IS
  'Active guards with NO security licence date (employees.license_expiry_date IS NULL, employee_type = guard): the complement of doc201_licence_due_rows, same OUT columns (licence_expiry_date, hard_copy_state and last_notice_at are always NULL). Same scope / pending / search rules. Sort name | detachment (anything else = name). SERVICE ROLE ONLY: the caller authorizes (p_all after the admin 201 Files gate, else a roster scope; NULL or empty scope with p_all false = no rows). Partition with doc201_licence_due_rows is proven in supabase/tests/doc201_licence_no_date_rows.test.sql.';

-- ---------------------------------------------------------------------------
-- (B) the Hard copies card and the headline past-due total from one projection run
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_overview_json(p_today date)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH proj AS MATERIALIZED (
    SELECT r.detachment_id, r.doc_key, r.lane, r.is_expired, r.soft_state, r.hard_receipt_id, r.possession, r.deadline
      FROM public.doc201_copy_rows(p_today) r
  ),
  counts AS (
    -- exactly doc201_hard_copy_counts_by_detachment (20261109150100, section 4)
    SELECT r.detachment_id, r.doc_key, r.lane,
           count(*) FILTER (WHERE public.doc201_copy_filter_match('hard_missing', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint AS hard_missing,
           count(*) FILTER (WHERE public.doc201_copy_filter_match('promised', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint AS promised,
           count(*) FILTER (WHERE public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint AS overdue,
           count(*) FILTER (WHERE public.doc201_copy_filter_match('with_supervisor', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))::bigint AS with_supervisor
      FROM proj r
     WHERE r.detachment_id IS NOT NULL
       AND NOT r.is_expired
     GROUP BY r.detachment_id, r.doc_key, r.lane
    HAVING bool_or(r.hard_receipt_id IS NULL)
  )
  SELECT jsonb_build_object(
    'counts', COALESCE((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.detachment_id, g.doc_key, g.lane) FROM counts g), '[]'::jsonb),
    -- the tile's own predicate (doc201_copy_status_count(p_today, NULL, NULL, 'promise_overdue')): no detachment / expiry filter
    'past_due_total', (SELECT count(*) FROM proj r
                        WHERE public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline))
  )
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_overview_json(date) IS
  'The Overview Hard copies card and headline tile from ONE doc201_copy_rows run (20261207100000, issue #2064): {"counts": the rows of doc201_hard_copy_counts_by_detachment_json, "past_due_total": doc201_copy_status_count(p_today, NULL, NULL, ''promise_overdue'')}. The total keeps the tile''s predicate (no detachment / expiry filter), so it is not the sum of the counts'' overdue column. SECURITY INVOKER: RLS applies to the caller. Parity proven in supabase/tests/doc201_hard_copy_overview_json.test.sql.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_overview_json(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_overview_json(date) TO authenticated, service_role;
