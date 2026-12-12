-- Proof for migration 20261219100000 part 3 (PR B item 32): ias_records.source_type accepts 'deviation_action' and at most ONE live IAS row
-- exists per deviation (partial unique index on source_id). Run by `supabase test db`; everything rolls back; synthetic fixtures only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(10);

insert into auth.users (id, email, aud, role) values
  ('26400000-0000-4000-8000-0000000000a1', 'pgtap-ias-dev@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.employees (id, employee_type, full_name, guard_code) values
  ('26400000-0000-4000-8000-0000000000b1', 'guard', 'IAS DEV Guard', 'IASDEV-1');

create function pg_temp.ias(p_blotter text, p_type text, p_source uuid) returns text language plpgsql as $$
begin
  insert into public.ias_records (guard_id, filed_by, blotter_case_no, source_type, source_id)
  values ('26400000-0000-4000-8000-0000000000b1', '26400000-0000-4000-8000-0000000000a1', p_blotter, p_type, p_source);
  return 'ok';
exception when others then return sqlstate; end $$;

select is(pg_temp.ias('PGTAP-IAS-1', 'deviation_action', '26400000-0000-4000-8000-0000000000c1'), 'ok', 'CHECK accepts source_type deviation_action');
select is(pg_temp.ias('PGTAP-IAS-2', 'deviation_action', '26400000-0000-4000-8000-0000000000c1'), '23505', 'a second IAS for the same deviation is refused (unique index)');
select is(pg_temp.ias('PGTAP-IAS-3', 'deviation_action', '26400000-0000-4000-8000-0000000000c2'), 'ok', 'a different deviation id is fine');
select is(pg_temp.ias('PGTAP-IAS-4', 'standalone', null), 'ok', 'standalone with a NULL source_id still works');
select is(pg_temp.ias('PGTAP-IAS-5', 'standalone', null), 'ok', '... any number of them (the index is partial)');
select is(pg_temp.ias('PGTAP-IAS-6', 'not_a_type', null), '23514', 'an unknown source_type is still refused by the CHECK');
select is(pg_temp.ias('PGTAP-IAS-7', 'post_inspection_finding', '26400000-0000-4000-8000-0000000000c1'), 'ok', 'the other source types keep working and share no uniqueness with deviation_action');
select is((select count(*)::int from pg_constraint
            where conname = 'ias_records_source_type_check'
              and pg_get_constraintdef(oid) ~ 'biometric_violation.*extension_review.*unmanned_post.*standalone.*single_post_recon.*arrival_soundoff_chronic.*awol_case.*post_inspection_finding.*deviation_action'), 1,
          'the CHECK keeps all eight earlier values and adds deviation_action');
select ok((select indexdef from pg_indexes where schemaname = 'public' and indexname = 'ias_records_deviation_action_source_uniq')
            like '%WHERE (source_type = ''deviation_action''::text)%', 'the unique index is partial on deviation_action');
select is((select count(*)::int from pg_indexes where schemaname = 'public' and indexname = 'ias_records_deviation_action_source_uniq' and indexdef like 'CREATE UNIQUE INDEX%(source_id)%'), 1,
          'the unique index is on source_id');

select * from finish();
rollback;
