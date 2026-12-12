-- 201 Files licence list (PR 1 of the licence chip design, docs/superpowers/specs/2026-11-14-doc201-licence-chip-design.md, section 5.1).
--
-- WHAT. public.doc201_licence_due_rows(...): one row per guard in the Overview calendar's "License" population, with the list's bounds,
-- scope, search, sort and paging as arguments. The population is the calendar's licence arm COPIED VERBATIM from the live
-- doc201_due_by_month (20260805150500_medical_department_due_by_month.sql, its only definition; no later migration redefines it):
--   employees.license_expiry_date IS NOT NULL
--   AND employees.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')
--   AND NOT EXISTS (a security_license record of the guard with pending_renewal_id IS NOT NULL)   -- unless p_include_pending
-- The calendar function is left untouched; supabase/tests/doc201_licence_due_rows.test.sql proves, for every month cell and the
-- Overdue cell, that count(this function over that cell's bounds) = the lesc due_count of doc201_due_by_month (called as an authenticated
-- admin-tier role, the way the Overview calls it).
--
-- BOUNDS. p_from / p_to are INCLUSIVE and NULL = unbounded. The calendar's Overdue cell is expiry < p_today (p_expired_only, ANDed with
-- the bounds); its current-month cell starts at p_today, never at the month start, so a licence expiring today is in the current month,
-- never in Overdue. The caller passes the month bounds.
--
-- ACCESS. SECURITY DEFINER, EXECUTE for service_role ONLY (REVOKE PUBLIC, anon, authenticated; h28). Authorization happens in the server
-- code that calls it with the admin client: p_all = true only after the admin 201 Files gate; otherwise p_scope is the supervisor's
-- roster scope. p_all false with a NULL or empty p_scope returns NO rows, never "all". A guard with no detachment is in the "all"
-- population (as in the calendar) and in no scope.
--
-- COLUMNS. renewal_in_review = the calendar's marker (a security_license record with pending_renewal_id IS NOT NULL; only visible
-- when p_include_pending). submission_marker_missing = a pending doc201_renewal_submissions row for security_license exists but no
-- marker does (stamping and its rollback both failed): such a guard is counted (parity) and flagged. hard_copy_state = 'received' (a
-- receipt of the CURRENT licence generation), 'stale' (the latest receipt is for an older generation), 'missing' (none / cleared);
-- only 'received' counts as a hard copy, as in the "No hard copy" chip (hasHardCopy). supervisor_names = the detachment's supervisors
-- who are not permanently out, by name. last_notice_at is NULL until the notices PR replaces the body (same OUT columns).
--
-- ORDER. p_sort 'expiry' | 'name' | 'detachment' + ':asc' | ':desc' (anything else = expiry:asc), then expiry, name, employee_id so the
-- order is unique (h17). No row cap: p_limit NULL = all rows; total_count = the unpaged count on every row.
-- BACKOUT: DROP FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer);

CREATE OR REPLACE FUNCTION public.doc201_licence_due_rows(
  p_today           date,
  p_from            date,
  p_to              date,
  p_expired_only    boolean,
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
      CASE WHEN split_part(COALESCE(p_sort, ''), ':', 1) IN ('expiry', 'name', 'detachment')
           THEN split_part(p_sort, ':', 1) ELSE 'expiry' END AS sort_key,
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
           e.license_expiry_date,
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
    WHERE e.license_expiry_date IS NOT NULL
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
      AND (NOT COALESCE(p_expired_only, false) OR e.license_expiry_date < p_today)
      AND (p_from IS NULL OR e.license_expiry_date >= p_from)
      AND (p_to IS NULL OR e.license_expiry_date <= p_to)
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
               CASE WHEN a.sort_key = 'expiry' AND NOT a.sort_desc THEN b.license_expiry_date END ASC,
               CASE WHEN a.sort_key = 'expiry' AND a.sort_desc THEN b.license_expiry_date END DESC,
               CASE WHEN a.sort_key = 'name' AND NOT a.sort_desc THEN lower(b.full_name) END ASC,
               CASE WHEN a.sort_key = 'name' AND a.sort_desc THEN lower(b.full_name) END DESC,
               CASE WHEN a.sort_key = 'detachment' AND NOT a.sort_desc THEN lower(b.detachment_name) END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'detachment' AND a.sort_desc THEN lower(b.detachment_name) END DESC NULLS LAST,
               b.license_expiry_date ASC,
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
         r.license_expiry_date AS licence_expiry_date,
         r.renewal_in_review,
         r.submission_marker_missing,
         CASE WHEN hc.generation IS NULL OR NOT COALESCE(hc.found, false) THEN NULL
              WHEN hl.action = 'received' AND hl.for_generation = hc.generation THEN 'received'
              WHEN hl.action = 'received' THEN 'stale'
              ELSE 'missing' END AS hard_copy_state,
         NULL::timestamptz AS last_notice_at,
         r.total_count
  FROM ranked r
  LEFT JOIN LATERAL public.doc201_hard_copy_current(r.employee_id, 'lesc') hc ON true
  LEFT JOIN LATERAL public.doc201_hard_copy_latest(r.employee_id, 'lesc', NULL) hl ON true
  WHERE r.rn > GREATEST(COALESCE(p_offset, 0), 0)
    AND (p_limit IS NULL OR r.rn <= GREATEST(COALESCE(p_offset, 0), 0) + p_limit)
  ORDER BY r.rn
$$;

REVOKE ALL ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer)
  TO service_role;

COMMENT ON FUNCTION public.doc201_licence_due_rows(date, date, date, boolean, boolean, uuid[], boolean, text, text, integer, integer) IS
  'The Overview calendar''s License population (the licence arm of doc201_due_by_month, copied verbatim) as a paged list. Count parity with the calendar is proven in supabase/tests/doc201_licence_due_rows.test.sql. SERVICE ROLE ONLY: the caller authorizes (p_all after the admin 201 Files gate, else a roster scope; NULL or empty scope with p_all false = no rows). last_notice_at is NULL until the notices migration.';
