-- Proof for the DAR payroll-claims rule (supabase/migrations/20270116210000_dar_payroll_claims.sql), run by `supabase test db` on the
-- replayed schema. Everything rolls back; synthetic fixtures only (ids dc...). The two-session races are the arms in scripts/sql-arms/20270116210000-dar-payroll-claims.mjs.
--
-- Under test: public.dar_payroll_claims (one row per payroll-claiming DAR line, UNIQUE(guard_id, work_date) DEFERRABLE INITIALLY
-- DEFERRED) kept by the AFTER trigger dar_payroll_claims_sync_trg on dar_entries; the frozen propagates_to_dtr flag; the closed grants.
-- A line claims iff guard_id IS NOT NULL AND draft_or_submitted <> 'draft' AND dar_code_propagates_to_dtr(status_code).
--
-- Why each test exists (the production failure it catches):
--   insert_submitted_claims / draft_to_submitted / guard_change / to_draft / delete / to_borrowed / post_change : the list drifts from dar_entries
--   draft, borrowed, unmanned : a line that claims nothing is counted and blocks another site
--   second_site_refused       : two sites both pay the same guard-day (the whole point)
--   swap                      : a guard swap between two posts in ONE statement is refused (anti-goal 1)
--   identity_edit_touches_nothing : a holder-side time/photo edit takes locks / rewrites the claim and can deadlock an open attempt (Fable F1)
--   code_flag_frozen          : a status-code flag edit leaves lines with no claim (Codex finding 3)
--   trigger_order             : the claims trigger fires AFTER the DTR trigger -> lock cycle (Codex finding 4)
--   parity                    : any drift, both directions
--   deny_*                    : a browser session reads or writes the claim list
begin;
create extension if not exists pgtap with schema extensions;
select plan(33);

create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('dc200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('dc400000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.p(n int) returns uuid language sql immutable as $$ select ('dc500000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('dc600000-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;

-- run one statement, force the deferred checks NOW, then put them back to deferred; 'ok' or '<sqlstate>:<constraint>'
create function pg_temp.chk(p_sql text) returns text language plpgsql as $$
declare c text;
begin
  execute p_sql;
  execute 'set constraints all immediate';
  execute 'set constraints all deferred';
  return 'ok';
exception when others then
  get stacked diagnostics c = constraint_name;
  return sqlstate || ':' || coalesce(c, '');
end $$;
-- SQLSTATE of running a statement as the current role
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
grant execute on function pg_temp.g(int), pg_temp.d(int), pg_temp.p(int), pg_temp.e(int), pg_temp.chk(text), pg_temp.st(text) to public;

insert into public.employees (id, employee_type, status, full_name)
  select pg_temp.g(n), 'guard', 'on_duty', 'ZZ DC Guard ' || n from generate_series(1, 4) n;
insert into public.detachments (id, name, area, city, is_dar_enabled) values
  (pg_temp.d(1), 'ZZ DC Site A', 'NCR', 'Test', true),
  (pg_temp.d(2), 'ZZ DC Site B', 'NCR', 'Test', true);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  (pg_temp.p(1), pg_temp.d(1), 'ZZ1', 'ZZ DC A post 1', 1),
  (pg_temp.p(2), pg_temp.d(1), 'ZZ2', 'ZZ DC A post 2', 2),
  (pg_temp.p(3), pg_temp.d(2), 'ZZ3', 'ZZ DC B post 1', 1),
  (pg_temp.p(4), pg_temp.d(2), 'ZZ4', 'ZZ DC B post 2', 2),
  (pg_temp.p(5), pg_temp.d(1), 'ZZ5', 'ZZ DC A post 3', 3);

set constraints all deferred;

-- ---- what a claim is ---------------------------------------------------------------------------------------------------------------
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(1), pg_temp.d(1), pg_temp.p(1), '2031-01-15', 'DS', pg_temp.g(1), '2031-01-15 08:00:00+08', '2031-01-15 20:00:00+08', 'present', 'submitted');
select is((select count(*)::int from public.dar_payroll_claims where guard_id = pg_temp.g(1) and work_date = '2031-01-15'
             and dar_entry_id = pg_temp.e(1) and detachment_id = pg_temp.d(1) and post_id = pg_temp.p(1) and shift = 'DS'), 1,
  'insert_submitted_claims: a submitted present line claims its guard-day with its site, post and shift');

insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted) values
  (pg_temp.e(2), pg_temp.d(1), pg_temp.p(2), '2031-01-15', 'DS', pg_temp.g(2), 'present', 'draft'),
  (pg_temp.e(3), pg_temp.d(1), pg_temp.p(2), '2031-01-15', 'NS', pg_temp.g(3), 'BORROWED', 'submitted'),
  (pg_temp.e(4), pg_temp.d(1), pg_temp.p(1), '2031-01-15', 'NS', null,         'present',  'submitted');
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(2)), 0, 'draft_no_claim: a draft line claims nothing');
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(3)), 0, 'borrowed_no_claim: a BORROWED line claims nothing (the guard stands a post elsewhere)');
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(4)), 0, 'unmanned_no_claim: a line with no guard claims nothing');

