-- Proof for the gated last-store fallback of v_employees_with_effective_detachment (issue #1778, PR 3a, A10;
-- migration 20261111210000_gm_closed_store_conflict.sql). Run by `supabase test db`.
--
-- The view exposes COALESCE(e.detachment_id, lce.detachment_id) AS effective_detachment_id, where lce is the guard's last CLOSED episode
-- joined only when the guard has no store. Before the gate that join had no status condition, so a store-less ACTIVE guard (the result of
-- a confirmed "restore without a store") still showed, filtered and exported as posted on the closed store they were rescued from. The gate
-- keeps the fallback for the five permanent-out statuses (a resigned guard keeps their last posting; the HR list depends on it) and
-- nothing else.
--
-- Synthetic fixtures only (fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP VEG Client');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP VEG Closed', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP VEG Open', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');

create function pg_temp.g(n int) returns uuid language sql immutable as $f$ select ('e8e8e8e8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- a guard with the given status and store (NULL = no store) and one CLOSED episode on the closed store
create function pg_temp.mk(n int, p_status text, p_store uuid default null) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, p_store);
  insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, detachment_id, source)
  values (pg_temp.g(n), '2025-02-01', '2026-10-31', 'resigned', 'd8d8d8d8-0000-4000-8000-000000000001', 'manual')
$f$;
create function pg_temp.eff(n int) returns text language sql as $f$
  select coalesce(v.effective_detachment_id::text, '-') || '|' || coalesce(v.effective_detachment_name, '-')
    from public.v_employees_with_effective_detachment v where v.id = pg_temp.g(n)
$f$;

select pg_temp.mk(1, 'on_duty');                                                   -- active, no store: the gate hides the closed episode store
select pg_temp.mk(2, 'resigned');                                                  -- permanent-out, no store: keeps the last posting
select pg_temp.mk(3, 'dismissed');
select pg_temp.mk(4, 'on_sick_leave');                                             -- leave counts as active
select pg_temp.mk(5, 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000002');           -- active WITH a store: the store itself

select is(pg_temp.eff(1), '-|-', 'an ACTIVE store-less guard has NO effective store (the closed-episode store is no longer shown)');
select is(pg_temp.eff(4), '-|-', 'a store-less guard on leave has no effective store either');
select is(pg_temp.eff(2), 'd8d8d8d8-0000-4000-8000-000000000001|pgTAP VEG Closed', 'a RESIGNED store-less guard keeps their last posting (terminal employees keep their last store)');
select is(pg_temp.eff(3), 'd8d8d8d8-0000-4000-8000-000000000001|pgTAP VEG Closed', 'a DISMISSED store-less guard keeps their last posting');
select is(pg_temp.eff(5), 'd8d8d8d8-0000-4000-8000-000000000002|pgTAP VEG Open', 'a guard with a store shows that store, unchanged');
select is((select count(*)::int from public.v_employees_with_effective_detachment
            where effective_detachment_id = 'd8d8d8d8-0000-4000-8000-000000000001'), 2,
          'a filter on the closed store lists only the two permanent-out guards, not the active store-less one');
select ok((select 'security_invoker=true' = any (c.reloptions) from pg_class c where c.oid = 'public.v_employees_with_effective_detachment'::regclass),
          'the view keeps security_invoker = true');
select ok(has_table_privilege('authenticated', 'public.v_employees_with_effective_detachment', 'SELECT'), 'authenticated keeps SELECT');
select ok(not has_table_privilege('anon', 'public.v_employees_with_effective_detachment', 'SELECT'), 'anon has no SELECT');

select * from finish();
rollback;
