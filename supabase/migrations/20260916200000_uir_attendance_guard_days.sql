-- Attendance-backed UIR guard-days. Reporting only: no attendance/HR writes.
-- Live/replay input: 56,082 chars, md5 aa24a40fb3fdac4930fefe7d65fb0398.
-- Regenerate the guarded patch on drift; never overwrite another RPC change.
-- See docs/reviews/2026-09-16-uir-attendance-fix.md for evidence and validation.

-- Sargable date access for both arms. The RPC now filters gd_rows on the view's
-- Manila report_date rather than the raw submitted_at, which the existing partial
-- index on submitted_at cannot serve (measured: a full walk of every start row per
-- call). timezone(text, timestamptz) is IMMUTABLE, so the expression is indexable;
-- the compliance view's single-day lookup gains the same range scan.
create index if not exists idx_guard_soundoffs_start_report_date
  on public.guard_soundoffs (((submitted_at at time zone 'Asia/Manila')::date))
  where type = 'start' and deleted_at is null;
create index if not exists idx_dtr_entries_present_work_date
  on public.dtr_entries (work_date)
  where status = 'present';

create or replace view public.v_uir_guard_attendance
with (security_invoker = true) as
select gs.guard_id, gs.store_id, gs.detachment_id, gs.shift,
       (gs.submitted_at at time zone 'Asia/Manila')::date as report_date
from public.guard_soundoffs gs
where gs.type = 'start' and gs.deleted_at is null
union all
select d.guard_id, d.store_id, d.detachment_id, d.shift, d.work_date as report_date
from public.dtr_entries d
where d.status = 'present'
  and coalesce(d.hours_worked, d.hours_rendered, 0) > 0
  and (d.store_id is not null or d.detachment_id is not null)
  and (
    -- Confirmation must cover the latest manual edit, not an earlier value.
    (d.manually_edited_at is not null and d.manually_edited_by is not null
      and d.confirmed_by is not null and d.confirmed_at >= d.manually_edited_at)
    or (
      d.manually_edited_at is null and d.shift = 'DS'
      and exists (
        select 1 from public.guard_soundoffs ending
        where ending.guard_id = d.guard_id
          and ending.type = 'end' and ending.deleted_at is null
          and ending.shift = 'DS' and ending.submitted_at = d.time_out
          and ending.store_id is not distinct from d.store_id
          and ending.detachment_id is not distinct from d.detachment_id
          and ending.hours_rendered > 0 and ending.hours_rendered <= 24
          and (ending.submitted_at at time zone 'Asia/Manila')::date = d.work_date
          and ((ending.submitted_at at time zone 'Asia/Manila')
               - ending.hours_rendered * interval '1 hour')::date = d.work_date
      )
    )
  )
  -- A fallback cannot add a second site/day or contradict a live day-off.
  and not exists (
    select 1 from public.guard_soundoffs live
    where live.guard_id = d.guard_id and live.deleted_at is null
      and live.type in ('start', 'day_off')
      and live.submitted_at >= (d.work_date::timestamp at time zone 'Asia/Manila')
      and live.submitted_at < ((d.work_date + 1)::timestamp at time zone 'Asia/Manila')
  );

revoke all on public.v_uir_guard_attendance from public, anon;
grant select on public.v_uir_guard_attendance to authenticated, service_role;
comment on view public.v_uir_guard_attendance is
  'UIR eligibility: live starts, confirmed manual positive attendance, or live same-day DS ends. Orphan NS ends and conflicting day-off evidence never qualify as fallbacks.';

