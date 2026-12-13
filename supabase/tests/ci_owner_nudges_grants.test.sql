-- Proof for migration 20270214120000_ci_owner_nudges: public.ci_owner_nudges (the Nudge owner log on critical incidents) is read and
-- written only by server actions after an admin gate, so it is service_role only. Executed as the real session roles (`set local role`)
-- against the fully replayed schema. Run by `supabase test db`.
--   catalog: RLS on, no policy, PUBLIC / anon / authenticated hold nothing (table or column level)
--   allow  : service_role inserts and reads a row; the timestamp defaults to now; the incident FK is enforced
--   deny   : authenticated and anon can neither select nor insert (42501 at the grant, not an RLS filter); service_role cannot update or delete
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

select ok((select relrowsecurity from pg_class where oid = 'public.ci_owner_nudges'::regclass), 'RLS is enabled on ci_owner_nudges');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'ci_owner_nudges'), 0, 'ci_owner_nudges has no policy');
select ok(not has_table_privilege('authenticated', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('authenticated', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'authenticated holds nothing on ci_owner_nudges (table or column level)');
select ok(not has_table_privilege('anon', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('anon', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'anon holds nothing on ci_owner_nudges (table or column level)');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where c.oid = 'public.ci_owner_nudges'::regclass and a.grantee = 0),
          0, 'PUBLIC holds nothing on ci_owner_nudges');
select ok(has_table_privilege('service_role', 'public.ci_owner_nudges', 'SELECT') and has_table_privilege('service_role', 'public.ci_owner_nudges', 'INSERT'),
          'service_role has SELECT and INSERT on ci_owner_nudges');
select ok(not has_table_privilege('service_role', 'public.ci_owner_nudges', 'UPDATE, DELETE, TRUNCATE'),
          'service_role cannot UPDATE, DELETE or TRUNCATE ci_owner_nudges (append-only log)');

-- A synthetic incident to point the log rows at (inserted as the table owner; rolled back with everything else).
do $$
declare v_cols text; v_sql text;
begin
  -- Only the NOT NULL columns without a default are filled, so the fixture survives later column additions.
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position),
         string_agg(case data_type
                      when 'uuid' then 'gen_random_uuid()'
                      when 'text' then quote_literal('pgtap')
                      when 'timestamp with time zone' then 'now()'
                      when 'date' then 'current_date'
                      when 'boolean' then 'false'
                      when 'integer' then '1'
                      when 'numeric' then '1'
                      when 'jsonb' then quote_literal('{}') || '::jsonb'
                      when 'ARRAY' then 'array[]::text[]'
                      else 'null' end, ', ' order by ordinal_position)
    into v_cols, v_sql
    from information_schema.columns
   where table_schema = 'public' and table_name = 'sa_critical_incidents'
     and is_nullable = 'NO' and column_default is null and is_generated = 'NEVER' and identity_generation is null;
  execute format('insert into public.sa_critical_incidents (id, %s) values (%L, %s)', v_cols, '00000000-0000-4000-8000-0000000c1a01', v_sql);
end $$;

-- ---- allow: service_role ----------------------------------------------------------------------------------------------------------------
set local role service_role;
insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
  values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002');
select is((select count(*)::int from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a01'), 1, 'service_role inserts and reads a row');
select ok((select nudged_at <= now() and nudged_at > now() - interval '1 minute' from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a01'),
          'a new row is stamped with the time it was written');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1aff', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '23503', null, 'service_role cannot log a nudge for an incident that does not exist');
reset role;

-- ---- deny: session roles ------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select throws_ok($$ select 1 from public.ci_owner_nudges $$, '42501', null, 'authenticated cannot select from ci_owner_nudges');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '42501', null, 'authenticated cannot insert into ci_owner_nudges');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.ci_owner_nudges $$, '42501', null, 'anon cannot select from ci_owner_nudges');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '42501', null, 'anon cannot insert into ci_owner_nudges');
reset role;

select * from finish();
rollback;
