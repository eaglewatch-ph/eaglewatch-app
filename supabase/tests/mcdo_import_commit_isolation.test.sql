-- Isolation guard of public.mcdo_import_commit (migration 20270120110000, PR #3075 round-1 R1-B2). Same shape as super_admin_floor_isolation.test.sql.
-- The function takes an advisory lock and then re-reads the store list and the newest committed import. That only works under READ COMMITTED: under
-- REPEATABLE READ / SERIALIZABLE the reads keep the snapshot taken BEFORE the lock wait, so two confirms of different previews could both commit from the
-- same stale list. The function therefore refuses before taking the lock. Its OWN file because the isolation level can only be set before the first query
-- of a transaction; the READ COMMITTED path is proved by mcdo_import_commit.test.sql. Synthetic fixtures only; everything rolls back.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(3);

select is(current_setting('transaction_isolation'), 'repeatable read', 'setup: this file runs under REPEATABLE READ');

insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload) values ('a1a1a1a1-0000-4000-8000-0000000000f1', '2026Q4', 'preview', '[]'::jsonb);

set local role service_role;
select throws_ok($$ select public.mcdo_import_commit('a1a1a1a1-0000-4000-8000-0000000000f1', 'a2a2a2a2-0000-4000-8000-0000000000f1', 0, null, '[]', '[]', '[]', '{}', '{}', null, null, null) $$,
  'P0001', 'mcdo_import_commit must run under READ COMMITTED', 'REPEATABLE READ: a confirm that would otherwise commit is refused');
reset role;
select is((select status || '/' || coalesce(commit_attempt::text, 'none') from public.mcdo_store_imports where id = 'a1a1a1a1-0000-4000-8000-0000000000f1'), 'preview/none', 'the import is still an untouched preview');

select * from finish();
rollback;