-- draft -> submitted starts claiming
update public.dar_entries set draft_or_submitted = 'submitted', time_in = '2031-01-15 08:00:00+08', time_out = '2031-01-15 20:00:00+08' where id = pg_temp.e(2);
select is((select guard_id from public.dar_payroll_claims where dar_entry_id = pg_temp.e(2)), pg_temp.g(2), 'draft_to_submitted: promoting a draft creates the claim');

-- ---- the refusal ---------------------------------------------------------------------------------------------------------------------
select is(pg_temp.chk($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(5), pg_temp.d(2), pg_temp.p(3), '2031-01-15', 'DS', pg_temp.g(1), '2031-01-15 08:00:00+08', '2031-01-15 20:00:00+08', 'present', 'submitted')$q$),
  '23505:dar_payroll_claims_guard_day_key', 'second_site_refused: a second site claiming the same guard-day fails 23505 on the named constraint');
select is((select count(*)::int from public.dar_entries where id = pg_temp.e(5)), 0, 'second_site_refused: the refused line was rolled back with it');
select is(pg_temp.chk($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values (pg_temp.e(6), pg_temp.d(2), pg_temp.p(3), '2031-01-15', 'DS', pg_temp.g(1), 'present', 'draft')$q$),
  'ok', 'a DRAFT line for the same guard-day at another site is not a claim and saves');
-- the same site, a second post, same guard-day is a claim too (one claim per guard-day, whoever holds it)
select is(pg_temp.chk($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(7), pg_temp.d(1), pg_temp.p(5), '2031-01-15', 'DS', pg_temp.g(1), '2031-01-15 08:00:00+08', '2031-01-15 20:00:00+08', 'present', 'submitted')$q$),
  '23505:dar_payroll_claims_guard_day_key', 'the same guard on a second post of the same site is refused as well');

-- ---- swap in ONE statement ----------------------------------------------------------------------------------------------------------
select is(pg_temp.chk($q$update public.dar_entries set guard_id = case id when pg_temp.e(1) then pg_temp.g(2) else pg_temp.g(1) end
                         where id in (pg_temp.e(1), pg_temp.e(2))$q$), 'ok', 'swap: two guards swapped between two posts in one statement is accepted');
select is((select guard_id from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), pg_temp.g(2), 'swap: post 1 now claims guard 2');
select is((select guard_id from public.dar_payroll_claims where dar_entry_id = pg_temp.e(2)), pg_temp.g(1), 'swap: post 2 now claims guard 1');

-- ---- edits keep the list in step ------------------------------------------------------------------------------------------------------
create temp table claim_ctid as select dar_entry_id, ctid::text as c from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1);
update public.dar_entries set time_in = '2031-01-15 07:00:00+08', photo_urls = array['x'] where id = pg_temp.e(1);
select is((select ctid::text from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), (select c from claim_ctid),
  'identity_edit_touches_nothing: a time/photo edit that keeps guard, day, site, post, shift does not rewrite the claim');

update public.dar_entries set post_id = pg_temp.p(5), shift = 'NS' where id = pg_temp.e(1);
select is((select post_id::text || shift from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), pg_temp.p(5)::text || 'NS',
  'post_change: moving the line to another post/shift rewrites the claim to match');

update public.dar_entries set guard_id = pg_temp.g(3) where id = pg_temp.e(1);
select is((select count(*)::int from public.dar_payroll_claims where guard_id = pg_temp.g(2) and dar_entry_id = pg_temp.e(1)), 0, 'guard_change_moves_claim: the old guard is released');
select is((select guard_id from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), pg_temp.g(3), 'guard_change_moves_claim: the new guard is claimed');

update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1);
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), 0, 'to_draft_drops_claim: demoting to draft releases the guard-day');

update public.dar_entries set draft_or_submitted = 'amended', status_code = 'present' where id = pg_temp.e(1);
update public.dar_entries set status_code = 'BORROWED' where id = pg_temp.e(1);
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(1)), 0, 'to_borrowed_drops_claim: re-statusing to BORROWED releases the guard-day');

