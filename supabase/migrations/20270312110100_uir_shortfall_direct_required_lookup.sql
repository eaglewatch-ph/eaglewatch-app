-- v_uir_shortfall_daily: look the UIRs-required switch up directly instead of joining uir_required_since_map() (issue #460).
--
-- WHY. The view's `req` CTE read uir_required_since_map() and was joined twice (rs, rd). Referenced twice, it was materialized, and the
-- planner nested-looped over its ~820 rows for each of ~3,600 guard-days. Measured read-only on live: at 30 days 780-840 ms before and
-- 215-270 ms with this body; at 400 days 620-660 ms before and 720-730 ms with this body (accepted). Same row count and fingerprint over the
-- whole history.
--
-- THE CHANGE (body of 20270113100600_uir_required_switch; only the switch lookup differs). The `req` CTE and the rs / rd joins are gone.
-- cs = the store's client (its own, else its detachment's), cd = the row detachment's client, both plain primary-key joins. A known store
-- client decides, even when it is OFF; otherwise the row detachment's client decides; no client = not required. Same columns, order, types,
-- DISTINCT, security_invoker and grants.
--
-- TWO PLACES, ONE RULE. The rule of uir_required_since_map() (unchanged, still read by other functions) is now also written out in this view:
-- change both together. supabase/tests/uir_required_switch.test.sql compares the two.
--
-- ROLLBACK: re-run the `create or replace view public.v_uir_shortfall_daily` statement of 20270113100600_uir_required_switch.sql, plus its
-- revoke / grant lines.

set local lock_timeout = '5s';

create or replace view public.v_uir_shortfall_daily
with (security_invoker = true) as
WITH starts AS (
  select guard_id, store_id, detachment_id, shift, report_date
  from public.v_uir_guard_attendance
), uir_counts AS (
         SELECT dd.guard_id,
            dd.duty_date AS report_date,
            count(*)::integer AS uir_count
           FROM public.v_uir_duty_day dd
          WHERE dd.deleted_at IS NULL
          GROUP BY dd.guard_id, dd.duty_date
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
    COALESCE(st.client_id, sd.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id
     LEFT JOIN detachments sd ON sd.id = st.detachment_id
     LEFT JOIN public.clients cs ON cs.id = COALESCE(st.client_id, sd.client_id)
     LEFT JOIN public.clients cd ON cd.id = d.client_id
  -- A day counts only at a client that requires UIRs, from its since date (NULL = not required / unresolved).
  WHERE (CASE WHEN cs.id IS NOT NULL
              THEN CASE WHEN cs.uirs_required THEN COALESCE(cs.uirs_required_since, '-infinity'::date) END
              ELSE CASE WHEN cd.uirs_required THEN COALESCE(cd.uirs_required_since, '-infinity'::date) END
         END) <= s.report_date;
revoke all on public.v_uir_shortfall_daily from public, anon, authenticated;
grant select on public.v_uir_shortfall_daily to authenticated, service_role;

comment on function public.uir_required_since_map() is
  'uir_day_required_since for every store (rows with store_id) and detachment (rows with detachment_id) at once, resolved once per statement so a reader can hash-join it. A duty row is decided by its store''s row when there is one (even with a NULL since = OFF), else by its detachment''s row; no row = not required. The view v_uir_shortfall_daily writes the same rule out as direct client joins: change both together.';

do $verify$
declare
  offender text;
begin
  if not coalesce((select c.reloptions @> array['security_invoker=true'] from pg_class c where c.oid = 'public.v_uir_shortfall_daily'::regclass), false) then
    raise exception 'v_uir_shortfall_daily lost security_invoker';
  end if;
  -- Allowlist read from the ACL: PUBLIC (grantee 0) and anon hold nothing, authenticated holds SELECT only.
  select string_agg(format('%s (%s)', case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end, a.privilege_type), ', ')
    into offender
  from pg_class c
  cross join lateral aclexplode(c.relacl) a
  where c.oid = 'public.v_uir_shortfall_daily'::regclass
    and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))
    and not (pg_get_userbyid(a.grantee) = 'authenticated' and a.privilege_type = 'SELECT');
  if offender is not null then
    raise exception 'v_uir_shortfall_daily has unexpected privileges: %', offender;
  end if;
  -- Both kinds of check: the ACL list above names direct table entries; these also see column and inherited privileges.
  if has_table_privilege('anon', 'public.v_uir_shortfall_daily', 'select, insert, update, delete, truncate, references, trigger, maintain')
     or has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'insert, update, delete, truncate, references, trigger, maintain')
     or has_any_column_privilege('anon', 'public.v_uir_shortfall_daily', 'select, insert, update, references')
     or has_any_column_privilege('authenticated', 'public.v_uir_shortfall_daily', 'insert, update, references') then
    raise exception 'v_uir_shortfall_daily has unexpected effective table or column privileges (direct or inherited) for anon or authenticated';
  end if;
  if not has_table_privilege('authenticated', 'public.v_uir_shortfall_daily', 'select')
     or not has_table_privilege('service_role', 'public.v_uir_shortfall_daily', 'select') then
    raise exception 'v_uir_shortfall_daily is not readable by authenticated and service_role';
  end if;
end
$verify$;
