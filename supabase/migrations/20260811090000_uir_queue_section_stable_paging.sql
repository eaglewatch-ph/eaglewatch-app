-- uir_queue_section paged with LIMIT/OFFSET over a NON-UNIQUE ORDER BY, so the
-- UIR queue silently lost rows on every user-selected sort.
--
-- Each page is a separate LIMIT/OFFSET query. SQL only guarantees a stable
-- sequence when the ordering is TOTAL; ties resolve arbitrarily per query, so
-- pages overlap — some rows come back twice, others never come back at all.
-- The row COUNT still looks right, so nothing errors (the same class as the
-- fetchAllRows tiebreak, lib/dashboard/fetch-all-rows.ts).
--
-- Measured on production, pending McDonald's section sorted by risk_category,
-- walking all 20 pages:
--     193 rows returned · 146 distinct · 47 duplicated · 47 NEVER SHOWN
-- With the tiebreak below: 193 rows · 193 distinct · 0 duplicates.
--
-- Why it went unnoticed since 20260622120000: the DEFAULT sort is the
-- per-status date column, and created_at has 217 distinct values across the
-- 217 pending rows — zero ties, so the default view is correct. It only breaks
-- when a user clicks a column header, and then it breaks badly:
--     risk_category  4 distinct / 217 rows   (213 tied)
--     incident_type 42 distinct / 217 rows   (175 tied)
--     guard_name    55 distinct / 217 rows   (162 tied)
-- A UIR that never appears can never be approved, so this is not cosmetic.
--
-- Fix: append u.id (the PK) as the LAST sort key. The caller's sort still wins;
-- the tiebreak only decides rows that compare equal, making the order total.
-- ORDER BY is the ONLY change — body reproduced from the live
-- pg_get_functiondef, which is 20260622140000's soft-delete revision
-- (u.deleted_at IS NULL), NOT the original 20260622120000 text.

CREATE OR REPLACE FUNCTION public.uir_queue_section(
  p_store_ids       uuid[],
  p_detachment_ids  uuid[],
  p_status          text,
  p_store_id        uuid        DEFAULT NULL,
  p_guard           text        DEFAULT NULL,
  p_from            timestamptz DEFAULT NULL,
  p_to              timestamptz DEFAULT NULL,
  p_order_col       text        DEFAULT NULL,
  p_order_asc       boolean     DEFAULT false,
  p_page            integer     DEFAULT 1,
  p_page_size       integer     DEFAULT 10
)
RETURNS TABLE (
  id              uuid,
  uir_ref         text,
  incident_date   timestamptz,
  created_at      timestamptz,
  incident_type   text,
  risk_category   text,
  review_status   text,
  store_id        uuid,
  store_name      text,
  detachment_id   uuid,
  detachment_name text,
  guard_id        uuid,
  guard_name      text,
  reviewed_at     timestamptz,
  reviewer_id     uuid,
  reviewer_notes  text,
  approved_at     timestamptz,
  approved_by     uuid,
  rejected_at     timestamptz,
  rejected_by     uuid,
  rejection_reason text,
  revised_at      timestamptz,
  total_count     bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_date_col  text;
  v_order_sql text;
  v_offset    integer;
BEGIN
  v_date_col := CASE p_status
    WHEN 'pending'      THEN 'u.created_at'
    WHEN 'for_revision' THEN 'u.reviewed_at'
    WHEN 'approved'     THEN 'u.approved_at'
    WHEN 'rejected'     THEN 'u.rejected_at'
    ELSE 'u.created_at'
  END;

  v_order_sql := CASE p_order_col
    WHEN 'guard_name'      THEN 'g.full_name'
    WHEN 'detachment_name' THEN 'd.name'
    WHEN 'risk_category'   THEN 'u.risk_category'
    WHEN 'incident_type'   THEN 'u.incident_type'
    WHEN 'created_at'      THEN 'u.created_at'
    WHEN 'incident_date'   THEN 'u.incident_date'
    WHEN 'reviewed_at'     THEN 'u.reviewed_at'
    WHEN 'approved_at'     THEN 'u.approved_at'
    WHEN 'rejected_at'     THEN 'u.rejected_at'
    ELSE v_date_col
  END;

  v_offset := GREATEST(p_page - 1, 0) * GREATEST(p_page_size, 1);

  RETURN QUERY EXECUTE format($q$
    SELECT u.id, u.uir_ref, u.incident_date, u.created_at,
           u.incident_type, u.risk_category, u.review_status,
           u.store_id, s.name, u.detachment_id, d.name,
           u.guard_id, g.full_name,
           u.reviewed_at, u.reviewer_id, u.reviewer_notes,
           u.approved_at, u.approved_by,
           u.rejected_at, u.rejected_by, u.rejection_reason, u.revised_at,
           count(*) OVER() AS total_count
    FROM public.guard_uirs u
    LEFT JOIN public.stores      s ON s.id = u.store_id
    LEFT JOIN public.detachments d ON d.id = u.detachment_id
    LEFT JOIN public.employees   g ON g.id = u.guard_id
    WHERE u.review_status = $1
      AND u.deleted_at IS NULL
      AND (u.store_id = ANY($2) OR u.detachment_id = ANY($3))
      AND ($4::uuid IS NULL OR u.store_id = $4)
      AND ($5::text IS NULL OR g.full_name ILIKE '%%' || $5 || '%%')
      AND ($6::timestamptz IS NULL OR %1$s >= $6)
      AND ($7::timestamptz IS NULL OR %1$s <= $7)
    ORDER BY %2$s %3$s NULLS LAST, u.id
    LIMIT $8 OFFSET $9
  $q$, v_date_col, v_order_sql, CASE WHEN p_order_asc THEN 'ASC' ELSE 'DESC' END)
  USING p_status, p_store_ids, p_detachment_ids, p_store_id, p_guard,
        p_from, p_to, GREATEST(p_page_size, 1), v_offset;
END;
$fn$;

-- CREATE OR REPLACE preserves existing grants; restated so the migration is
-- self-contained if replayed from zero.
GRANT EXECUTE ON FUNCTION public.uir_queue_section(
  uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer
) TO authenticated, service_role;
