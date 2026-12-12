-- Proof for migration 20261202100000_mcdo_send_hardening.sql (#2075 #2090 #2038). Run by `supabase test db`; everything rolls back,
-- synthetic fixtures only.
--   #2075 invalidate_mcdo_sends matches a UIR through stores.detachment_id when guard_uirs.detachment_id is null.
--   #2038 mcdo_held_counts_by_detachment: grouped held / no_store_link counts, same detachment resolution, service_role only.
--   #2090 mcdo_send_finish_attempt pauses sending in the same transaction when an uncertain reply makes the streak reach 2.
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

-- ---- fixtures ----------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values ('a9000000-0000-4000-8000-000000000004', 'pgtap-hard-guard@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('c9000000-0000-4000-8000-000000000001', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d9000000-0000-4000-8000-000000000001', 'pgTAP Hard D1', 'NCR', 'Pgtap City', 'c9000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d9000000-0000-4000-8000-000000000002', 'pgTAP Hard D2', 'NCR', 'Pgtap City', 'c9000000-0000-4000-8000-000000000001', '2025-01-01');
-- S1 is linked to D1, S2 to no detachment
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('59000000-0000-4000-8000-000000000001', 'pgTAP Hard S1', 'NCR', 'c9000000-0000-4000-8000-000000000001', 'd9000000-0000-4000-8000-000000000001'),
  ('59000000-0000-4000-8000-000000000002', 'pgTAP Hard S2', 'NCR', 'c9000000-0000-4000-8000-000000000001', null);
insert into public.employees (id, employee_type, user_id) values ('e9000000-0000-4000-8000-000000000002', 'guard', 'a9000000-0000-4000-8000-000000000004');
update public.mcdo_form_settings set mcdo_client_id = 'c9000000-0000-4000-8000-000000000001', new_enabled_at = null;

create function pg_temp.uir(n int) returns uuid language sql as $$ select ('b9000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.mk(n int, p_det uuid, p_store uuid) returns uuid language plpgsql as $$
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (pg_temp.uir(n), 'e9000000-0000-4000-8000-000000000002', 'a9000000-0000-4000-8000-000000000004', p_store, p_det,
          'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n);
  return pg_temp.uir(n);
end $$;

-- 1: no detachment of its own, store S1 -> D1.  2: detachment D1 itself.  3: D1 but held for another reason.  4: D2.
-- 5: no detachment, store S2 (no detachment) -> unresolvable.  6: D1 but not held.
select pg_temp.mk(1, null, '59000000-0000-4000-8000-000000000001');
select pg_temp.mk(2, 'd9000000-0000-4000-8000-000000000001', null);
select pg_temp.mk(3, 'd9000000-0000-4000-8000-000000000001', null);
select pg_temp.mk(4, 'd9000000-0000-4000-8000-000000000002', null);
select pg_temp.mk(5, null, '59000000-0000-4000-8000-000000000002');
select pg_temp.mk(6, 'd9000000-0000-4000-8000-000000000001', null);
update public.uir_mcdo_sends set state = 'held', hold_reasons = array['no_store_link'] where uir_id in (pg_temp.uir(1), pg_temp.uir(2), pg_temp.uir(4), pg_temp.uir(5));
update public.uir_mcdo_sends set state = 'held', hold_reasons = array['held_type'] where uir_id = pg_temp.uir(3);

-- ===== #2038 held counts =================================================================================================
select is((public.mcdo_held_counts_by_detachment() ->> 'd9000000-0000-4000-8000-000000000001')::int, 2,
          'held counts: D1 = its own row + the row that reaches D1 through its store');
select is((public.mcdo_held_counts_by_detachment() ->> 'd9000000-0000-4000-8000-000000000002')::int, 1, 'held counts: D2 = 1');
select is((select count(*)::int from jsonb_object_keys(public.mcdo_held_counts_by_detachment())), 2,
          'held counts: only the two detachments (other-reason, unresolvable and not-held rows are not counted)');
select is(jsonb_typeof(public.mcdo_held_counts_by_detachment()), 'object', 'held counts: one jsonb object (a single value, not a capped row set)');

-- ===== #2075 invalidate through stores.detachment_id =====================================================================
select is(public.invalidate_mcdo_sends(null, 'd9000000-0000-4000-8000-000000000002', null, 'test'), 1, 'invalidate: D2 touches only its own row');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(1)), 'held', 'invalidate: a D2 call leaves the D1 store-resolved row alone');
select is(public.invalidate_mcdo_sends(null, 'd9000000-0000-4000-8000-000000000001', null, 'test') >= 2, true, 'invalidate: D1 touches the direct row AND the store-resolved row');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(1)), 'received', 'invalidate: the UIR with no detachment of its own is sent back through the classifier (#2075)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(2)), 'received', 'invalidate: the directly-linked row too');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uir(5)), 'held', 'invalidate: a row whose store has no detachment is never matched');
select is((public.mcdo_held_counts_by_detachment() ->> 'd9000000-0000-4000-8000-000000000001') is null, true, 'held counts: D1 is empty once released');

