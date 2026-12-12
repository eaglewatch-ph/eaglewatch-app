-- v_uir_shortfall_daily.client_id: add the store's DETACHMENT's client as tier 2.
--
-- guard_uirs.client_id is derived by guard_uirs_set_client_id() (20261008150200) with a 3-tier precedence:
--   (1) the store's own client_id
--   (2) the client of the STORE's detachment (stores.detachment_id)
--   (3) the client of the row's own detachment_id
-- The shortfall view still used COALESCE(st.client_id, d.client_id), so a client-less store whose detachment has a
-- client fell straight to the row's own detachment (tier 3) and could attribute the guard-day to a different client
-- than the UIRs it is compared against. This restates the view with tier 2 so both read the same client.
--
-- Same 11 columns in the same order/types (CREATE OR REPLACE VIEW requires it); only the last expression and one
-- extra LEFT JOIN change. Restated WITH (security_invoker = true) -- a replace resets unlisted reloptions -- and the
-- grants are repeated exactly (SELECT only; the view read-only ratchet forbids write grants).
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
    COALESCE(st.client_id, sd.client_id, d.client_id) AS client_id
   FROM starts s
     LEFT JOIN uir_counts uc ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
     LEFT JOIN employees e ON e.id = s.guard_id
     LEFT JOIN detachments d ON d.id = s.detachment_id
     LEFT JOIN stores st ON st.id = s.store_id
     LEFT JOIN detachments sd ON sd.id = st.detachment_id;
revoke all on public.v_uir_shortfall_daily from public, anon;
grant select on public.v_uir_shortfall_daily to authenticated, service_role;
