-- guard_uirs.filed_at: the TRUE time the guard tapped Submit, so the "Filed late" marker is honest for UIRs that
-- sat in the offline queue (created_at is the server's receive time and drifts from the real filing time by up to the
-- queue's 14-day stale window, lib/offline/queue.ts STALE_MS).
--
-- Column: nullable. Rows filed before this change stay NULL; readers use coalesce(filed_at, created_at).
--
-- BEFORE INSERT trigger (guard_uirs_clamp_filed_at, SECURITY INVOKER: it only edits NEW):
--   NULL or in the future (> now())      => now()
--   older than the offline queue's max age (14 days = STALE_MS, lib/offline/queue.ts) => now() - 14 days
-- A guard calling REST directly can therefore claim at most the queue window back, never a future time.
-- Runs for every role (a trusted writer that wants an exact time passes one inside the window).
-- The same trigger also stamps created_at := now() for a signed-in ('authenticated') or anonymous ('anon') caller: created_at is
-- the independent server receipt time that lateFilingMarker (lib/uir/late-filing.ts) compares against incident_date, and its
-- DEFAULT now() does not override a client-supplied value, so a direct REST insert could back-date BOTH timestamps and hide every
-- late marker. No app writer sends created_at (the guard action, the offline replay, the seed and the e2e fixtures never do).
--
-- BEFORE UPDATE OF filed_at, created_at trigger (guard_uirs_keep_filed_at, SECURITY INVOKER): a signed-in ('authenticated') or
-- anonymous ('anon') caller can never change either: NEW.filed_at := OLD.filed_at and NEW.created_at := OLD.created_at,
-- silently (a revision re-saves the row and must not fail). It keys on current_user, not the JWT claim: this guard is INVOKER, so current_user is the
-- caller's role for a raw PostgREST write, and the owner / service_role for migrations, crons and every SECURITY
-- DEFINER RPC (same reasoning as 20261010090000_detachments_sa_column_guard.sql).
--
-- Grants are unchanged (a new column inherits the table's grants).
--
-- uir_queue_section: RETURNS TABLE is fixed, so the queue rows only carry filed_at if it is extended. A different
-- RETURNS TABLE needs DROP + CREATE (CREATE OR REPLACE refuses a changed row type). The DROP sits in a DO block (the
-- Supabase MCP apply path refuses a TOP-LEVEL DROP; same pattern as 20261104100000), lock_timeout set INSIDE the
-- block. The body is otherwise byte-identical to the 20261104100000 version (stable paging, u.id last in ORDER BY,
-- p_only_ids filter); every SET (search_path = public, STABLE, SECURITY INVOKER) and the grants are carried (h28/h33).
-- filed_at is added right after created_at. No other RPC or view the UIR lists use returns UIR rows (the approved
-- dashboard, view sheet, histories and guard lists are plain table selects, which see the new column automatically).

alter table public.guard_uirs add column if not exists filed_at timestamptz;

create or replace function public.guard_uirs_clamp_filed_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $fn$
declare
  -- Keep in step with STALE_MS in lib/offline/queue.ts (14 days).
  c_max_age constant interval := interval '14 days';
begin
  if new.filed_at is null or new.filed_at > now() then
    new.filed_at := now();
  elsif new.filed_at < now() - c_max_age then
    new.filed_at := now() - c_max_age;
  end if;
  -- A session role cannot choose the server receipt time (current_user: INVOKER trigger, see the header).
  if current_user in ('authenticated', 'anon') then
    new.created_at := now();
  end if;
  return new;
end
$fn$;

create or replace function public.guard_uirs_keep_filed_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $fn$
begin
  -- service_role, migrations/crons and SECURITY DEFINER code (current_user = its owner) may correct them; a signed-in
  -- or anonymous caller never moves either. A revision re-saves the row, so this is a silent keep, not an error.
  if current_user in ('authenticated', 'anon') then
    new.filed_at := old.filed_at;
    new.created_at := old.created_at;
  end if;
  return new;
end
$fn$;

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
revoke all on function public.guard_uirs_clamp_filed_at() from public, anon, authenticated;
grant execute on function public.guard_uirs_clamp_filed_at() to service_role;
revoke all on function public.guard_uirs_keep_filed_at() from public, anon, authenticated;
grant execute on function public.guard_uirs_keep_filed_at() to service_role;

drop trigger if exists trg_guard_uirs_filed_at_clamp on public.guard_uirs;
create trigger trg_guard_uirs_filed_at_clamp
  before insert on public.guard_uirs
  for each row execute function public.guard_uirs_clamp_filed_at();

drop trigger if exists trg_guard_uirs_filed_at_keep on public.guard_uirs;
create trigger trg_guard_uirs_filed_at_keep
  before update of filed_at, created_at on public.guard_uirs
  for each row execute function public.guard_uirs_keep_filed_at();

DO $drop_uir$ BEGIN
  SET LOCAL lock_timeout = '3s';
  DROP FUNCTION IF EXISTS public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]);
END $drop_uir$;

create or replace function public.uir_queue_section(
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
  p_page_size       integer     DEFAULT 10,
  p_only_ids        uuid[]      DEFAULT NULL
)
RETURNS TABLE (
  id              uuid,
  uir_ref         text,
  incident_date   timestamptz,
  created_at      timestamptz,
  filed_at        timestamptz,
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
    SELECT u.id, u.uir_ref, u.incident_date, u.created_at, u.filed_at,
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
      AND ($10::uuid[] IS NULL OR u.id = ANY($10))
    ORDER BY %2$s %3$s NULLS LAST, u.id
    LIMIT $8 OFFSET $9
  $q$, v_date_col, v_order_sql, CASE WHEN p_order_asc THEN 'ASC' ELSE 'DESC' END)
  USING p_status, p_store_ids, p_detachment_ids, p_store_id, p_guard,
        p_from, p_to, GREATEST(p_page_size, 1), v_offset, p_only_ids;
END;
$fn$;
revoke all on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) from public, anon;
grant execute on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) to authenticated, service_role;