-- ===== #2090 pause in the finish transaction =============================================================================
create function pg_temp.attempt(n int) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform pg_temp.mk(n, 'd9000000-0000-4000-8000-000000000001', null);
  update public.uir_mcdo_sends set state = 'sending', claim_id = 'c9a10000-0000-4000-8000-000000000001', claimed_at = now() where uir_id = pg_temp.uir(n);
  insert into public.uir_mcdo_attempts (uir_id, target, claim_id, lease_owner, input_rev, payload, payload_hash, definition_hash, mapping_version, phase)
  values (pg_temp.uir(n), 'mcdo', 'c9a10000-0000-4000-8000-000000000001', 'e9a00000-0000-4000-8000-000000000001', 1, '{}'::jsonb, 'ph', 'dh', 1, 'dispatching')
  returning id into v;
  return v;
end $$;
update public.mcdo_form_settings set send_paused_at = null, send_paused_reason = null, consecutive_uncertain = 0;
select public.mcdo_send_finish_attempt(pg_temp.attempt(21), 'uncertain', null, null);
select is((select consecutive_uncertain || '/' || (send_paused_at is null)::text from public.mcdo_form_settings), '1/true', 'finish: one uncertain reply counts but does not pause');
select public.mcdo_send_finish_attempt(pg_temp.attempt(22), 'uncertain', null, null);
select is((select consecutive_uncertain || '/' || (send_paused_at is not null)::text || '/' || send_paused_reason from public.mcdo_form_settings), '2/true/uncertain_streak',
          'finish: the second uncertain reply pauses sending in the same call (#2090)');
update public.mcdo_form_settings set send_paused_at = now() - interval '1 hour', send_paused_reason = 'form_changed', consecutive_uncertain = 1;
select public.mcdo_send_finish_attempt(pg_temp.attempt(23), 'uncertain', null, null);
select is((select send_paused_reason from public.mcdo_form_settings), 'form_changed', 'finish: an existing pause keeps its own reason (first writer wins)');
update public.mcdo_form_settings set send_paused_at = null, send_paused_reason = null, consecutive_uncertain = 5;
select public.mcdo_send_finish_attempt(pg_temp.attempt(24), 'rejected', 400, null);
select is((select (send_paused_at is null)::text from public.mcdo_form_settings), 'true', 'finish: only an uncertain reply pauses (a rejected one leaves the pause to the sender)');

-- ===== grants ===========================================================================================================
select is(has_function_privilege('anon', 'public.mcdo_held_counts_by_detachment()', 'execute') or has_function_privilege('authenticated', 'public.mcdo_held_counts_by_detachment()', 'execute'),
          false, 'held counts: not executable by anon or authenticated');
select is((select count(*)::int from pg_proc p, lateral aclexplode(p.proacl) a where p.oid = 'public.mcdo_held_counts_by_detachment()'::regprocedure and a.grantee = 0), 0, 'held counts: no PUBLIC grant');
select is(has_function_privilege('service_role', 'public.mcdo_held_counts_by_detachment()', 'execute'), true, 'held counts: service_role can execute');
select is((select count(*)::int from unnest((select proconfig from pg_proc where oid = 'public.mcdo_held_counts_by_detachment()'::regprocedure)) c where c = 'search_path=public, pg_temp'), 1, 'held counts: search_path is pinned');
set local role authenticated;
select throws_ok($$ select public.mcdo_held_counts_by_detachment() $$, '42501', null, 'held counts: authenticated is refused');
reset role;

select * from finish();
rollback;