delete from public.dar_entries where id = pg_temp.e(2);
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(2)), 0, 'delete_drops_claim: deleting the line releases the guard-day');

-- ---- the frozen status-code flag ------------------------------------------------------------------------------------------------------
select is(pg_temp.st($q$update public.dar_status_codes set propagates_to_dtr = true where code = 'BORROWED'$q$), '55000',
  'code_flag_frozen: changing propagates_to_dtr is refused (55000)');
select is(pg_temp.st($q$update public.dar_status_codes set propagates_to_dtr = false where code = 'present'$q$), '55000',
  'code_flag_frozen: refused in the other direction too');
select is(pg_temp.st($q$update public.dar_status_codes set label = label where code = 'present'$q$), 'ok', 'code_flag_frozen: other columns stay editable');
select is(pg_temp.st($q$update public.dar_status_codes set propagates_to_dtr = propagates_to_dtr where code = 'present'$q$), 'ok', 'code_flag_frozen: writing the same flag value is not a change');

-- ---- shape of the machinery ------------------------------------------------------------------------------------------------------------
select ok((select condeferrable and condeferred from pg_constraint where conname = 'dar_payroll_claims_guard_day_key'),
  'the unique key is DEFERRABLE INITIALLY DEFERRED (a one-statement swap needs it)');
select ok((select array_position(array_agg(tgname::text order by tgname::text), 'dar_payroll_claims_sync_trg')
                < array_position(array_agg(tgname::text order by tgname::text), 'upsert_dtr_from_dar_trg')
             from pg_trigger where tgrelid = 'public.dar_entries'::regclass and not tgisinternal and tgname in ('dar_payroll_claims_sync_trg', 'upsert_dtr_from_dar_trg')),
  'trigger_order: the claims trigger fires before the DTR trigger (same-event AFTER triggers run in name order)');
select is((select count(*)::int from pg_trigger where tgrelid = 'public.dar_entries'::regclass and tgname = 'dar_payroll_claims_predelete_trg' and not tgisinternal), 1,
  'a BEFORE DELETE trigger takes the guard-day lock before the cascade removes the claim');

-- ---- parity, both directions -----------------------------------------------------------------------------------------------------------
select is((select count(*)::int from public.dar_entries e
            where public.dar_line_claims_payroll(e.guard_id, e.draft_or_submitted, e.status_code)
              and not exists (select 1 from public.dar_payroll_claims c where c.dar_entry_id = e.id and c.guard_id = e.guard_id and c.work_date = e.work_date
                                 and c.detachment_id = e.detachment_id and c.post_id = e.post_id and c.shift = e.shift)), 0,
  'parity: every claiming line has its claim');
select is((select count(*)::int from public.dar_payroll_claims c
            where not exists (select 1 from public.dar_entries e where e.id = c.dar_entry_id and e.guard_id = c.guard_id and e.work_date = c.work_date
                                 and e.detachment_id = c.detachment_id and e.post_id = c.post_id and e.shift = c.shift
                                 and public.dar_line_claims_payroll(e.guard_id, e.draft_or_submitted, e.status_code))), 0,
  'parity: every claim has its claiming line');

-- ---- who can read / write the list --------------------------------------------------------------------------------------------------------
select ok(not has_table_privilege('authenticated', 'public.dar_payroll_claims', 'select') and not has_table_privilege('anon', 'public.dar_payroll_claims', 'select'),
  'deny_*: browser roles hold no privilege on the claim list');
select ok(has_table_privilege('service_role', 'public.dar_payroll_claims', 'select')
          and not has_table_privilege('service_role', 'public.dar_payroll_claims', 'insert')
          and not has_table_privilege('service_role', 'public.dar_payroll_claims', 'update')
          and not has_table_privilege('service_role', 'public.dar_payroll_claims', 'delete')
          and not has_table_privilege('service_role', 'public.dar_payroll_claims', 'truncate'),
  'service_role may read the list and nothing else (a write by hand would fake a claim)');
set local role authenticated;
select is(pg_temp.st('select count(*) from public.dar_payroll_claims'), '42501', 'deny_authenticated: SELECT is refused');
reset role;
set local role anon;
select is(pg_temp.st('select count(*) from public.dar_payroll_claims'), '42501', 'deny_anon: SELECT is refused');
reset role;
set local role service_role;
select is(pg_temp.st('select count(*) from public.dar_payroll_claims'), 'ok', 'allow_service_role: SELECT works');
reset role;

select * from finish();
rollback;