-- Preserve the live 11-column order/types and invoker execution.
create or replace view public.v_uir_shortfall_daily
with (security_invoker = true) as
WITH starts AS (
  select guard_id, store_id, detachment_id, shift, report_date
  from public.v_uir_guard_attendance
), uir_counts AS (
         SELECT u.guard_id,
            (u.incident_date AT TIME ZONE 'Asia/Manila'::text)::date AS report_date,
            count(*)::integer AS uir_count
           FROM guard_uirs u
          WHERE u.deleted_at IS NULL
          GROUP BY u.guard_id, ((u.incident_date AT TIME ZONE 'Asia/Manila'::text)::date)
        )
 SELECT DISTINCT s.guard_id,
    e.full_name,
    e.guard_code,
    s.detachment_id,
    d.name AS detachment_name,
    s.store_id,
    st.name AS store_name,
    s.report_date,
    COALESCE(uc.uir_count, 0) AS uir_count,
    s.shift,
    COALESCE(st.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id;
revoke all on public.v_uir_shortfall_daily from public, anon;
grant select on public.v_uir_shortfall_daily to authenticated, service_role;

do $rebuild$
declare
  v_src text;
  v_new text;
begin
  select prosrc into v_src from pg_proc
  where oid = 'public.uir_stats(jsonb)'::regprocedure;
  if md5(v_src) is distinct from 'aa24a40fb3fdac4930fefe7d65fb0398' then
    raise exception 'uir_stats attendance rebuild: unexpected source md5 %, regenerate from live body', md5(v_src);
  end if;
  v_new := replace(v_src,
$before$  -- Start sound-offs in scope with the same place/people filters as the UIRs.
  -- Soft-deleted sound-offs are EXCLUDED. They used to be kept, copying
  -- v_uir_shortfall_daily (which this migration also fixes): measured on prod,
  -- 283 of 15,725 guard-days in 90 days existed only because of a deleted start,
  -- and 276 of those 283 have no dtr_entries row at all -- so DTR, the attendance
  -- record payroll runs on, already treats them as days nobody worked.
  gd_rows as (
    select gs.guard_id, gs.detachment_id, (gs.submitted_at at time zone 'Asia/Manila')::date as d
    from public.guard_soundoffs gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.type = 'start'
      and gs.deleted_at is null
      and gs.submitted_at between v_from and v_to
      and (not v_scoped
           or gs.store_id = any(coalesce(v_store_ids, '{}'::uuid[]))
           or gs.detachment_id = any(coalesce(v_det_ids, '{}'::uuid[])))
      and (v_client is null or dd.client_id = v_client)
      and (v_area   is null or dd.area = v_area)
      and (v_city   is null or dd.city = v_city)
      and (v_region is null or mm.region = v_region)
      and (v_pc     is null or mm.pc = v_pc)
      and (v_det    is null or gs.detachment_id = v_det)
      and (v_store  is null or gs.store_id = v_store)
      and (v_sa     is null or ss.sa_id = v_sa)
      and (v_guard  is null or gs.guard_id = v_guard)
      and (v_dow    is null or extract(isodow from (gs.submitted_at at time zone 'Asia/Manila'))::int = v_dow)
  ),
$before$,
$after$  -- Shared worked-day evidence: live starts, confirmed manual attendance,
  -- and unambiguous same-day ends. Deleted starts never qualify by themselves.
  gd_rows as (
    select gs.guard_id, gs.detachment_id, gs.report_date as d
    from public.v_uir_guard_attendance gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.report_date between v_from_d and v_to_d
      and (not v_scoped
           or gs.store_id = any(coalesce(v_store_ids, '{}'::uuid[]))
           or gs.detachment_id = any(coalesce(v_det_ids, '{}'::uuid[])))
      and (v_client is null or dd.client_id = v_client)
      and (v_area   is null or dd.area = v_area)
      and (v_city   is null or dd.city = v_city)
      and (v_region is null or mm.region = v_region)
      and (v_pc     is null or mm.pc = v_pc)
      and (v_det    is null or gs.detachment_id = v_det)
      and (v_store  is null or gs.store_id = v_store)
      and (v_sa     is null or ss.sa_id = v_sa)
      and (v_guard  is null or gs.guard_id = v_guard)
      and (v_dow    is null or extract(isodow from gs.report_date)::int = v_dow)
  ),
$after$);
  if md5(v_new) is distinct from '096be84c117376f177b41150a71ee86d' then
    raise exception 'uir_stats attendance rebuild: target md5 mismatch %', md5(v_new);
  end if;
  execute $head$create or replace function public.uir_stats(p jsonb)
    returns jsonb language plpgsql stable security invoker
    set search_path = public
    set plan_cache_mode = 'force_custom_plan'
    as $head$ || quote_literal(v_new);
end
$rebuild$;

-- CREATE OR REPLACE preserves existing function ACLs. Verify flags after rebuild.
do $verify$
begin
  if not exists (
    select 1 from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure
      and not prosecdef and provolatile = 's'
      and md5(prosrc) = '096be84c117376f177b41150a71ee86d'
      and proconfig @> array['search_path=public', 'plan_cache_mode=force_custom_plan']
  ) then
    raise exception 'uir_stats attendance rebuild lost its body, invoker flag or SETs';
  end if;
end
$verify$;
