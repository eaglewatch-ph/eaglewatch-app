-- Licence list: sort by Code, Status, Renewal and Hard copy as well (issue #2620). Replaces the two list RPCs with the SAME bodies, signatures,
-- OUT columns, SET clauses, SECURITY DEFINER mode, REVOKE / GRANT and comments, changing ONLY the sort allowlist and the ORDER BY.
--
-- WHAT. p_sort (key[:dir]) keys, on top of the existing name | detachment (+ expiry on the due-rows list):
--   code      lower(guard_code); a guard with no code last in BOTH directions.
--   status    the status key (employees.status). Its screen label is the same word sentence-cased, so key order = label order.
--   renewal   the "Renewal in review" cell: asc = guards with a renewal in review first, desc = the others first.
--   hard_copy the Hard copy cell, due-rows list only: asc = "No hard copy" (missing, or a receipt for an older licence) first, then
--             "Hard copy received"; a guard with no state last in both directions. The state is only looked up when this key is asked for.
--   no-date list: code | status | renewal; hard_copy has no state there (constant NULL), so it falls back to name like any unknown key.
-- Every ORDER BY still ends in the unique tail (due rows: expiry, lower(full_name), employee_id; no-date: lower(full_name), employee_id), so
-- paging is stable. Fallbacks unchanged: due rows expiry, no-date name.
--
-- SIBLINGS. doc201_licence_notices (20261203100000) has no list sort of its own: its only copy of the sort code was the due-rows body
-- (section 10), which is what this file replaces. Nothing else reads p_sort.
--
-- DEPLOY. Owner go, then apply (dry run first) BEFORE the code merges. No table change, instant. DB-first is safe: the old app only sends
-- expiry | name | detachment, which behave the same. Code-first is not: the old RPCs silently fall back to expiry (due rows) / name (no-date) for
-- the new keys, so the new headers would show as sorted while the rows and the exports stay in the old order. BACKOUT: re-apply the bodies of 20261203100000 (section 10) and 20261207100000 (A).

-- ---------------------------------------------------------------------------
-- doc201_licence_due_rows
-- ---------------------------------------------------------------------------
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
      CASE WHEN split_part(COALESCE(p_sort, ''), ':', 1) IN ('expiry', 'name', 'detachment', 'code', 'status', 'renewal', 'hard_copy')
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
           -- Hard copy sort rank (1 = "No hard copy": missing or stale, 2 = received, NULL = no state); only worked out when the list is
           -- sorted by it, so every other sort pays nothing for the two hard-copy look-ups. The CASE is the SELECT's own hard_copy_state.
           CASE WHEN a.sort_key = 'hard_copy' THEN (
             SELECT CASE WHEN hcs.generation IS NULL OR NOT COALESCE(hcs.found, false) THEN NULL
                         WHEN hls.action = 'received' AND hls.for_generation = hcs.generation THEN 2
                         ELSE 1 END
               FROM public.doc201_hard_copy_current(e.id, 'lesc') hcs
               LEFT JOIN LATERAL public.doc201_hard_copy_latest(e.id, 'lesc', NULL) hls ON true
           ) END AS hc_rank,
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
               CASE WHEN a.sort_key = 'code' AND NOT a.sort_desc THEN lower(b.guard_code) END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'code' AND a.sort_desc THEN lower(b.guard_code) END DESC NULLS LAST,
               CASE WHEN a.sort_key = 'status' AND NOT a.sort_desc THEN b.status END ASC,
               CASE WHEN a.sort_key = 'status' AND a.sort_desc THEN b.status END DESC,
               CASE WHEN a.sort_key = 'renewal' AND NOT a.sort_desc THEN CASE WHEN b.renewal_in_review THEN 1 ELSE 2 END END ASC,
               CASE WHEN a.sort_key = 'renewal' AND a.sort_desc THEN CASE WHEN b.renewal_in_review THEN 1 ELSE 2 END END DESC,
               CASE WHEN a.sort_key = 'hard_copy' AND NOT a.sort_desc THEN b.hc_rank END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'hard_copy' AND a.sort_desc THEN b.hc_rank END DESC NULLS LAST,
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
         (SELECT max(nm.delivered_at)
            FROM public.doc201_licence_notice_members nm
            JOIN public.doc201_licence_notice_outbox no_ ON no_.id = nm.outbox_id
           WHERE nm.employee_id = r.employee_id
             AND nm.audience = 'oversight'
             AND no_.channel = 'in_app'
             AND nm.licence_expiry_date = r.license_expiry_date) AS last_notice_at,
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
  'The Overview calendar''s License population (the licence arm of doc201_due_by_month, copied verbatim) as a paged list. Count parity with the calendar is proven in supabase/tests/doc201_licence_due_rows.test.sql. SERVICE ROLE ONLY: the caller authorizes (p_all after the admin 201 Files gate, else a roster scope; NULL or empty scope with p_all false = no rows). last_notice_at = the newest delivery to the guard''s supervisors / HR (in-app) of a notice about the current licence date; NULL when never.';

-- ---------------------------------------------------------------------------
-- doc201_licence_no_date_rows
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
      CASE WHEN split_part(COALESCE(p_sort, ''), ':', 1) IN ('name', 'detachment', 'code', 'status', 'renewal')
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
               CASE WHEN a.sort_key = 'code' AND NOT a.sort_desc THEN lower(b.guard_code) END ASC NULLS LAST,
               CASE WHEN a.sort_key = 'code' AND a.sort_desc THEN lower(b.guard_code) END DESC NULLS LAST,
               CASE WHEN a.sort_key = 'status' AND NOT a.sort_desc THEN b.status END ASC,
               CASE WHEN a.sort_key = 'status' AND a.sort_desc THEN b.status END DESC,
               CASE WHEN a.sort_key = 'renewal' AND NOT a.sort_desc THEN CASE WHEN b.renewal_in_review THEN 1 ELSE 2 END END ASC,
               CASE WHEN a.sort_key = 'renewal' AND a.sort_desc THEN CASE WHEN b.renewal_in_review THEN 1 ELSE 2 END END DESC,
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
  'Active guards with NO security licence date (employees.license_expiry_date IS NULL, employee_type = guard): the complement of doc201_licence_due_rows, same OUT columns (licence_expiry_date, hard_copy_state and last_notice_at are always NULL). Same scope / pending / search rules. Sort name | detachment | code | status | renewal (hard_copy has no state here; anything else, expiry and hard_copy included = name). SERVICE ROLE ONLY: the caller authorizes (p_all after the admin 201 Files gate, else a roster scope; NULL or empty scope with p_all false = no rows). Partition with doc201_licence_due_rows is proven in supabase/tests/doc201_licence_no_date_rows.test.sql.';
