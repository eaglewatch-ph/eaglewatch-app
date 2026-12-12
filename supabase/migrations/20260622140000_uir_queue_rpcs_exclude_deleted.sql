-- Soft-delete follow-up: the UIR-queue scope RPCs (uir_queue_section,
-- uir_scope_count, added by 20260622120000_uir_queue_scope_rpcs.sql) read
-- guard_uirs directly and must exclude soft-deleted rows, or deleted UIRs leak
-- back into the queue rows + the Approved/Total counts. (uir_shortfall reads
-- v_uir_shortfall_daily, which already filters deleted_at, so it's untouched.)
-- Only the WHERE clause changes; signatures/grants are unchanged.

-- 1) Paginated section rows + window total_count.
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
    ORDER BY %2$s %3$s NULLS LAST
    LIMIT $8 OFFSET $9
  $q$, v_date_col, v_order_sql, CASE WHEN p_order_asc THEN 'ASC' ELSE 'DESC' END)
  USING p_status, p_store_ids, p_detachment_ids, p_store_id, p_guard,
        p_from, p_to, GREATEST(p_page_size, 1), v_offset;
END;
$fn$;

-- 2) Scalar exact count for a scope.
CREATE OR REPLACE FUNCTION public.uir_scope_count(
  p_store_ids      uuid[],
  p_detachment_ids uuid[],
  p_status         text        DEFAULT NULL,
  p_store_id       uuid        DEFAULT NULL,
  p_from           timestamptz DEFAULT NULL,
  p_to             timestamptz DEFAULT NULL,
  p_date_col       text        DEFAULT 'incident_date'
)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_date_col text;
  v_n        bigint;
BEGIN
  v_date_col := CASE p_date_col
    WHEN 'created_at'  THEN 'u.created_at'
    WHEN 'reviewed_at' THEN 'u.reviewed_at'
    WHEN 'approved_at' THEN 'u.approved_at'
    WHEN 'rejected_at' THEN 'u.rejected_at'
    ELSE 'u.incident_date'
  END;

  EXECUTE format($q$
    SELECT count(*)
    FROM public.guard_uirs u
    WHERE u.deleted_at IS NULL
      AND (u.store_id = ANY($1) OR u.detachment_id = ANY($2))
      AND ($3::text IS NULL OR u.review_status = $3)
      AND ($4::uuid IS NULL OR u.store_id = $4)
      AND ($5::timestamptz IS NULL OR %1$s >= $5)
      AND ($6::timestamptz IS NULL OR %1$s <= $6)
  $q$, v_date_col)
  INTO v_n
  USING p_store_ids, p_detachment_ids, p_status, p_store_id, p_from, p_to;

  RETURN v_n;
END;
$fn$;
