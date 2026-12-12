-- Proof for the clash record / office list / admin decision / the move when B files (supabase/migrations/20270116210000_dar_payroll_claims.sql, part 2), run by `supabase test db`.
-- Real session roles (`set local role` + request.jwt.claims). Everything rolls back; synthetic fixtures only (ids dc...).
-- ONE transaction for the whole file, so every worked example uses its OWN guard-day (guard 100+n on 2032-01-01 + n); an arm that asserts a commit-time (deferred)
-- outcome flushes with `set constraints all immediate`. Arms whose point is "a LATER transaction after the move" (final_*, keep_after_move, ...) run in
-- scripts/sql-arms/20270116210000-dar-payroll-claims.mjs with real commits.
--
-- Why each test exists (the production failure it catches):
--   record_*                  : a repeat attempt makes a second row / a same-site, holder-less or pending-to-this-site attempt lands on the office list
--   auto_close_*              : a clash closes on a TEMPORARY claim (added then removed in one tx) or stays open after the site really saved
--   authenticated_submit_commits : the deferred auto-close runs as the supervisor's session role at COMMIT and cannot write the clash table
--   decide_attempt            : Count at B must change NO pay (A keeps the hours), notify B's supervisor, audit resolved_by = the real user
--   move_*                    : B's save leaves two claims or none, the wrong DTR cell, an incomplete line, a closed payroll period changed without an Allow
--   allow_*                   : Allow bound to the wrong sites, re-stamped on a repeat click, or open to a non-editor
--   keep_* / supersede_* / close_* : Keep at A after A dropped the guard, a stale Keep, a notice lost or sent twice
--   resolve_* / deny_*        : stale dialogs, double click, NULL args that skip guards, a vanished recipient, a view-only admin / supervisor / anon deciding
--   governance (decided_* / override_*) : a third site or the site the office did not choose claiming the guard-day; an admin amend unable to undo the decision
begin;
create extension if not exists pgtap with schema extensions;
select plan(319);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('dc100000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('dc200000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('dc400000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.p(n int) returns uuid language sql immutable as $$ select ('dc500000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('dc600000-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.dd(n int) returns date language sql immutable as $$ select '2032-01-01'::date + n $$;
create function pg_temp.tm(n int, h int) returns timestamptz language sql immutable as $$ select (('2032-01-01'::date + n)::timestamp at time zone 'Asia/Manila') + make_interval(hours => h) $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.dt(p_sql text) returns text language plpgsql as $$ declare d text; begin execute p_sql; return 'ok';
  exception when others then get stacked diagnostics d = pg_exception_detail; return sqlstate || '|' || coalesce(d, ''); end $$;
-- the decision RPC as a real session: who = 1 admin(edit) 2 admin(view-only) 3 supervisor 4 SA 5 admin(no Manhour) 6 admin(edit, deleted later), 0 = anon. Returns the jsonb text or the SQLSTATE.
-- hmode: 'live' = the holder line the list would send, 'null' = the dialog showed none, else a uuid. ver NULL = the clash's current version.
create function pg_temp.resg(p_guard uuid, how text, closed uuid[] default null, hmode text default 'live', ver int default null, who int default 1, nullver boolean default false) returns text language plpgsql as $$
declare c uuid; v int; dte date; h uuid; r text;
begin
  select x.id, x.version, x.work_date into c, v, dte from public.dar_claim_clashes x where x.guard_id = p_guard order by (x.resolved_at is null) desc, x.first_attempt_at desc, x.id desc limit 1;
  if hmode = 'live' then select k.dar_entry_id into h from public.dar_payroll_claims k where k.guard_id = p_guard and k.work_date = dte;
  elsif hmode <> 'null' then h := hmode::uuid; end if;
  execute 'set local role ' || case when who = 0 then 'anon' else 'authenticated' end;
  perform set_config('request.jwt.claims', case when who = 0 then '' else '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}' end, true);
  begin r := public.dar_resolve_claim_clash(c, how, case when nullver then null else coalesce(ver, v) end, h, closed)::text; exception when others then r := sqlstate; end;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true);
  return r;
end $$;
create function pg_temp.rg(p_guard uuid, how text, closed uuid[] default null, hmode text default 'live', ver int default null, who int default 1) returns text language sql as $$
  select case when r like '{%' then r::jsonb ->> 'resolution' else r end from (select pg_temp.resg(p_guard, how, closed, hmode, ver, who) as r) q $$;
create function pg_temp.res(n int, how text, closed uuid[] default null, hmode text default 'live', ver int default null, who int default 1) returns text language sql as $$
  select pg_temp.rg(pg_temp.g(100 + n), how, closed, hmode, ver, who) $$;
create function pg_temp.cid(g uuid) returns uuid language sql security definer as $$ select id from public.dar_claim_clashes where guard_id = g and resolved_at is null limit 1 $$;
create function pg_temp.cver(g uuid) returns int language sql security definer as $$ select version from public.dar_claim_clashes where guard_id = g and resolved_at is null limit 1 $$;
create function pg_temp.newest(n int) returns uuid language sql security definer as $$ select id from public.dar_claim_clashes where guard_id = pg_temp.g(100 + n) order by first_attempt_at desc, id desc limit 1 $$;
-- one world: guard 100+n holds 2032-01-01+n at site A (post 1), and site B's refused attempt is recorded (open clash). shift: DS or NS.
create function pg_temp.w(n int, sh text default 'DS') returns void language plpgsql as $$ begin
  insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(100 + n), 'guard', 'on_duty', 'ZZ DC Guard ' || (100 + n));
  insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
    values (pg_temp.e(1000 + n), pg_temp.d(1), pg_temp.p(1), pg_temp.dd(n), sh, pg_temp.g(100 + n), pg_temp.tm(n, case when sh = 'NS' then 20 else 8 end), pg_temp.tm(n, case when sh = 'NS' then 32 else 20 end), 'present', 'submitted');
  perform public.dar_record_claim_clash(pg_temp.g(100 + n), pg_temp.dd(n), pg_temp.d(2), pg_temp.p(3), sh, 'present', null, null, pg_temp.u(3), 'submit');
end $$;
-- B files the guard (a signed line at B). who: a real session (3 = B's supervisor, 1 = admin, ...), NULL = plain SQL. Returns 'ok' or sqlstate|detail.
create function pg_temp.bf(n int, who int default null, post int default 3, tin boolean default true, tout boolean default true, status text default 'present', sh text default 'DS', eid int default null, uby int default 3) returns text language plpgsql as $$
declare r text; begin
  if who is not null then execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true); end if;
  r := pg_temp.dt(format('insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted, updated_by_user_id) values (%L, %L, %L, %L, %L, %L, %s, %s, %L, ''submitted'', %L)',
    pg_temp.e(coalesce(eid, 2000 + n)), pg_temp.d(2), pg_temp.p(post), pg_temp.dd(n), sh, pg_temp.g(100 + n),
    case when tin then quote_literal(pg_temp.tm(n, case when sh = 'NS' then 20 else 8 end)::text) else 'null' end,
    case when tout then quote_literal(pg_temp.tm(n, case when sh = 'NS' then 32 else 20 end)::text) else 'null' end, status, pg_temp.u(uby)));
  if who is not null then execute 'reset role'; perform set_config('request.jwt.claims', '', true); end if;
  return r; end $$;
-- Count at B (pending) and the commit-time flush
create function pg_temp.upcnt(p_sql text) returns int language plpgsql as $$ declare r int; begin execute p_sql; get diagnostics r = row_count; return r; end $$;
grant execute on function pg_temp.upcnt(text) to public;
create function pg_temp.dec(n int) returns text language sql as $$ select pg_temp.res(n, 'attempt') $$;
create function pg_temp.flush() returns text language plpgsql as $$ begin set constraints all immediate; set constraints all deferred; return 'ok'; exception when others then return sqlstate; end $$;
create function pg_temp.claimat(n int) returns text language sql security definer as $$
  select coalesce((select string_agg(detachment_id::text, ',') from public.dar_payroll_claims where guard_id = pg_temp.g(100 + n) and work_date = pg_temp.dd(n)), 'none') $$;
create function pg_temp.cell(n int) returns text language sql security definer as $$
  select coalesce((select detachment_id::text || '|' || coalesce(to_char(time_in at time zone 'Asia/Manila', 'HH24:MI'), '-') || '|' || coalesce(to_char(time_out at time zone 'Asia/Manila', 'HH24:MI'), '-') || '|' || coalesce(hours_worked::text, '-')
    from public.dtr_entries where guard_id = pg_temp.g(100 + n) and work_date = pg_temp.dd(n)), 'none') $$;
create function pg_temp.aline(n int) returns text language sql security definer as $$ select status_code || ':' || draft_or_submitted || ':' || coalesce(updated_by_user_id::text, '-') from public.dar_entries where id = pg_temp.e(1000 + n) $$;
create function pg_temp.notices(n int, outcome text default null) returns int language sql security definer as $$
  select count(*)::int from public.notifications where kind = 'dar.claim_clash_decided' and related_guard_id = pg_temp.g(100 + n) and (outcome is null or payload ->> 'outcome' = outcome) $$;
create function pg_temp.nsite(n int, who int, outcome text, site text) returns int language sql security definer as $$
  select count(*)::int from public.notifications where kind = 'dar.claim_clash_decided' and related_guard_id = pg_temp.g(100 + n) and recipient_id = pg_temp.u(who) and payload ->> 'outcome' = outcome and payload ->> 'site_name' = site $$;
grant execute on function pg_temp.nsite(int, int, text, text) to public;
create function pg_temp.cl(n int) returns public.dar_claim_clashes language sql security definer as $$ select * from public.dar_claim_clashes where guard_id = pg_temp.g(100 + n) order by first_attempt_at desc, id desc limit 1 $$;
create function pg_temp.bells(n int) returns int language sql security definer as $$
  select count(*)::int from public.admin_notifications where type = 'dar.claim_clash' and resource_id in (select id from public.dar_claim_clashes where guard_id = pg_temp.g(100 + n)) $$;
create function pg_temp.listcount(n int, kind text default null) returns int language plpgsql as $$ declare r int; begin
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1)::text || '","role":"authenticated"}', true);
  select count(*)::int into r from public.dar_open_claim_clashes() l where l.guard_id = pg_temp.g(100 + n) and (kind is null or l.row_kind = kind);
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
create function pg_temp.listrow(n int, kind text) returns jsonb language plpgsql as $$ declare r jsonb; begin
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1)::text || '","role":"authenticated"}', true);
  select to_jsonb(l) into r from public.dar_open_claim_clashes() l where l.guard_id = pg_temp.g(100 + n) and l.row_kind = kind limit 1;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
grant execute on function pg_temp.u(int), pg_temp.g(int), pg_temp.d(int), pg_temp.p(int), pg_temp.e(int), pg_temp.dd(int), pg_temp.tm(int, int), pg_temp.st(text), pg_temp.dt(text),
  pg_temp.resg(uuid, text, uuid[], text, int, int, boolean), pg_temp.rg(uuid, text, uuid[], text, int, int), pg_temp.res(int, text, uuid[], text, int, int),
  pg_temp.cid(uuid), pg_temp.cver(uuid), pg_temp.newest(int), pg_temp.w(int, text), pg_temp.bf(int, int, int, boolean, boolean, text, text, int, int), pg_temp.dec(int), pg_temp.flush(),
  pg_temp.claimat(int), pg_temp.cell(int), pg_temp.aline(int), pg_temp.notices(int, text), pg_temp.cl(int), pg_temp.bells(int), pg_temp.listcount(int, text), pg_temp.listrow(int, text) to public;

-- users: 1 admin with Manhour edit · 2 admin VIEW-only on Manhour · 3 supervisor of B (the blocked one) · 4 SA · 5 admin denied Manhour entirely · 6 admin with Manhour edit (deleted in move_decider_deleted)
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-dc-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour']    where id in (pg_temp.u(1), pg_temp.u(6));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = pg_temp.u(2);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(3);
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id = pg_temp.u(4);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(5);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('deployment', 'manhour', 'write'), ('materials', 'manhour', 'all') on conflict do nothing;
insert into public.detachments (id, name, area, city, is_dar_enabled) values
  (pg_temp.d(1), 'ZZ DC Site A', 'NCR', 'Test', true), (pg_temp.d(2), 'ZZ DC Site B', 'NCR', 'Test', true), (pg_temp.d(3), 'ZZ DC Site C', 'NCR', 'Test', true);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  (pg_temp.p(1), pg_temp.d(1), 'ZA', 'ZZ DC A post', 1), (pg_temp.p(2), pg_temp.d(1), 'ZA2', 'ZZ DC A post 2', 2),
  (pg_temp.p(3), pg_temp.d(2), 'ZB', 'ZZ DC B post', 1), (pg_temp.p(4), pg_temp.d(2), 'ZB2', 'ZZ DC B post 2', 2),
  (pg_temp.p(5), pg_temp.d(3), 'ZC', 'ZZ DC C post', 1);
insert into public.employees (id, employee_type, status, full_name) select pg_temp.g(n), 'guard', 'on_duty', 'ZZ DC Guard ' || n from generate_series(1, 15) n;
insert into public.employees (id, employee_type, status, user_id, full_name) values (pg_temp.g(20), 'supervisor', 'on_duty', pg_temp.u(3), 'ZZ DC B Supervisor');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(2), pg_temp.g(20), 'Detachment Commander');
-- payroll batches / periods (2032 worked examples): A -> batch 992, B -> 993, C -> 994; each example inserts its own one-day period
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values
  ('dc700000-0000-4000-8000-000000000002', 992, 1, 31, 1, 1), ('dc700000-0000-4000-8000-000000000003', 993, 1, 31, 1, 1), ('dc700000-0000-4000-8000-000000000004', 994, 1, 31, 1, 1);
update public.detachments set batch_id = 'dc700000-0000-4000-8000-000000000002' where id = pg_temp.d(1);
update public.detachments set batch_id = 'dc700000-0000-4000-8000-000000000003' where id = pg_temp.d(2);
update public.detachments set batch_id = 'dc700000-0000-4000-8000-000000000004' where id = pg_temp.d(3);
create function pg_temp.period(n int, site int, st text) returns void language sql as $$
  insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status)
  select 'ZZ-DC-' || n || '-' || site || '-' || st, pg_temp.dd(n), pg_temp.dd(n), batch_id, st from public.detachments where id = pg_temp.d(site) $$;
grant execute on function pg_temp.period(int, int, text) to public;
set constraints all deferred;
-- legacy holder lines at A: guards 1..9 (one per guard)
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
select pg_temp.e(n), pg_temp.d(1), pg_temp.p(1 + (n % 2)), ('2031-01-15'::date + (n / 2)), 'DS', pg_temp.g(n),
       ('2031-01-15'::date + (n / 2))::timestamp at time zone 'Asia/Manila' + interval '8 hours', ('2031-01-15'::date + (n / 2))::timestamp at time zone 'Asia/Manila' + interval '20 hours', 'present', 'submitted'
  from generate_series(1, 9) n;

create function pg_temp.rec(g int, via text default 'submit', att_by uuid default null) returns text language plpgsql as $$
declare r record; begin
  select * into r from public.dar_record_claim_clash(pg_temp.g(g), (select work_date from public.dar_entries where id = pg_temp.e(g)), pg_temp.d(2), pg_temp.p(3), 'DS', 'present',
       '2031-01-15 08:00:00+08', '2031-01-15 20:00:00+08', coalesce(att_by, pg_temp.u(3)), via);
  return coalesce(r.is_new::text, 'none'); exception when others then return sqlstate; end $$;
grant execute on function pg_temp.rec(int, text, uuid) to public;

-- ---- the recorder (service role only) ------------------------------------------------------------------------------------------------------
select is(pg_temp.st($q$set local role authenticated$q$), 'ok', 'switch to authenticated');
select is(pg_temp.rec(1), '42501', 'deny: an authenticated session cannot call dar_record_claim_clash');
select is(pg_temp.st('select count(*) from public.dar_claim_clashes'), '42501', 'deny: authenticated cannot SELECT dar_claim_clashes');
select is(pg_temp.st($q$insert into public.dar_claim_clashes (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempted_via)
  values (pg_temp.g(1), '2031-01-15', pg_temp.e(1), pg_temp.d(1), pg_temp.p(1), 'DS', pg_temp.d(2), 'submit')$q$), '42501', 'deny: authenticated cannot INSERT dar_claim_clashes');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.rec(1), 'true', 'record_new: first refused attempt opens a clash');
select is(pg_temp.rec(1, 'card'), 'false', 'record_repeat: the same attempt again is not new');
reset role;
select is((select attempt_count || ':' || version || ':' || attempted_via from public.dar_claim_clashes where guard_id = pg_temp.g(1)), '2:2:card', 'record_repeat: count 2, version bumped, attempt values refreshed');
set local role service_role;
select is(pg_temp.rec(1), 'false', 'record_repeat: still one open clash (the partial unique key)');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(2), (select work_date from public.dar_entries where id = pg_temp.e(2)), pg_temp.d(1), pg_temp.p(2), 'DS', 'present', null, null, null, 'submit')), 0,
  'record_same_site_skipped: the holder is the attempting site itself');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(10), '2031-01-15', pg_temp.d(2), pg_temp.p(3), 'DS', 'present', null, null, null, 'submit')), 0,
  'record_no_holder_skipped: nobody holds that guard-day');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(3), '2031-01-16', pg_temp.d(2), pg_temp.p(1), 'DS', 'present', null, null, pg_temp.u(3), 'submit')), 0,
  'record_foreign_post_skipped: an attempt whose post is not the attempt site''s own records nothing');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(3), '2031-01-16', pg_temp.d(2), null, 'DS', 'present', null, null, pg_temp.u(3), 'submit')), 0, 'record_null_post_skipped');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(3), '2031-01-16', pg_temp.d(2), pg_temp.p(3), null, 'present', null, null, pg_temp.u(3), 'submit')), 0, 'record_null_shift_skipped');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(3), '2031-01-16', pg_temp.d(2), pg_temp.p(3), '', 'present', null, null, pg_temp.u(3), 'submit')), 0, 'record_empty_shift_skipped');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(3), '2031-01-16', pg_temp.d(2), pg_temp.p(3), 'XX', 'present', null, null, pg_temp.u(3), 'submit')), 0, 'record_unknown_shift_skipped');
select is(pg_temp.st($q$select * from public.dar_record_claim_clash(null, '2031-01-15', pg_temp.d(2), pg_temp.p(3), 'DS', 'present', null, null, null, 'submit')$q$), '22023', 'record_null_arg: a NULL guard is refused (22023)');
reset role;

-- ---- the list --------------------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1) || '","role":"authenticated"}', true);
select is((select count(*)::int from public.dar_open_claim_clashes() where guard_id = pg_temp.g(1) and still_clashing and can_edit and row_kind = 'open' and holder_detachment_name = 'ZZ DC Site A' and attempt_detachment_name = 'ZZ DC Site B'), 1,
  'allow: an admin with Manhour edit sees the clash with names, still_clashing, can_edit and row_kind open');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(2) || '","role":"authenticated"}', true);
select is((select count(*)::int from public.dar_open_claim_clashes() where guard_id = pg_temp.g(1) and not can_edit), 1, 'allow: a VIEW-only Manhour admin sees the list with can_edit false');
reset role;
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', null, 2), '42501', 'deny: a VIEW-only Manhour admin cannot decide (42501)');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', null, 5), '42501', 'deny: an admin without Manhour cannot decide');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', null, 3), '42501', 'deny: a supervisor cannot decide');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', null, 4), '42501', 'deny: a security assistant cannot decide');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', null, 0), '42501', 'deny: anon cannot decide');
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(5) || '","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.dar_open_claim_clashes()'), '42501', 'deny: an admin without Manhour view cannot list');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.dar_open_claim_clashes()'), '42501', 'deny: a supervisor cannot list');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(4) || '","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.dar_open_claim_clashes()'), '42501', 'deny: a security assistant cannot list');
reset role;
set local role anon;
select is(pg_temp.st('select * from public.dar_open_claim_clashes()'), '42501', 'deny: anon cannot list');
reset role;
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$select * from public.dar_pending_claim_moves(pg_temp.d(2), '2031-01-15', array[pg_temp.g(1)])$q$), '42501', 'pending_moves_service_only: an authenticated session is refused');
reset role; set local role anon;
select is(pg_temp.st($q$select * from public.dar_pending_claim_moves(pg_temp.d(2), '2031-01-15', array[pg_temp.g(1)])$q$), '42501', 'pending_moves_service_only: anon is refused');
reset role; set local role service_role;
select is(pg_temp.st($q$select * from public.dar_pending_claim_moves(pg_temp.d(2), '2031-01-15', array[pg_temp.g(1)])$q$), 'ok', 'pending_moves_service_only: the service role may call it');
reset role;

-- ---- resolver arguments ----------------------------------------------------------------------------------------------------------------------
select is(pg_temp.rg(pg_temp.g(1), 'nobody'), '22023', 'resolve_bad_arg: unknown action');
select is(pg_temp.resg(pg_temp.g(1), 'attempt', null, 'live', null, 1, true), '22023', 'resolve_bad_arg: NULL version');
select is(pg_temp.rg(pg_temp.g(1), 'allow_closed'), '22023', 'resolve_bad_arg: allow_closed without sites');
select is(pg_temp.rg(pg_temp.g(1), 'allow_closed', array[]::uuid[]), '22023', 'resolve_bad_arg: allow_closed with an empty site list');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', array[pg_temp.d(1)]), '22023', 'resolve_bad_arg: a site list with any other action');
select is(pg_temp.rg(pg_temp.g(1), 'attempt', null, 'live', 99), 'EWT01', 'resolve_version_changed: a dialog older than the last attempt is refused (EWT01)');
select is((select count(*)::int from public.dar_claim_clashes where guard_id = pg_temp.g(1) and resolved_at is not null), 0, 'invalid calls resolved nothing');

-- ---- legacy guards: Count at A, stale holders, vanished recipient, holder moved ------------------------------------------------------------------
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.rec(3); select pg_temp.rec(4, 'submit', 'dc999999-0000-4000-8000-000000000009'::uuid); select pg_temp.rec(5);
reset role;
select is(pg_temp.rg(pg_temp.g(4), 'attempt'), 'count_at_attempt', 'resolve_blocked_user_gone: Count at B resolves');
select is((select (pg_temp.resg(pg_temp.g(5), 'holder'))::jsonb ->> 'resolution'), 'count_at_holder', 'resolve_holder: Count at A closes without changing anything');
select is((select status_code from public.dar_entries where id = pg_temp.e(5)) || (select count(*)::text from public.dar_payroll_claims where dar_entry_id = pg_temp.e(5)), 'present1', 'resolve_holder: the holder line still claims');
select is((select count(*)::int from public.notifications where related_guard_id = pg_temp.g(4)), 0, 'resolve_user_gone: no notice for a recipient that no longer exists');
select is(pg_temp.rg(pg_temp.g(5), 'attempt', null, 'live', null), 'P0001', 'resolve_twice: a decided Count at A is history (P0001)');
-- stale / replaced guard
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.rec(6); select pg_temp.rec(7);
reset role;
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(6);
update public.dar_entries set guard_id = pg_temp.g(9) where id = pg_temp.e(7);
select is(pg_temp.rg(pg_temp.g(6), 'attempt', null, 'null'), 'closed_stale', 'resolve_stale: a holder that no longer claims closes the clash, no write (NULL expected holder accepted)');
select is(pg_temp.rg(pg_temp.g(7), 'attempt', null, 'null'), 'closed_stale', 'resolve_replaced_guard: the slot was reassigned to another guard, so this guard no longer has a holder');
select is((select status_code from public.dar_entries where id = pg_temp.e(7)), 'present', 'resolve_replaced_guard: the other guard''s line was NOT touched (never BORROWED)');
-- R1-B1: the dialog showed another holder line than the live one
select is(pg_temp.rg(pg_temp.g(3), 'attempt', null, pg_temp.e(8)::text), 'EWT01', 'resolve_holder_not_shown: the dialog named another line than the live holder (EWT01)');
select is(pg_temp.rg(pg_temp.g(3), 'attempt', null, 'null'), 'EWT01', 'resolve_holder_not_shown: a dialog that showed no holder never matches a live one (EWT01)');
select is((select status_code || draft_or_submitted from public.dar_entries where id = pg_temp.e(3)), 'presentsubmitted', 'resolve_holder_not_shown: A''s line was NOT touched');

-- ---- auto-close -------------------------------------------------------------------------------------------------------------------------------
-- guard 8: A holds; a B line is added and removed in one transaction while A still holds -> the clash stays open
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.rec(8);
reset role;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  select pg_temp.e(30), pg_temp.d(2), pg_temp.p(3), work_date, 'NS', pg_temp.g(8), 'present','draft' from public.dar_entries where id = pg_temp.e(8);
update public.dar_entries set draft_or_submitted = 'submitted' where id = pg_temp.e(30);
delete from public.dar_entries where id = pg_temp.e(30);
set constraints all immediate; set constraints all deferred;
select is((select count(*)::int from public.dar_claim_clashes where guard_id = pg_temp.g(8) and resolved_at is null), 1, 'auto_close_final_only: a claim added then removed in one transaction closes nothing');
-- A releases; B saves cleanly, deletes and re-inserts its line; at commit it holds the guard-day -> closed
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(8);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  select pg_temp.e(31), pg_temp.d(2), pg_temp.p(3), work_date, 'NS', pg_temp.g(8), 'present','submitted' from public.dar_entries where id = pg_temp.e(8);
delete from public.dar_entries where id = pg_temp.e(31);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  select pg_temp.e(32), pg_temp.d(2), pg_temp.p(3), work_date, 'NS', pg_temp.g(8), 'present','submitted' from public.dar_entries where id = pg_temp.e(8);
set constraints all immediate; set constraints all deferred;
select is((select resolution from public.dar_claim_clashes where guard_id = pg_temp.g(8)), 'closed_stale', 'auto_close_delete_reinsert: the site that finally holds the guard-day closes its own clash');
select is((select count(*)::int from public.notifications where related_guard_id = pg_temp.g(8) and kind = 'dar.claim_clash_decided'), 0, 'already_filed_no_notice: an auto-close sends no notice');
-- the supervisor's own session commits the line (deferred auto-close runs as the definer, not as the session role)
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_temp.rec(9);
reset role;
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(9);
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted, updated_by_user_id)
  values (pg_temp.e(33), pg_temp.d(2), pg_temp.p(4), '2031-01-19', 'DS', pg_temp.g(9), '2031-01-19 08:00:00+08', '2031-01-19 20:00:00+08', 'present', 'submitted', pg_temp.u(3))$q$), 'ok',
  'a supervisor of B can write the line');
select is(pg_temp.st('set constraints all immediate'), 'ok', 'authenticated_submit_commits: the commit-time checks pass for the supervisor session');
reset role;
select is((select count(*)::int from public.dar_payroll_claims where dar_entry_id = pg_temp.e(33)), 1, 'authenticated_submit_commits: the claim is present');
select is((select resolution from public.dar_claim_clashes where guard_id = pg_temp.g(9)), 'closed_stale', 'authenticated_submit_commits: the clash was closed by the definer trigger');
set constraints all deferred;

-- ---- Count at B is a recorded decision: no pay changes (decide_attempt) -----------------------------------------------------------------------------
select pg_temp.w(1);
select is(pg_temp.dec(1), 'count_at_attempt', 'decide_attempt: Count at B is recorded');
select is(pg_temp.aline(1) || '|' || pg_temp.claimat(1) || '|' || pg_temp.cell(1), 'present:submitted:-|' || pg_temp.d(1) || '|' || pg_temp.d(1) || '|08:00|20:00|12.00', 'decide_attempt: A''s line, claim and DTR cell are unchanged');
select is((pg_temp.cl(1)).resolved_by::text || ':' || (pg_temp.cl(1)).version || ':' || ((pg_temp.cl(1)).moved_at is null), pg_temp.u(1)::text || ':2:true', 'decide_attempt: resolved_by is the JWT user, version + 1, not moved');
select is((select count(*)::int from public.notifications where kind = 'dar.claim_clash_decided' and recipient_id = pg_temp.u(3) and related_detachment_id = pg_temp.d(2) and related_guard_id = pg_temp.g(101)
  and payload ->> 'outcome' = 'count_at_attempt' and payload ->> 'site_name' = 'ZZ DC Site A'), 1, 'decide_attempt: the blocked supervisor is told A keeps the hours until they file (same transaction)');
select is(pg_temp.listcount(1, 'pending'), 1, 'list_rows: the decided row is a pending row');
select is(pg_temp.res(1, 'attempt', null, 'live', 2), 'P0001', 'resolve_twice: a pending Count at B decided again is refused (P0001)');
select is(pg_temp.res(1, 'seen'), 'P0001', 'seen on a pending row is refused (P0001)');
select is(pg_temp.res(1, 'allow_closed', array[pg_temp.d(1)]), 'EWT01', 'allow_closed_open_period: nothing is closed, so an Allow is stale (EWT01)');
select is(pg_temp.res(1, 'allow_closed', array[pg_temp.d(1)], 'live', null, 2), '42501', 'deny: an admin without Manhour edit cannot Allow (42501)');

-- ---- the move: B files the guard ----------------------------------------------------------------------------------------------------------------
-- move_on_submit: B's supervisor (real session)
select pg_temp.w(2); select pg_temp.dec(2);
select is(pg_temp.bf(2, 3), 'ok', 'move_on_submit: B''s supervisor files the guard');
select is(pg_temp.flush(), 'ok', 'move_on_submit: the commit-time checks pass');
select is(pg_temp.aline(2), 'BORROWED:amended:' || pg_temp.u(3), 'move_on_submit: A''s line is BORROWED + amended, updated_by = the filer');
select is(pg_temp.claimat(2), pg_temp.d(2)::text, 'move_on_submit: exactly one claim, at B');
select is(pg_temp.cell(2), pg_temp.d(2) || '|08:00|20:00|12.00', 'move_on_submit: the DTR cell is B''s, with B''s times and hours');
select is((pg_temp.cl(2)).moved_by::text || ':' || ((pg_temp.cl(2)).moved_xid is not null) || ':' || (pg_temp.cl(2)).moved_entry_id::text || ':' || (pg_temp.cl(2)).cell_kept, pg_temp.u(3)::text || ':true:' || pg_temp.e(2002)::text || ':false', 'move_on_submit: moved_* stamped, cell not kept');
select is(pg_temp.listcount(2), 0, 'list_rows: a moved row with a clean cell leaves the list');
-- move_other_slot: another post of B
select pg_temp.w(3); select pg_temp.dec(3);
select is(pg_temp.bf(3, null, 4), 'ok', 'move_other_slot: B files the guard at another post');
select is(pg_temp.flush() || '|' || pg_temp.aline(3) || '|' || pg_temp.claimat(3), 'ok|BORROWED:amended:-|' || pg_temp.d(2), 'move_other_slot: the move does not depend on the attempted post');
-- move_no_holder: A already dropped the guard
select pg_temp.w(4); select pg_temp.dec(4);
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1004);
select is(pg_temp.bf(4), 'ok', 'move_no_holder: B files although A dropped the guard');
select is(pg_temp.flush() || '|' || pg_temp.aline(4) || '|' || pg_temp.claimat(4) || '|' || ((pg_temp.cl(4)).moved_at is not null), 'ok|present:draft:-|' || pg_temp.d(2) || '|true', 'move_no_holder: claim at B, nothing borrowed, moved_at set');
-- move_incomplete_card / amend
select pg_temp.w(5); select pg_temp.dec(5);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(2005), pg_temp.d(2), pg_temp.p(3), pg_temp.dd(5), 'DS', pg_temp.g(15), pg_temp.tm(5, 8), pg_temp.tm(5, 20), 'present', 'submitted');
select is(pg_temp.dt(format($q$select * from public.dar_save_entry_locked(%L, %L, %L, 'DS', %L, 'present', null, null, null, '{}', %L, false, %L)$q$,
  pg_temp.d(2), pg_temp.dd(5), pg_temp.p(3), pg_temp.g(105), pg_temp.u(3), (select updated_at from public.dar_entries where id = pg_temp.e(2005)))),
  'EWT05|' || jsonb_build_object('guard_name', 'ZZ DC Guard 105', 'holder_site_name', 'ZZ DC Site A', 'work_date', pg_temp.dd(5), 'needs', 'time_in')::text, 'move_incomplete_card: a present card save with no time in is refused by name');
select is(pg_temp.aline(5) || '|' || pg_temp.claimat(5) || '|' || ((pg_temp.cl(5)).moved_at is null), 'present:submitted:-|' || pg_temp.d(1) || '|true', 'move_incomplete_card: A untouched, decision still pending');
select pg_temp.w(6); select pg_temp.dec(6);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(2006), pg_temp.d(2), pg_temp.p(3), pg_temp.dd(6), 'DS', pg_temp.g(15), null, null, 'present', 'submitted');
select is(pg_temp.dt(format($q$update public.dar_entries set guard_id = %L where id = %L$q$, pg_temp.g(106), pg_temp.e(2006))) like 'EWT05|%', true, 'move_incomplete_amend: an admin UPDATE of guard_id on a present line with no time in is refused (EWT05)');
select is(pg_temp.aline(6) || '|' || pg_temp.claimat(6) || '|' || ((pg_temp.cl(6)).moved_at is null), 'present:submitted:-|' || pg_temp.d(1) || '|true', 'move_incomplete_amend: A untouched, decision still pending');
-- start-only
-- a site that does not own its hours (is_dar_enabled false): D is the attempt site
insert into public.detachments (id, name, area, city, is_dar_enabled) values (pg_temp.d(4), 'ZZ DC Site D', 'NCR', 'Test', false);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values (pg_temp.p(6), pg_temp.d(4), 'ZD', 'ZZ DC D post', 1);
select pg_temp.w(7);
select public.dar_record_claim_clash(pg_temp.g(107), pg_temp.dd(7), pg_temp.d(4), pg_temp.p(6), 'DS', 'present', null, null, pg_temp.u(3), 'submit');
update public.dar_claim_clashes set resolved_at = clock_timestamp(), resolution = 'closed_stale' where guard_id = pg_temp.g(107) and attempt_detachment_id = pg_temp.d(2);
select is(pg_temp.res(7, 'attempt'), 'count_at_attempt', 'move_start_only_not_owned: Count at D (a site that does not own its dates)');
select is(pg_temp.dt(format($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values (%L, %L, %L, %L, 'DS', %L, %L, null, 'present', 'submitted')$q$,
  pg_temp.e(2007), pg_temp.d(4), pg_temp.p(6), pg_temp.dd(7), pg_temp.g(107), pg_temp.tm(7, 8))), 'EWT05|' || jsonb_build_object('guard_name', 'ZZ DC Guard 107', 'holder_site_name', 'ZZ DC Site A', 'work_date', pg_temp.dd(7), 'needs', 'time_out')::text,
  'move_start_only_not_owned: D''s date is not DAR-owned, so a start-only line is refused (needs time_out)');
select pg_temp.w(8); select pg_temp.dec(8);
select is(pg_temp.bf(8, null, 3, true, false), 'ok', 'move_start_only_owned: B owns that date, so a start-only line moves the guard');
select is(pg_temp.flush() || '|' || pg_temp.cell(8), 'ok|' || pg_temp.d(2) || '|08:00|-|-', 'move_start_only_owned: the cell is B''s and A''s out-time and hours are gone');

-- ---- closed payroll -----------------------------------------------------------------------------------------------------------------------------
select pg_temp.w(9); select pg_temp.dec(9); select pg_temp.period(9, 1, 'closed');
select is(substr(pg_temp.bf(9, 3), 1, 6), 'EWT04|', 'move_period_closed_supervisor: A''s pay is closed, so B''s supervisor''s save is refused (EWT04)');
select is(pg_temp.bf(9, 3), 'EWT04|' || jsonb_build_object('guard_name', 'ZZ DC Guard 109', 'closed_site_name', 'ZZ DC Site A', 'work_date', pg_temp.dd(9), 'clash_id', (pg_temp.cl(9)).id)::text, 'move_period_closed_supervisor: the detail names the closed site');
select is(substr(pg_temp.bf(9, 1), 1, 6), 'EWT04|', 'move_period_closed_admin: an admin is refused too');
select is(pg_temp.aline(9) || '|' || pg_temp.claimat(9), 'present:submitted:-|' || pg_temp.d(1), 'move_period_closed: A untouched');
select pg_temp.w(10); select pg_temp.dec(10); select pg_temp.period(10, 1, 'closed');
select is(pg_temp.res(10, 'allow_closed', array[pg_temp.d(1)]), 'allow_closed', 'allow_then_move: an admin allows the move');
select is((pg_temp.cl(10)).closed_ok_sites, array[pg_temp.d(1)], 'allow_then_move: closed_ok_sites = {A}');
select is(pg_temp.notices(10, 'count_at_attempt'), 2, 'allow_then_move: B''s supervisor is told they can submit (A closed, B open)');
select is(pg_temp.bf(10, 3), 'ok', 'allow_then_move: after the Allow, B''s supervisor''s save moves the guard');
select is(pg_temp.flush() || '|' || pg_temp.aline(10) || '|' || pg_temp.claimat(10), 'ok|BORROWED:amended:' || pg_temp.u(3) || '|' || pg_temp.d(2), 'allow_then_move: moved');
-- B closed, A open
select pg_temp.w(11); select pg_temp.dec(11); select pg_temp.period(11, 2, 'closed');
select is(substr(pg_temp.bf(11, 1), 1, 6), 'EWT04|', 'move_b_closed_only: B''s own closed day refuses an admin''s save');
select is(pg_temp.res(11, 'allow_closed', array[pg_temp.d(2)]), 'allow_closed', 'move_b_closed_only: Allow {B}');
select is(pg_temp.notices(11, 'count_at_attempt'), 1, 'move_b_closed_only: B''s supervisor gets NO "you can submit" notice (a closed B day is filed by an admin)');
select is(pg_temp.bf(11, 1), 'ok', 'move_b_closed_only: the admin''s save moves the guard');
select is(pg_temp.flush() || '|' || pg_temp.claimat(11), 'ok|' || pg_temp.d(2), 'move_b_closed_only: claim at B');
-- a third site's cell
select pg_temp.w(12); select pg_temp.dec(12); select pg_temp.period(12, 3, 'closed');
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1012);
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(112), pg_temp.d(3), pg_temp.dd(12), pg_temp.tm(12, 9), pg_temp.tm(12, 17), 'present', 'DS', 8, 8, 'soundoff');
select is(pg_temp.listrow(12, 'pending') -> 'move_sites', jsonb_build_array(
    jsonb_build_object('site_id', pg_temp.d(2), 'site_name', 'ZZ DC Site B', 'role', 'attempt', 'closed', false, 'allowed', false),
    jsonb_build_object('site_id', pg_temp.d(3), 'site_name', 'ZZ DC Site C', 'role', 'cell', 'closed', true, 'allowed', false)), 'move_c_cell_closed_only: the list row shows C (the cell''s site) closed and not allowed');
select is(pg_temp.bf(12, 3), 'EWT04|' || jsonb_build_object('guard_name', 'ZZ DC Guard 112', 'closed_site_name', 'ZZ DC Site C', 'work_date', pg_temp.dd(12), 'clash_id', (pg_temp.cl(12)).id)::text, 'move_c_cell_closed_only: the save is refused naming C');
select is(pg_temp.res(12, 'allow_closed', array[pg_temp.d(3)]), 'allow_closed', 'move_c_cell_closed_only: Allow {C}');
select is(pg_temp.bf(12, 3) || '|' || pg_temp.flush() || '|' || pg_temp.cell(12), 'ok|ok|' || pg_temp.d(2) || '|08:00|20:00|12.00', 'move_c_cell_closed_only: the move overwrites C''s cell');
select is((pg_temp.listrow(12, 'pending')) is null, true, 'list_rows: the moved row is no longer a pending row');
-- the set changes between the confirm and the click
select pg_temp.w(13); select pg_temp.dec(13); select pg_temp.period(13, 1, 'closed');
select is(pg_temp.res(13, 'allow_closed', array[pg_temp.d(1)]), 'allow_closed', 'allow_set_changed: Allow {A}');
select pg_temp.period(13, 2, 'closed');
select is(substr(pg_temp.bf(13, 3), 1, 6) || (pg_temp.bf(13, 3) like '%ZZ DC Site B%'), 'EWT04|true', 'allow_set_changed: B''s period closed afterwards, so the save is refused naming B');
select is(pg_temp.res(13, 'allow_closed', array[pg_temp.d(1)]), 'EWT01', 'allow_set_changed: an Allow that names only {A} no longer matches (EWT01)');
select is(pg_temp.res(13, 'allow_closed', array[pg_temp.d(1), pg_temp.d(2)]) || '|' || (pg_temp.cl(13)).closed_ok_sites::text || '|' || (pg_temp.cl(13)).closed_ok_by::text || '|' || (pg_temp.cl(13)).version,
  'allow_closed|' || array[pg_temp.d(1), pg_temp.d(2)]::text || '|' || pg_temp.u(1)::text || '|4', 'allow_set_changed: Allow {A,B} merges the set, new actor, version + 1');
select is(pg_temp.notices(13, 'count_at_attempt'), 2, 'allow_set_changed: the second Allow (B closed) sends nobody a notice');
-- a repeat Allow
select pg_temp.w(14); select pg_temp.dec(14); select pg_temp.period(14, 1, 'closed');
select pg_temp.res(14, 'allow_closed', array[pg_temp.d(1)]);
create temp table t_allow as select (pg_temp.cl(14)).closed_ok_at as at, (pg_temp.cl(14)).closed_ok_by as by, (pg_temp.cl(14)).version as v;
select is((pg_temp.resg(pg_temp.g(114), 'allow_closed', array[pg_temp.d(1)]))::jsonb ->> 'unchanged', 'true', 'allow_repeat_noop: a second Allow with the same set is a no-op');
select is(((pg_temp.cl(14)).closed_ok_at = (select at from t_allow))::text || ((pg_temp.cl(14)).version = (select v from t_allow))::text || pg_temp.notices(14, 'count_at_attempt'), 'truetrue2', 'allow_repeat_noop: stamp and version kept, no new notice');
-- Keep at A clears the Allow
select pg_temp.w(15); select pg_temp.dec(15); select pg_temp.period(15, 1, 'closed');
select pg_temp.res(15, 'allow_closed', array[pg_temp.d(1)]);
select is(pg_temp.res(15, 'holder'), 'count_at_holder', 'keep_clears_allow: Keep at A reverses the decision');
select is(cardinality((pg_temp.cl(15)).closed_ok_sites)::text || ((pg_temp.cl(15)).closed_ok_at is null)::text, '0true', 'keep_clears_allow: closed_ok_sites is empty after Keep');
-- overnight NS shift on the last day of a closed period: the lookups key on work_date (the start day)
select pg_temp.w(16, 'NS'); select pg_temp.dec(16); select pg_temp.period(16, 1, 'closed');
select is(substr(pg_temp.bf(16, 3, 3, true, true, 'present', 'NS'), 1, 6) || (pg_temp.bf(16, 3, 3, true, true, 'present', 'NS') like '%' || pg_temp.dd(16)::text || '%'), 'EWT04|true', 'overnight_ns_cutoff: an NS line ending after the cutoff is refused on its work_date');
select pg_temp.res(16, 'allow_closed', array[pg_temp.d(1)]);
select is(pg_temp.bf(16, 3, 3, true, true, 'present', 'NS') || '|' || pg_temp.flush() || '|' || pg_temp.claimat(16) || '|' || ((select payload ->> 'work_date' from public.notifications where related_guard_id = pg_temp.g(116) order by created_at desc limit 1)),
  'ok|ok|' || pg_temp.d(2) || '|' || pg_temp.dd(16), 'overnight_ns_cutoff: after the Allow the move and the notice carry that work_date');

-- ---- hand-corrected cell -------------------------------------------------------------------------------------------------------------------------
select pg_temp.w(17); select pg_temp.dec(17);
update public.dtr_entries set manually_edited_at = now(), manually_edited_by = pg_temp.u(1), edit_reason_code = 'other', edit_reason_detail = 'pgtap' where guard_id = pg_temp.g(117) and work_date = pg_temp.dd(17);
select is(pg_temp.bf(17, 3), 'ok', 'move_hand_corrected: B files over a hand-corrected cell');
select is(pg_temp.flush() || '|' || pg_temp.cell(17) || '|' || pg_temp.claimat(17) || '|' || (pg_temp.cl(17)).cell_kept, 'ok|' || pg_temp.d(1) || '|08:00|20:00|12.00|' || pg_temp.d(2) || '|true', 'move_hand_corrected: the claim moved, the cell keeps the human correction');
select is((select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.g(117) and work_date = pg_temp.dd(17) and resolution = 'kept_prior') >= 1, true, 'move_hand_corrected: the writer recorded the kept_prior conflict');
select is(pg_temp.listcount(17, 'moved_cell_kept'), 1, 'move_hand_corrected: ONE moved_cell_kept list row');
select is((pg_temp.listrow(17, 'moved_cell_kept') ->> 'cell_detachment_id') || '|' || (pg_temp.listrow(17, 'moved_cell_kept') ->> 'cell_detachment_name'),
  pg_temp.d(1)::text || '|' || (select name from public.detachments where id = pg_temp.d(1)), 'move_hand_corrected: the list row names the site the kept cell sits at');
select is(pg_temp.bells(17), 1, 'move_hand_corrected: ONE admin bell');
select is((select payload from public.admin_notifications where resource_id = (pg_temp.cl(17)).id), '{}'::jsonb, 'move_hand_corrected: the bell has an empty payload');
-- a hand-corrected cell that is already B's
select pg_temp.w(18);
delete from public.dtr_entries where guard_id = pg_temp.g(118) and work_date = pg_temp.dd(18);
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source, manually_edited_at, manually_edited_by, edit_reason_code, edit_reason_detail)
  values (pg_temp.g(118), pg_temp.d(2), pg_temp.dd(18), pg_temp.tm(18, 9), pg_temp.tm(18, 17), 'present', 'DS', 8, 8, 'soundoff', now(), pg_temp.u(1), 'other', 'pgtap');
select pg_temp.dec(18);
select is(pg_temp.bf(18) || '|' || pg_temp.flush(), 'ok|ok', 'move_hand_cell_already_at_b: a hand-made cell already at B does not block the move (no 23514)');
select is((pg_temp.cl(18)).cell_kept::text || pg_temp.bells(18), 'false0', 'move_hand_cell_already_at_b: cell_kept false, no row and no bell');
-- the deciding admin's account is gone
select pg_temp.w(19);
select is(pg_temp.res(19, 'attempt', null, 'live', null, 6), 'count_at_attempt', 'move_decider_deleted: a second admin decides');
delete from auth.users where id = pg_temp.u(6);
select is(pg_temp.bf(19, 3) || '|' || pg_temp.flush() || '|' || pg_temp.claimat(19), 'ok|ok|' || pg_temp.d(2), 'move_decider_deleted: the move still commits (no 23503)');
-- RLS: who can file
select pg_temp.w(20); select pg_temp.dec(20);
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.upcnt(format($q$update public.dar_entries set time_out = %L where id = %L$q$, pg_temp.tm(20, 21), pg_temp.e(1020))), 0, 'move_b_only_supervisor: B''s supervisor cannot UPDATE A''s line directly (RLS: 0 rows)');
reset role; select set_config('request.jwt.claims', '', true);
select is(pg_temp.bf(20, 3) || '|' || pg_temp.flush() || '|' || pg_temp.aline(20), 'ok|ok|BORROWED:amended:' || pg_temp.u(3), 'move_b_only_supervisor: their save of B''s line moves A through the trigger');
select pg_temp.w(21); select pg_temp.dec(21);
select is(substr(pg_temp.bf(21, 4), 1, 5), '42501', 'move_unrelated_supervisor: a supervisor without B''s scope cannot save the line (RLS)');
select is(pg_temp.aline(21) || '|' || pg_temp.claimat(21) || '|' || ((pg_temp.cl(21)).moved_at is null) || '|' || pg_temp.bells(21) || '|' || pg_temp.notices(21), 'present:submitted:-|' || pg_temp.d(1) || '|true|0|1', 'move_unrelated_supervisor: A untouched, decision pending, no bell, no new notice');
select pg_temp.w(22); select pg_temp.dec(22);
select is(pg_temp.bf(22, 2), 'ok', 'move_admin_without_manhour_edit: an admin without Manhour edit files the guard (open period)');
select is(pg_temp.flush() || '|' || pg_temp.aline(22), 'ok|BORROWED:amended:' || pg_temp.u(2), 'move_admin_without_manhour_edit: the move happens');

-- ---- pending: what A, B and a third site may do -----------------------------------------------------------------------------------------------
select pg_temp.w(23); select pg_temp.dec(23);
select is(pg_temp.dt(format($q$update public.dar_entries set time_out = %L where id = %L$q$, pg_temp.tm(23, 21), pg_temp.e(1023))), 'ok', 'pending_holder_edit_allowed: A can still edit its own line while the decision is pending');
select is(substr(pg_temp.dt(format($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values (%L, %L, %L, %L, 'DS', %L, %L, %L, 'present', 'submitted')$q$,
  pg_temp.e(2023), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(23), pg_temp.g(123), pg_temp.tm(23, 8), pg_temp.tm(23, 20))), 1, 5), 'EWT03', 'pending_third_site_refused: a site the office did not name cannot claim the guard-day');
-- Keep at A
select pg_temp.w(24); select pg_temp.dec(24);
select is(pg_temp.res(24, 'holder'), 'count_at_holder', 'keep_at_holder_pending: Keep at A reverses the pending decision');
select is(substr(pg_temp.bf(24), 1, 5), 'EWT03', 'keep_at_holder_pending: B is refused afterwards');
select is(pg_temp.notices(24, 'counts_elsewhere'), 1, 'keep_at_holder_pending: B''s supervisor is told the guard counts at A');
select pg_temp.w(25); select pg_temp.dec(25);
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1025);
select is(pg_temp.res(25, 'holder', null, 'null'), 'count_at_holder', 'keep_after_a_dropped: A dropped the guard (no claim, expected NULL): Keep at A still works');
select pg_temp.w(26); select pg_temp.dec(26);
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1026);
select is(pg_temp.res(26, 'holder', null, pg_temp.e(1026)::text), 'EWT01', 'keep_stale: the dialog showed A''s old line, there is none now (EWT01)');

-- ---- notices ------------------------------------------------------------------------------------------------------------------------------------
-- supersede: B pending, then C's open row is decided Count at C
select pg_temp.w(27); select pg_temp.dec(27);
select public.dar_record_claim_clash(pg_temp.g(127), pg_temp.dd(27), pg_temp.d(3), pg_temp.p(5), 'DS', 'present', null, null, pg_temp.u(4), 'submit');
select is(pg_temp.res(27, 'attempt'), 'count_at_attempt', 'supersede_notice: Count at C decides C''s row');
select is(pg_temp.notices(27, 'counts_elsewhere') || ':' || (select count(*)::int from public.notifications where related_guard_id = pg_temp.g(127) and recipient_id = pg_temp.u(3) and payload ->> 'outcome' = 'counts_elsewhere' and payload ->> 'site_name' = 'ZZ DC Site C'),
  '1:1', 'supersede_notice: B (the pending decision it replaces) is told the guard counts at C');
-- an admin amend that overrides a pending decision for another site
select pg_temp.w(28); select pg_temp.dec(28);
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1028);
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1) || '","role":"authenticated"}', true);
select is(pg_temp.st(format($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted, updated_by_user_id) values (%L, %L, %L, %L, 'DS', %L, %L, %L, 'present', 'amended', %L)$q$,
  pg_temp.e(2028), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(28), pg_temp.g(128), pg_temp.tm(28, 8), pg_temp.tm(28, 20), pg_temp.u(1))), 'ok', 'supersede_notice: an admin amend at C replaces B''s pending decision');
reset role; select set_config('request.jwt.claims', '', true);
select is(pg_temp.notices(28, 'counts_elsewhere'), 1, 'supersede_notice: B is notified once');
-- closing with no claim
select pg_temp.w(29); update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1029);
select is(pg_temp.res(29, 'attempt', null, 'null') || ':' || pg_temp.notices(29, 'nobody_counts'), 'closed_stale:1', 'close_nobody_counts: nobody holds it and no decision exists: B''s supervisor is told nobody counts yet');
-- R7-B5: the guard is deleted after the refusal: the notice's two FK columns must not stop the Close (the ids stay in the payload)
select pg_temp.w(35); delete from public.dar_entries where id = pg_temp.e(1035); delete from public.employees where id = pg_temp.g(135);
select is(pg_temp.res(35, 'attempt', null, 'null'), 'closed_stale', 'close_guard_deleted: a guard that no longer exists does not stop the Close (no FK error)');
select is((select count(*)::int from public.notifications where kind = 'dar.claim_clash_decided' and payload ->> 'guard_id' = pg_temp.g(135)::text and related_guard_id is null and related_detachment_id = pg_temp.d(2)),
  1, 'close_guard_deleted: B''s supervisor still gets the notice, the dead guard FK is NULL and the live site FK is kept');
select pg_temp.w(30); select pg_temp.dec(30);
select public.dar_record_claim_clash(pg_temp.g(130), pg_temp.dd(30), pg_temp.d(3), pg_temp.p(5), 'DS', 'present', null, null, pg_temp.u(4), 'submit');
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1030);
select is(pg_temp.res(30, 'attempt', null, 'null') || ':' || pg_temp.nsite(30, 4, 'counts_elsewhere', 'ZZ DC Site B'),
  'closed_stale:1', 'close_decided_elsewhere: C''s row closes and C is told the office decided the guard counts at B');
select pg_temp.w(31); update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1031);
do $$ begin perform pg_temp.bf(31); end $$;   -- not a bare select: its 'ok' result row would read as an unnumbered TAP test
select is(pg_temp.res(31, 'attempt') || ':' || pg_temp.notices(31), 'already_filed:0', 'already_filed_no_notice: a manual Close on a site that already holds the guard sends no notice');
select pg_temp.w(32);
select is(pg_temp.res(32, 'holder') || ':' || pg_temp.notices(32, 'counts_elsewhere'), 'count_at_holder:1', 'count_at_holder_notice: Count at A tells B''s supervisor the guard counts at A');
-- the recorder skips a guard-day pending to the attempt site
select pg_temp.w(33); select pg_temp.dec(33);
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(133), pg_temp.dd(33), pg_temp.d(2), pg_temp.p(3), 'DS', 'present', null, null, pg_temp.u(3), 'submit')), 0, 'record_skips_pending: B''s refusal while the decision is pending is not a new clash');
select is((select count(*)::int from public.dar_record_claim_clash(pg_temp.g(133), pg_temp.dd(33), pg_temp.d(3), pg_temp.p(5), 'DS', 'present', null, null, pg_temp.u(4), 'submit')), 1, 'record_skips_pending: another site''s refusal is still recorded');
select is((select count(*)::int from public.dar_pending_claim_moves(pg_temp.d(2), pg_temp.dd(33), array[pg_temp.g(133), pg_temp.g(1)])), 1, 'pending_moves: only the guard whose decision is pending TO that site is returned');
-- the list: decided_site on an open row, nobody_counts, move_sites roles
select is(pg_temp.listrow(33, 'open') ->> 'decided_site_name' || ':' || (pg_temp.listrow(33, 'open') ->> 'decided_pending'), 'ZZ DC Site B:true', 'list_rows: an open row shows the pending decision for another site');
select is(((pg_temp.listrow(33, 'pending') -> 'move_sites') -> 0 ->> 'role') || ':' || ((pg_temp.listrow(33, 'pending') -> 'move_sites') -> 1 ->> 'role'), 'holder:attempt', 'list_rows: move_sites names each site''s role');
select pg_temp.w(34); update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1034);
select is((pg_temp.listrow(34, 'open') ->> 'nobody_counts'), 'true', 'list_rows: an open row whose holder dropped the guard says nobody counts');

-- ---- governance: the office decision binds every site except the one it chose (orientation: the guard-day belongs to B, the office moves it to A) --------------------
-- guard 170 holds 2032-03-11 at B; A's attempt is recorded and decided Count at A; A files (plain SQL: the move); then A drops the guard
insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(170), 'guard', 'on_duty', 'ZZ DC Guard 170');
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(3070), pg_temp.d(2), pg_temp.p(3), '2032-03-11', 'DS', pg_temp.g(170), '2032-03-11 08:00:00+08', '2032-03-11 20:00:00+08', 'present', 'submitted');
select public.dar_record_claim_clash(pg_temp.g(170), '2032-03-11', pg_temp.d(1), pg_temp.p(2), 'DS', 'present', null, null, pg_temp.u(3), 'submit');
select is(pg_temp.rg(pg_temp.g(170), 'attempt'), 'count_at_attempt', 'decided_g: Count at A for guard 170 (pending, B keeps the hours)');
select is(pg_temp.dt($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(3071), pg_temp.d(1), pg_temp.p(2), '2032-03-11', 'DS', pg_temp.g(170), '2032-03-11 08:00:00+08', '2032-03-11 20:00:00+08', 'present', 'submitted')$q$), 'ok', 'decided_g: A files the guard the office gave it (the move)');
select is((select status_code || ':' || draft_or_submitted from public.dar_entries where id = pg_temp.e(3070)), 'BORROWED:amended', 'decided_g: B''s line is borrowed');
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(3071);
select is(pg_temp.dt($q$update public.dar_entries set time_out = '2032-03-11 21:00:00+08' where id = pg_temp.e(3070)$q$), 'ok', 'decided_borrowed_edit: editing the BORROWED line keeps working');
select is(pg_temp.dt($q$update public.dar_entries set status_code = 'present', draft_or_submitted = 'submitted' where id = pg_temp.e(3070)$q$),
  'EWT03|' || jsonb_build_object('guard_name', 'ZZ DC Guard 170', 'site_name', 'ZZ DC Site A', 'work_date', '2032-03-11')::text, 'decided_resubmit: B cannot claim the guard-day the office moved to A (EWT03, names in DETAIL)');
select is(substr(pg_temp.dt($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values (pg_temp.e(3072), pg_temp.d(3), pg_temp.p(5), '2032-03-11', 'DS', pg_temp.g(170), 'present', 'submitted')$q$), 1, 5), 'EWT03', 'decided_third_site: a site that was never involved cannot claim it either');
select is(pg_temp.dt($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values (pg_temp.e(3073), pg_temp.d(2), pg_temp.p(4), '2032-03-12', 'DS', pg_temp.g(170), 'present', 'submitted')$q$), 'ok', 'decided_other_day: the decision is for that guard-day only');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$update public.dar_entries set status_code = 'present', draft_or_submitted = 'amended' where id = pg_temp.e(3070)$q$), 'EWT03', 'deny_supervisor_override: B''s supervisor cannot take back the guard-day the office moved to A');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(2) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$update public.dar_entries set status_code = 'present', draft_or_submitted = 'amended' where id = pg_temp.e(3070)$q$), 'EWT03', 'deny_viewonly_admin_override: an admin with view-only Manhour cannot undo the office decision');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$update public.dar_entries set status_code = 'present', draft_or_submitted = 'submitted' where id = pg_temp.e(3070)$q$), 'EWT03', 'deny_admin_submit_override: an admin who SUBMITS (not amends) is refused like any writer');
reset role;
select is((select count(*)::int from public.dar_claim_clashes where guard_id = pg_temp.g(170) and attempted_via = 'admin_amend'), 0, 'deny_admin_submit_override: the refused submit recorded no new decision');
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$update public.dar_entries set status_code = 'present', draft_or_submitted = 'amended' where id = pg_temp.e(3070)$q$), 'ok', 'allow_admin_override: an admin amend can undo the decision');
reset role; select set_config('request.jwt.claims', '', true);
select is((select status_code || ':' || (select count(*)::text from public.dar_payroll_claims k where k.dar_entry_id = pg_temp.e(3070)) from public.dar_entries where id = pg_temp.e(3070)), 'present:1', 'allow_admin_override: the line claims the guard-day again');
select is((select count(*)::int from public.dar_claim_clashes where guard_id = pg_temp.g(170) and resolved_at is null), 0, 'override_not_open: the decision the override records is not an open clash on the list');
select is(pg_temp.st($q$update public.dar_entries set post_id = pg_temp.p(4) where id = pg_temp.e(3070)$q$), 'ok', 'override_sticks_move_post: B can move the overridden guard to another post of B');
select is(pg_temp.st($q$update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(3070)$q$) || pg_temp.st($q$update public.dar_entries set draft_or_submitted = 'submitted' where id = pg_temp.e(3070)$q$), 'okok', 'override_sticks_release_resign: B can take the line back to a draft and sign it again');
select is(pg_temp.st($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values (pg_temp.e(3074), pg_temp.d(3), pg_temp.p(5), '2032-03-11', 'DS', pg_temp.g(170), 'present', 'submitted')$q$), 'EWT03', 'override_other_site_refused: a third site is still refused after the override');
select is(pg_temp.st($q$insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values (pg_temp.e(3075), pg_temp.d(1), pg_temp.p(1), '2032-03-11', 'DS', pg_temp.g(170), 'present', 'submitted')$q$), 'EWT03', 'override_old_site_refused: the site the office had chosen before the override is refused too (newest decision governs)');

-- ---- #2968 PR 1a (migration 20270118130000): A's confirmation history stays A's when B's report takes the cell; the table is not directly readable -----------------------------------
-- history_moved_cell_hidden (real roles). Failure it catches: after today's open-period overwrite (B's DAR line replaces A's sound-off cell) B's supervisor read A's confirmation and review
-- (the audit tables follow the cell's CURRENT site), and the 'unconfirmed' row the move writes was stamped with B, so B saw that A's confirmation had been cleared.
-- Before 1a: B's supervisor reads '1|1|1'. User 7 = supervisor of A. Guard 190: confirmed sound-off cell at A + a review, then B files and the cell moves to B. Guard 191: the same, never moved.
insert into auth.users (id, email, aud, role) values (pg_temp.u(7), 'pgtap-dc-7@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(7);
insert into public.employees (id, employee_type, status, user_id, full_name) values (pg_temp.g(21), 'supervisor', 'on_duty', pg_temp.u(7), 'ZZ DC A Supervisor');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.d(1), pg_temp.g(21), 'Detachment Commander');
insert into public.employees (id, employee_type, status, full_name) select pg_temp.g(n), 'guard', 'on_duty', 'ZZ DC Guard ' || n from generate_series(190, 191) n;
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source)
  select pg_temp.g(n), pg_temp.d(1), pg_temp.dd(90), pg_temp.tm(90, 9), pg_temp.tm(90, 17), 'present', 'DS', 8, 8, 'soundoff' from generate_series(190, 191) n;
update public.dtr_entries set confirmed_at = now(), confirmed_by = pg_temp.u(1) where work_date = pg_temp.dd(90) and guard_id in (pg_temp.g(190), pg_temp.g(191));
insert into public.sa_coverup_reviews (dtr_entry_id) select id from public.dtr_entries where work_date = pg_temp.dd(90) and guard_id in (pg_temp.g(190), pg_temp.g(191));
-- "<confirmed rows>|<unconfirmed rows>|<reviews>" of guard n's cell as user who (the cell id is read before the role switch: a hidden cell must read 0|0|0, not NULL)
create function pg_temp.hist(n int, who int) returns text language plpgsql as $$ declare c uuid; r text; begin
  select id into c from public.dtr_entries where guard_id = pg_temp.g(n) and work_date = pg_temp.dd(90);
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true);
  select (select count(*) from public.dtr_confirmation_audit a where a.dtr_entry_id = c and a.action = 'confirmed') || '|' || (select count(*) from public.dtr_confirmation_audit a where a.dtr_entry_id = c and a.action = 'unconfirmed')
    || '|' || (select count(*) from public.sa_coverup_reviews v where v.dtr_entry_id = c) into r;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
create function pg_temp.sel_conflicts(who int) returns text language plpgsql as $$ declare r text; begin
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true);
  r := pg_temp.st('select count(*) from public.dtr_source_conflicts');
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
select is(pg_temp.hist(190, 7), '1|0|1', 'history_moved_cell_hidden: before the move A''s supervisor reads the confirmation and the review');
select is(pg_temp.bf(90, 3), 'ok', 'history_moved_cell_hidden: B files the guard while A is open (today''s overwrite)');
select is((select detachment_id from public.dtr_entries where guard_id = pg_temp.g(190) and work_date = pg_temp.dd(90)), pg_temp.d(2), 'history_moved_cell_hidden: the cell now sits at B');
select is(pg_temp.hist(190, 3), '0|0|0', 'history_moved_cell_hidden: B''s supervisor reads none of A''s confirmation, the unconfirmed row it closed (stamped A) or the review');
select is(pg_temp.hist(190, 7), '0|0|0', 'history_moved_cell_hidden: A''s supervisor reads none of it either (the cell is no longer theirs)');
select is(pg_temp.hist(190, 1), '1|1|1', 'history_moved_cell_hidden: the admin reads the confirmation, the unconfirmed row and the review');
select is(pg_temp.hist(191, 7), '1|0|1', 'history_moved_cell_hidden: a confirmed cell that never moved is unchanged for A''s supervisor');
select is(pg_temp.hist(191, 3), '0|0|0', 'history_moved_cell_hidden: ... and stays invisible to B''s supervisor');
-- direct_read_revoked: an admin-tier user, with or without the Manhour section, could read the table without the section gate. Before 1a both read it.
select is(pg_temp.sel_conflicts(1), '42501', 'deny: an admin with Manhour cannot SELECT dtr_source_conflicts directly (gated RPCs only)');
select is(pg_temp.sel_conflicts(5), '42501', 'deny: an admin without Manhour cannot SELECT dtr_source_conflicts directly');


-- ---- #2968 PR 1b (migration 20270120110100): the closed-pay hold ------------------------------------------------------------------------------------------------
-- Why each test exists (the production failure it catches):
--   hold_repro / hold_resave        : B's DAR line overwrote A's sound-off cell although A's payroll for the day is closed; a re-save made a second hold or a second bell
--   hold_open_period_overwrites     : the hold fires on an OPEN period (a regression of today's overwrite) / on a cell already at B
--   hold_keep_* / hold_keep_sticks  : Keep at A not marking B's line Borrowed, letting a non-editor decide, or not sticking once A reopens and B re-marks the guard Present (the cell moved to B)
--   hold_count_*                    : Count at B changing closed pay with no confirm naming the closed sites, on a stale token, or on a line that still needs its times
--   hold_release_keeps_cell         : B deleting its line made the reconcile rebuild delete A's unedited sound-off cell (the guard paid nowhere)
--   hold_guard_swap_keep_refused    : a guard swap on B's line left the hold pointing at another guard's line, and Keep marked THAT guard Borrowed
--   hold_sticky_new_row_same_site   : B moving the guard to another row of the same site released the hold and (A reopened) overwrote A's cell with no confirm
--   hold_cell_removed_*             : A's cell removed while held (sound-offs deleted, admin delete) paid the guard nowhere and the tab said "Already sorted"
--   hold_bell_once / exemption      : a hold nobody is told about, a bell per re-save, a stray hold or bell left by an approved #2923 move
--   count_preview_matches           : Count at B on an Absent / leave line zeroing A's closed hours with no warning (the list shows what Count will write)
--   history_after_count             : after Count at B the new site's staff reading the old site's confirmation history
-- Setup: hw(n) = a confirmed-capable sound-off cell at A (guard 100+n, 09:00-17:00, 8h) and A's payroll closed on that day; B's supervisor (who = 3) files the guard with bf(n, 3).
create function pg_temp.hw(n int, a_closed boolean default true) returns void language plpgsql as $$ begin
  insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(100 + n), 'guard', 'on_duty', 'ZZ DC Guard ' || (100 + n));
  insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source)
    values (pg_temp.g(100 + n), pg_temp.d(1), pg_temp.dd(n), pg_temp.tm(n, 9), pg_temp.tm(n, 17), 'present', 'DS', 8, 8, 'soundoff');
  if a_closed then perform pg_temp.period(n, 1, 'closed'); end if; end $$;
create function pg_temp.reopen_a(n int) returns void language sql as $$ delete from public.payroll_periods where period_code = 'ZZ-DC-' || n || '-1-closed' $$;
create function pg_temp.hrow(n int, who int default 1) returns jsonb language plpgsql as $$ declare r jsonb; begin
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true);
  select to_jsonb(l) into r from public.dar_closed_cell_holds() l where l.guard_id = pg_temp.g(100 + n) limit 1;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
-- the resolver as a real session; the token is the list's (unless tok is given); returns the outcome or the SQLSTATE
create function pg_temp.hres(n int, act text, closed uuid[] default null, who int default 1, tok text default null) returns text language plpgsql as $$
declare hid uuid; t text; r text; begin
  select id into hid from public.dtr_source_conflicts where guard_id = pg_temp.g(100 + n) and resolution = 'held_closed_period' order by (resolved_at is null) desc, created_at desc limit 1;
  t := coalesce(tok, pg_temp.hrow(n) ->> 'token');
  execute 'set local role ' || case when who = 0 then 'anon' else 'authenticated' end;
  perform set_config('request.jwt.claims', case when who = 0 then '' else '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}' end, true);
  begin r := (public.dar_resolve_closed_cell_hold(hid, act, t, closed))::text; exception when others then r := sqlstate; end;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true);
  return case when r like '{%' then r::jsonb ->> 'outcome' else r end; end $$;
create function pg_temp.opens(n int) returns int language sql as $$ select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.g(100 + n) and resolution = 'held_closed_period' and resolved_at is null $$;
create function pg_temp.ovw(n int) returns int language sql as $$ select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.g(100 + n) and resolution = 'overwritten' $$;
create function pg_temp.hbells(n int) returns int language sql as $$
  select count(*)::int from public.admin_notifications where type = 'dar.claim_clash' and resource_type = 'dtr_source_conflicts' and resource_id in (select id from public.dtr_source_conflicts where guard_id = pg_temp.g(100 + n)) $$;
create function pg_temp.hline(n int) returns text language sql as $$ select status_code || ':' || draft_or_submitted from public.dar_entries where id = pg_temp.e(2000 + n) $$;
create function pg_temp.src(n int) returns text language sql as $$ select source from public.dtr_entries where guard_id = pg_temp.g(100 + n) and work_date = pg_temp.dd(n) $$;
create function pg_temp.audits(n int) returns int language sql as $$
  select count(*)::int from public.audit_log where action = 'dar.closed_cell_hold_resolved' and (metadata ->> 'guard_id') = pg_temp.g(100 + n)::text $$;
create function pg_temp.hnotes(n int, outcome text) returns int language sql as $$
  select count(*)::int from public.notifications where kind = 'dar.claim_clash_decided' and related_guard_id = pg_temp.g(100 + n) and payload ->> 'outcome' = outcome and recipient_id = pg_temp.u(3) $$;
create function pg_temp.histn(n int, who int) returns text language plpgsql as $$ declare c uuid; r text; begin
  select id into c from public.dtr_entries where guard_id = pg_temp.g(100 + n) and work_date = pg_temp.dd(n);
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true);
  select (select count(*) from public.dtr_confirmation_audit a where a.dtr_entry_id = c and a.action = 'confirmed') || '|' || (select count(*) from public.dtr_confirmation_audit a where a.dtr_entry_id = c and a.action = 'unconfirmed')
    || '|' || (select count(*) from public.sa_coverup_reviews v where v.dtr_entry_id = c) into r;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
grant execute on function pg_temp.hw(int, boolean), pg_temp.reopen_a(int), pg_temp.hrow(int, int), pg_temp.hres(int, text, uuid[], int, text), pg_temp.opens(int), pg_temp.ovw(int), pg_temp.hbells(int),
  pg_temp.hline(int), pg_temp.src(int), pg_temp.audits(int), pg_temp.hnotes(int, text), pg_temp.histn(int, int) to public;

-- the governance section above never flushed its deferred move checks (guard 170); drop its clash rows so the first flush below checks only this section's rows
delete from public.dar_claim_clashes where guard_id = pg_temp.g(170);
-- hold_repro (guard 140): the repro that fails before 1b (the cell is B's, 12h, one 'overwritten' row, no hold)
do $d$ begin perform pg_temp.hw(40); end $d$;
select is(pg_temp.bf(40, 3), 'ok', 'hold_repro: B''s supervisor files the guard while A''s pay is closed (the save is not refused)');
select is(pg_temp.flush(), 'ok', 'hold_repro: the commit-time checks pass');
select is(pg_temp.cell(40) || '|' || pg_temp.src(40), pg_temp.d(1) || '|09:00|17:00|8.00|soundoff', 'hold_repro: A''s cell is untouched (before 1b: B''s 08:00-20:00, 12.00, source dar)');
select is(pg_temp.opens(40) || ':' || pg_temp.ovw(40) || ':' || pg_temp.claimat(40), '1:0:' || pg_temp.d(2), 'hold_repro: one open hold, no overwritten row, B''s claim stays');
select is((select attempt_detachment_id::text || '|' || dar_entry_id::text || '|' || detachment_id::text || '|' || hold_count || '|' || version from public.dtr_source_conflicts where guard_id = pg_temp.g(140) and resolved_at is null and resolution = 'held_closed_period'),
  pg_temp.d(2) || '|' || pg_temp.e(2040) || '|' || pg_temp.d(1) || '|1|1', 'hold_repro: the hold names B, B''s line and A');
select is(pg_temp.hbells(40), 1, 'hold_bell_once: creating the hold rings exactly one admin bell');
update public.dar_entries set time_out = pg_temp.tm(40, 21) where id = pg_temp.e(2040);
select is((select hold_count || ':' || version || ':' || new_time_out::text from public.dtr_source_conflicts where guard_id = pg_temp.g(140) and resolved_at is null), '2:2:' || pg_temp.tm(40, 21)::text, 'hold_resave: B''s re-save with changed times refreshes the hold (count 2, version 2, new times)');
select is(pg_temp.hbells(40) || ':' || pg_temp.opens(40), '1:1', 'hold_bell_once: B''s re-save adds no bell and no second hold');
-- hold_open_period_overwrites / the cell is B's already
do $d$ begin perform pg_temp.hw(41, false); end $d$;
select is(pg_temp.bf(41, 3) || '|' || pg_temp.flush() || '|' || pg_temp.cell(41) || '|' || pg_temp.opens(41) || '|' || pg_temp.ovw(41), 'ok|ok|' || pg_temp.d(2) || '|08:00|20:00|12.00|0|1', 'hold_open_period_overwrites: A open, so B''s line overwrites as before (one overwritten row, no hold)');
insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(142), 'guard', 'on_duty', 'ZZ DC Guard 142');
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(142), pg_temp.d(2), pg_temp.dd(42), pg_temp.tm(42, 9), pg_temp.tm(42, 17), 'present', 'DS', 8, 8, 'soundoff');
do $d$ begin perform pg_temp.period(42, 2, 'closed'); end $d$;
select is(pg_temp.bf(42, 1) || '|' || pg_temp.opens(42) || '|' || pg_temp.src(42), 'ok|0|dar', 'hold_scope: the cell is already at B (B closed): the admin''s filing writes it as before, no hold');

-- Keep at A (guard 143): allow AND deny
do $d$ begin perform pg_temp.hw(43); end $d$; do $d$ begin perform pg_temp.bf(43, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.hrow(43) ->> 'state', 'held', 'hold_list: the list shows the hold as held');
select is(pg_temp.hres(43, 'keep_at_holder', null, 2), '42501', 'deny: a view-only Manhour admin cannot Keep (42501)');
select is(pg_temp.hres(43, 'keep_at_holder', null, 3), '42501', 'deny: a supervisor cannot Keep');
select is(pg_temp.hres(43, 'keep_at_holder', null, 5), '42501', 'deny: an admin without Manhour cannot Keep');
select is(pg_temp.hres(43, 'keep_at_holder', null, 0), '42501', 'deny: anon cannot Keep');
select is(pg_temp.hres(43, 'keep_at_holder', array[pg_temp.d(1)]), '22023', 'hold_keep: a site list with Keep is a bad argument (22023)');
select is(pg_temp.hres(43, 'keep_at_holder'), 'kept_at_holder', 'hold_keep: an admin with Manhour edit keeps the hours at A');
select is(pg_temp.hline(43) || '|' || pg_temp.claimat(43) || '|' || pg_temp.cell(43) || '|' || pg_temp.src(43), 'BORROWED:amended|none|' || pg_temp.d(1) || '|09:00|17:00|8.00|soundoff', 'hold_keep: B''s line is Borrowed, B''s claim is gone, A''s cell is untouched');
select is((select resolved_by::text || ':' || outcome from public.dtr_source_conflicts where guard_id = pg_temp.g(143) and resolution = 'held_closed_period'), pg_temp.u(1)::text || ':kept_at_holder', 'hold_keep: resolved_by is the JWT user');
select is(pg_temp.hnotes(43, 'hold_kept') || ':' || pg_temp.audits(43), '1:1', 'hold_keep: B''s filer is told (hold_kept) and ONE audit row is written in the transaction');
select is((select actor_id::text from public.audit_log where action = 'dar.closed_cell_hold_resolved' and (metadata ->> 'guard_id') = pg_temp.g(143)::text), pg_temp.u(1)::text, 'hold_keep: the audit row names the deciding admin');
-- hold_keep_sticks: A reopens, B marks the guard Present again
do $d$ begin perform pg_temp.reopen_a(43); end $d$;
update public.dar_entries set status_code = 'present', draft_or_submitted = 'amended' where id = pg_temp.e(2043);
select is(pg_temp.opens(43) || ':' || pg_temp.hbells(43) || ':' || pg_temp.ovw(43) || ':' || pg_temp.cell(43), '1:2:0:' || pg_temp.d(1) || '|09:00|17:00|8.00', 'hold_keep_sticks: after Keep a later B filing is a NEW hold (one new bell), A''s cell stays although A is open (before: the cell moved to B)');
select is(pg_temp.hres(43, 'count_at_attempt', array[]::uuid[]), 'counted_at_attempt', 'hold_keep_sticks: a later Count at B still moves the cell');
select is(pg_temp.cell(43) || '|' || pg_temp.ovw(43), pg_temp.d(2) || '|08:00|20:00|12.00|1', 'hold_keep_sticks: the cell is B''s and the overwrite is recorded');

-- Count at B with A closed (guard 145)
do $d$ begin perform pg_temp.hw(45); end $d$; do $d$ begin perform pg_temp.bf(45, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.hres(45, 'count_at_attempt', array[]::uuid[]), 'EWT01', 'hold_count: Count with no closed site named while A is closed (EWT01)');
select is(pg_temp.hres(45, 'count_at_attempt', array[pg_temp.d(1)], 1, 'stale-token'), 'EWT01', 'hold_count: a stale token (EWT01)');
select is(pg_temp.audits(45) || ':' || pg_temp.cell(45), '0:' || pg_temp.d(1) || '|09:00|17:00|8.00', 'hold_count: a refused Count writes no audit row and moves nothing');
select is(pg_temp.hres(45, 'count_at_attempt', array[pg_temp.d(1)], 2), '42501', 'deny: a view-only admin cannot Count');
select is(pg_temp.hres(45, 'count_at_attempt', array[pg_temp.d(1)]), 'counted_at_attempt', 'hold_count: Count at B naming {A}');
select is(pg_temp.cell(45) || '|' || pg_temp.src(45) || '|' || pg_temp.ovw(45) || '|' || (select closed_override_sites::text from public.dtr_source_conflicts where guard_id = pg_temp.g(145) and resolution = 'held_closed_period'),
  pg_temp.d(2) || '|08:00|20:00|12.00|dar|1|' || array[pg_temp.d(1)]::text, 'hold_count: the cell is B''s, one overwritten row, closed_override_sites = {A}');
select is(pg_temp.hnotes(45, 'hold_counted') || ':' || pg_temp.audits(45) || ':' || pg_temp.opens(45), '1:1:0', 'hold_count: B''s filer is told, one audit row, no open hold');
-- a line that still needs its times (guard 146)
do $d$ begin perform pg_temp.hw(46); end $d$; do $d$ begin perform pg_temp.bf(46, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
update public.dar_entries set time_in = null, time_out = null where id = pg_temp.e(2046);
select is(pg_temp.hres(46, 'count_at_attempt', array[pg_temp.d(1)]), 'EWT05', 'hold_count: B''s line lost its times, so Count is refused (EWT05)');
-- B deletes its line: the reconcile keeps A's cell; the hold is sorted; only Close is left (guard 147)
do $d$ begin perform pg_temp.hw(47); end $d$; do $d$ begin perform pg_temp.bf(47, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
delete from public.dar_entries where id = pg_temp.e(2047);
select is(pg_temp.cell(47) || '|' || pg_temp.src(47) || '|' || (pg_temp.hrow(47) ->> 'state'), pg_temp.d(1) || '|09:00|17:00|8.00|soundoff|sorted', 'hold_release_keeps_cell: B deleting its line leaves A''s sound-off cell (before: the rebuild deleted it) and the hold is sorted');
select is(pg_temp.hres(47, 'count_at_attempt', array[pg_temp.d(1)]), 'EWT01', 'hold_close: Count on a sorted hold (EWT01)');
select is(pg_temp.hres(47, 'keep_at_holder'), 'EWT01', 'hold_close: Keep on a sorted hold (EWT01)');
select is(pg_temp.hres(47, 'close') || ':' || pg_temp.hnotes(47, 'hold_kept') || ':' || pg_temp.audits(47), 'closed_stale:0:1', 'hold_close: Close resolves it, no notice, one audit row');
-- hold_guard_swap_keep_refused (guard 148; the other guard is 111)
do $d$ begin perform pg_temp.hw(48); end $d$; do $d$ begin perform pg_temp.bf(48, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
create temp table t_swap as select pg_temp.hrow(48) ->> 'token' as tok, (select id from public.dtr_entries where guard_id = pg_temp.g(148) and work_date = pg_temp.dd(48)) as cid;
update public.dar_entries set guard_id = pg_temp.g(11) where id = pg_temp.e(2048);
select is((select (id = (select cid from t_swap))::text || ':' || coalesce(confirmed_at::text, '') from public.dtr_entries where guard_id = pg_temp.g(148) and work_date = pg_temp.dd(48)) || ':' || (pg_temp.hrow(48) ->> 'state'), 'true::sorted', 'hold_guard_swap_keep_refused: G1''s cell at A is unchanged after the swap and the state is sorted');
select is(pg_temp.hres(48, 'keep_at_holder', null, 1, (select tok from t_swap)), 'EWT01', 'hold_guard_swap_keep_refused: Keep with the old token (EWT01)');
select is(pg_temp.hres(48, 'keep_at_holder'), 'EWT01', 'hold_guard_swap_keep_refused: Keep with a fresh token (EWT01; before: the line of the OTHER guard went Borrowed)');
select is(pg_temp.hline(48) || '|' || (select detachment_id::text from public.dtr_entries where guard_id = pg_temp.g(11) and work_date = pg_temp.dd(48)), 'present:submitted|' || pg_temp.d(2), 'hold_guard_swap_keep_refused: the other guard''s line is still present and their cell is at B');
-- hold_sticky_new_row_same_site (guard 152)
do $d$ begin perform pg_temp.hw(52); end $d$; do $d$ begin perform pg_temp.bf(52, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(52); end $d$;
update public.dar_entries set guard_id = null where id = pg_temp.e(2052);
do $d$ begin perform pg_temp.bf(52, null, 4, true, true, 'present', 'DS', 3052); end $d$;
select is(pg_temp.cell(52) || '|' || pg_temp.ovw(52) || '|' || (select dar_entry_id::text || ':' || hold_count from public.dtr_source_conflicts where guard_id = pg_temp.g(152) and resolved_at is null),
  pg_temp.d(1) || '|09:00|17:00|8.00|0|' || pg_temp.e(3052) || ':2', 'hold_sticky_new_row_same_site: the cell stays at A (A reopened), no overwritten row, the hold is rebound to the new line (before: the cell moved to B)');
-- hold_cell_removed_rederive (guard 149): A reopens, A's sound-offs are removed (rederive finds nothing to replay)
do $d$ begin perform pg_temp.hw(49); end $d$; do $d$ begin perform pg_temp.bf(49, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(49); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(149) and work_date = pg_temp.dd(49);   -- the state after A's sound-offs are soft-deleted (the fixture site owns its hours, so the real delete is skipped)
select public.rederive_dtr_cell(pg_temp.g(149), pg_temp.dd(49));
select is(pg_temp.cell(49) || '|' || pg_temp.src(49) || '|' || (pg_temp.hrow(49) ->> 'state'), pg_temp.d(2) || '|08:00|20:00|12.00|dar|sorted', 'hold_cell_removed_rederive: the removed cell comes back at B (before: none)');
-- hold_cell_removed_b_closed (guard 150): B closed too
do $d$ begin perform pg_temp.hw(50); end $d$; do $d$ begin perform pg_temp.period(50, 2, 'closed'); end $d$; do $d$ begin perform pg_temp.bf(50, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(50); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(150) and work_date = pg_temp.dd(50);
select public.rederive_dtr_cell(pg_temp.g(150), pg_temp.dd(50));
select is(pg_temp.cell(50) || '|' || (pg_temp.hrow(50) ->> 'state'), 'none|no_time_record', 'hold_cell_removed_b_closed: B''s pay is closed, so no cell and the hold says no_time_record');
select is(pg_temp.hres(50, 'close'), 'EWT01', 'hold_cell_removed_b_closed: Close is refused (before: it succeeded)');
select is(pg_temp.hres(50, 'count_at_attempt', array[]::uuid[]), 'EWT01', 'hold_cell_removed_b_closed: Count with {} is refused');
select is(pg_temp.hres(50, 'count_at_attempt', array[pg_temp.d(2)]) || '|' || pg_temp.cell(50), 'counted_at_attempt|' || pg_temp.d(2) || '|08:00|20:00|12.00', 'hold_cell_removed_b_closed: Count {B} puts the cell at B');
select is((select closed_override_sites::text from public.dtr_source_conflicts where guard_id = pg_temp.g(150) and resolution = 'held_closed_period'), array[pg_temp.d(2)]::text, 'hold_cell_removed_b_closed: closed_override_sites = {B}');
-- hold_cell_deleted_by_admin (guard 151): B open
do $d$ begin perform pg_temp.hw(51); end $d$; do $d$ begin perform pg_temp.bf(51, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(151) and work_date = pg_temp.dd(51);
select is(pg_temp.hrow(51) ->> 'state', 'no_time_record', 'hold_cell_deleted_by_admin: a direct DELETE of A''s cell leaves a hold in no_time_record');
select is(pg_temp.hres(51, 'count_at_attempt', array[]::uuid[]) || '|' || pg_temp.cell(51), 'counted_at_attempt|' || pg_temp.d(2) || '|08:00|20:00|12.00', 'hold_cell_deleted_by_admin: Count with {} while B is open puts the cell at B');
-- hold_bell_once: a service-role / plain SQL filer; the approved #2923 move leaves no hold and no bell
do $d$ begin perform pg_temp.hw(53); end $d$;
do $d$ begin perform pg_temp.bf(53); end $d$;
select is(pg_temp.opens(53) || ':' || pg_temp.hbells(53), '1:1', 'hold_bell_once: a plain SQL writer creates the hold AND the bell (before: no hold)');
do $d$ begin perform pg_temp.w(54); end $d$; do $d$ begin perform pg_temp.dec(54); end $d$; do $d$ begin perform pg_temp.period(54, 3, 'closed'); end $d$;
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(1054);
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(154), pg_temp.d(3), pg_temp.dd(54), pg_temp.tm(54, 9), pg_temp.tm(54, 17), 'present', 'DS', 8, 8, 'soundoff');
do $d$ begin perform pg_temp.res(54, 'allow_closed', array[pg_temp.d(3)]); end $d$;
select is(pg_temp.bf(54, 3) || '|' || pg_temp.flush() || '|' || pg_temp.cell(54) || '|' || pg_temp.opens(54) || ':' || pg_temp.hbells(54), 'ok|ok|' || pg_temp.d(2) || '|08:00|20:00|12.00|0:0', 'hold_exemption: an approved #2923 move over a closed cell overwrites, with no hold and no bell left');
-- count_preview_matches: present with times, Absent, leave (guards 155, 156, 157)
do $d$ begin perform pg_temp.hw(55); end $d$; do $d$ begin perform pg_temp.bf(55, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hw(56); end $d$; do $d$ begin perform pg_temp.bf(56, 3, 3, false, false, (select code from public.dar_status_codes where propagates_to_dtr and not counts_as_present and dtr_status = 'absent' limit 1)); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hw(57); end $d$; do $d$ begin perform pg_temp.bf(57, 3, 3, false, false, (select code from public.dar_status_codes where propagates_to_dtr and not counts_as_present and dtr_status = 'leave' limit 1)); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
create temp table t_prev as select n, pg_temp.hrow(n) -> 'count_result' as cr from generate_series(55, 57) n;
do $d$ begin perform pg_temp.hres(55, 'count_at_attempt', array[pg_temp.d(1)]); end $d$; do $d$ begin perform pg_temp.hres(56, 'count_at_attempt', array[pg_temp.d(1)]); end $d$; do $d$ begin perform pg_temp.hres(57, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
select is((select (p.cr ->> 'status') = c.status and (p.cr ->> 'hours')::numeric = c.hours_worked from t_prev p, public.dtr_entries c where p.n = 55 and c.guard_id = pg_temp.g(155) and c.work_date = pg_temp.dd(55)), true, 'count_preview_matches: a present line with times');
select is((select (p.cr ->> 'status') = c.status and (p.cr ->> 'hours')::numeric = c.hours_worked from t_prev p, public.dtr_entries c where p.n = 56 and c.guard_id = pg_temp.g(156) and c.work_date = pg_temp.dd(56)), true, 'count_preview_matches: an Absent line zeroes A''s closed hours (the list says so before)');
select is((select (p.cr ->> 'status') = c.status and (p.cr ->> 'hours')::numeric = c.hours_worked from t_prev p, public.dtr_entries c where p.n = 57 and c.guard_id = pg_temp.g(157) and c.work_date = pg_temp.dd(57)), true, 'count_preview_matches: a leave line');
select is((select hours_worked::text || '|' || detachment_id::text from public.dtr_entries where guard_id = pg_temp.g(156) and work_date = pg_temp.dd(56)), '0.00|' || pg_temp.d(2), 'count_preview_matches: Absent at B means 0 hours at B');
-- history_after_count (guard 158): A's confirmation + review, A's supervisor = user 7
do $d$ begin perform pg_temp.hw(58); end $d$;
update public.dtr_entries set confirmed_at = now(), confirmed_by = pg_temp.u(1) where guard_id = pg_temp.g(158) and work_date = pg_temp.dd(58);
insert into public.sa_coverup_reviews (dtr_entry_id) select id from public.dtr_entries where guard_id = pg_temp.g(158) and work_date = pg_temp.dd(58);
do $d$ begin perform pg_temp.bf(58, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.histn(58, 7) || '|' || pg_temp.histn(58, 3), '1|0|1|0|0|0', 'history_after_count: while held, A''s supervisor reads A''s history and B''s supervisor reads none');
do $d$ begin perform pg_temp.hres(58, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
select is(pg_temp.histn(58, 3) || '|' || pg_temp.histn(58, 7) || '|' || pg_temp.histn(58, 1), '0|0|0|0|0|0|1|1|1', 'history_after_count: after Count at B the cell is B''s; B''s supervisor reads none of A''s history, A''s none either, the admin all three (before 1a/1b: B read it)');

-- the list, report and history RPCs: allow AND deny
select is(pg_temp.st($q$select count(*) from public.dtr_source_conflicts$q$), 'ok', 'baseline: the superuser reads the table');
set local role authenticated; select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(3) || '","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.dar_closed_cell_holds()'), '42501', 'deny: a supervisor cannot list the holds');
select is(pg_temp.st('select * from public.dar_source_conflict_history()'), '42501', 'deny: a supervisor cannot read the history');
select is(pg_temp.st($q$select * from public.dar_report_closed_holds(pg_temp.d(2), pg_temp.dd(40))$q$), '42501', 'deny: dar_report_closed_holds is service role only');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(5) || '","role":"authenticated"}', true);
select is(pg_temp.st('select * from public.dar_closed_cell_holds()'), '42501', 'deny: an admin without Manhour cannot list the holds');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(1) || '","role":"authenticated"}', true);
select is(pg_temp.st($q$update public.dtr_source_conflicts set outcome = 'closed_stale'$q$), '42501', 'deny: an admin cannot UPDATE dtr_source_conflicts directly');
select is(pg_temp.st($q$select * from public.dar_source_conflict_history(null, '2032-02-02', '2032-02-01')$q$), '22023', 'history: from after to is a bad argument (22023)');
select is((select count(*)::int from public.dar_source_conflict_history() h where h.resolution = 'held_closed_period' and h.resolved_at is null), 0, 'history: open holds are not in the history (they live on the list)');
select is((select count(*)::int from public.dar_closed_cell_holds() h where h.guard_id = pg_temp.g(140) and h.can_edit), 1, 'allow: an admin with Manhour edit lists the open hold, can_edit true');
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(2) || '","role":"authenticated"}', true);
select is((select count(*)::int from public.dar_closed_cell_holds() h where h.guard_id = pg_temp.g(140) and not h.can_edit), 1, 'allow: a view-only Manhour admin lists the hold with can_edit false');
reset role; select set_config('request.jwt.claims', '', true);
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.dar_report_closed_holds(pg_temp.d(2), pg_temp.dd(40))), 1, 'report: the service role gets the live hold at B for that day');
select is((select count(*)::int from public.dar_report_closed_holds(pg_temp.d(2), pg_temp.dd(40), array[pg_temp.e(9999)])), 0, 'report: p_entry_ids narrows to the lines just written');
select is((select count(*)::int from public.dar_report_closed_holds(pg_temp.d(2), pg_temp.dd(47))), 0, 'report: a sorted hold shows no badge');
reset role;

-- ---- more #2968 PR 1b arms (R2, stale token, release by draft, charts, history RPC, report ids) -------------------------------------------------------------------
-- Failure each catches: R2 = a stale hold of B captured site C's filing (or let C overwrite a closed A); stale token = a Keep confirmed against hours that changed since the screen; release by draft = B drafting its line
-- deleted A's cell; charts = the confirm not naming the saved time charts; history = the new RPC leaking open holds, ignoring a filter or mis-paging.
-- the query as a real session (who) returning its single text value, or the SQLSTATE
create function pg_temp.asq(who int, q text) returns text language plpgsql as $$ declare r text; begin
  execute 'set local role authenticated'; perform set_config('request.jwt.claims', '{"sub":"' || pg_temp.u(who)::text || '","role":"authenticated"}', true);
  begin execute q into r; exception when others then r := sqlstate; end;
  execute 'reset role'; perform set_config('request.jwt.claims', '', true); return r; end $$;
grant execute on function pg_temp.asq(int, text) to public;
-- R2 (guards 160, 161): B drops its line, A reopens / stays closed, C files
do $d$ begin perform pg_temp.hw(60); end $d$; do $d$ begin perform pg_temp.bf(60, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
delete from public.dar_entries where id = pg_temp.e(2060);
do $d$ begin perform pg_temp.reopen_a(60); end $d$;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted, updated_by_user_id)
  values (pg_temp.e(2160), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(60), 'DS', pg_temp.g(160), pg_temp.tm(60, 8), pg_temp.tm(60, 20), 'present', 'submitted', pg_temp.u(3));
select is(pg_temp.opens(60) || ':' || pg_temp.cell(60) || ':' || (select outcome || '/' || held_by::text from public.dtr_source_conflicts where guard_id = pg_temp.g(160) and resolution = 'held_closed_period'),
  '0:' || pg_temp.d(3) || '|08:00|20:00|12.00:closed_stale/' || pg_temp.u(3), 'hold_r2_reopened: the old hold is retired (filer kept) and C overwrites the reopened A');
do $d$ begin perform pg_temp.hw(61); end $d$; do $d$ begin perform pg_temp.bf(61, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
delete from public.dar_entries where id = pg_temp.e(2061);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted, updated_by_user_id)
  values (pg_temp.e(2161), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(61), 'DS', pg_temp.g(161), pg_temp.tm(61, 8), pg_temp.tm(61, 20), 'present', 'submitted', pg_temp.u(3));
select is(pg_temp.opens(61) || ':' || pg_temp.cell(61) || ':' || (select attempt_detachment_id::text from public.dtr_source_conflicts where guard_id = pg_temp.g(161) and resolved_at is null) || ':' || (select count(*)::text from public.dtr_source_conflicts where guard_id = pg_temp.g(161) and outcome = 'closed_stale'),
  '1:' || pg_temp.d(1) || '|09:00|17:00|8.00:' || pg_temp.d(3) || ':1', 'hold_r2_closed: A still closed, so B''s old hold is retired and a new hold binds C; A''s cell stays');
-- stale token (guard 162): the hours behind the screen change
do $d$ begin perform pg_temp.hw(62); end $d$; do $d$ begin perform pg_temp.bf(62, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
create temp table t_tok as select pg_temp.hrow(62) ->> 'token' as tok;
update public.dtr_entries set hours_rendered = 7.5 where guard_id = pg_temp.g(162) and work_date = pg_temp.dd(62);
select is(pg_temp.hres(62, 'keep_at_holder', null, 1, (select tok from t_tok)), 'EWT01', 'hold_stale_token: the hours changed after the screen was drawn (EWT01)');
select is(pg_temp.hres(62, 'keep_at_holder'), 'kept_at_holder', 'hold_stale_token: a fresh token succeeds');
-- release by draft (guard 165)
do $d$ begin perform pg_temp.hw(65); end $d$; do $d$ begin perform pg_temp.bf(65, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
update public.dar_entries set draft_or_submitted = 'draft' where id = pg_temp.e(2065);
select is(pg_temp.cell(65) || '|' || pg_temp.src(65) || '|' || (pg_temp.hrow(65) ->> 'state'), pg_temp.d(1) || '|09:00|17:00|8.00|soundoff|sorted', 'hold_release_keeps_cell: B drafting its line leaves A''s cell and the hold is sorted');
-- VG-1: a saved chart of A covering the day is named on the list
do $d$ begin perform pg_temp.hw(64); end $d$; do $d$ begin perform pg_temp.bf(64, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
insert into public.clients (id, name) values ('dc800000-0000-4000-8000-000000000001', 'ZZ DC Client');
insert into public.dmc_documents (client_id, detachment_id, period_code, period_type, period_start, period_end, signed_at) values ('dc800000-0000-4000-8000-000000000001', pg_temp.d(1), 'ZZ-DC-CHART', 'payroll', pg_temp.dd(64) - 3, pg_temp.dd(64) + 3, now());
select is((pg_temp.hrow(64) -> 'charts' -> 0 ->> 'signed') || ':' || (pg_temp.hrow(64) -> 'charts' -> 0 ->> 'has_snapshot') || ':' || jsonb_array_length(pg_temp.hrow(64) -> 'charts'), 'true:false:1', 'hold_charts: the list names A''s saved chart (signed, no snapshot)');
-- the history RPC (read-only; open holds excluded)
create temp table t_hc as select count(*)::text as c from public.dtr_source_conflicts where not (resolution = 'held_closed_period' and resolved_at is null);
select is(pg_temp.asq(1, 'select max(total_count) from public.dar_source_conflict_history()'), (select c from t_hc), 'history: total_count is every non-open row');
select is(pg_temp.asq(1, 'select count(*) from (select h.created_at, lag(h.created_at) over () as prev from public.dar_source_conflict_history() h) q where q.prev < q.created_at'), '0', 'history: newest first');
select is(pg_temp.asq(1, format('select count(*) from public.dar_source_conflict_history(%L) h where h.guard_id = %L', pg_temp.d(2), pg_temp.g(145))) || ':' || pg_temp.asq(1, format('select count(*) from public.dar_source_conflict_history(%L) h where h.guard_id = %L', pg_temp.d(3), pg_temp.g(145))),
  '1:0', 'history: the site filter matches the filing site (a resolved hold shows under B, not under an unrelated site)');
select is(pg_temp.asq(1, format('select h.outcome || %L || h.closed_override_sites::text from public.dar_source_conflict_history(null, %L, %L) h where h.guard_id = %L and h.resolution = %L', '|', pg_temp.dd(45), pg_temp.dd(45), pg_temp.g(145), 'held_closed_period')),
  'counted_at_attempt|' || array[pg_temp.d(1)]::text, 'history: a resolved hold carries its outcome and closed_override_sites');
select is(pg_temp.asq(1, format('select count(*) from public.dar_source_conflict_history(null, %L, %L) h where h.guard_id <> %L', pg_temp.dd(45), pg_temp.dd(45), pg_temp.g(145))), '0', 'history: the date filter narrows to that day');
select is(pg_temp.asq(1, $q$select count(*) from public.dar_source_conflict_history(null, null, null, 'nope')$q$), '0', 'history: an unknown source is zero rows, not an error');
select is(pg_temp.asq(1, $q$select count(*) from public.dar_source_conflict_history(null, null, null, 'soundoff') h where h.from_source <> 'soundoff' and h.to_source <> 'soundoff'$q$), '0', 'history: the source filter matches from or to');
select is(pg_temp.asq(1, 'select count(*) from public.dar_source_conflict_history(null, null, null, null, 1, 1)') || ':' || pg_temp.asq(1, 'select max(total_count) from public.dar_source_conflict_history(null, null, null, null, 1, 1)'), '1:' || (select c from t_hc), 'history: limit 1 offset 1 returns one row and the full total_count');
select is(pg_temp.asq(1, 'select count(*) from public.dar_source_conflict_history(null, null, null, null, 0, 0)'), '22023', 'history: a limit below 1 is a bad argument');
select is(pg_temp.asq(5, 'select count(*) from public.dar_source_conflict_history()'), '42501', 'deny: an admin without Manhour cannot read the history');
-- the report RPC narrows to the lines just written
set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.dar_report_closed_holds(pg_temp.d(2), pg_temp.dd(40), array[pg_temp.e(2040)])), 1, 'report: p_entry_ids that name the held line return it');
reset role;

-- ---- #2968 PR 1b: the remaining arms (overnight, exemption negative, hold survives reopen, charts, rederive through the real path, release keeps a confirmed cell) ---------------------------------
-- Failure each catches:
--   hold_overnight            : an NS line whose work date is the last closed day of A but that ends after midnight was judged on its END date (open) and overwrote A's closed cell, or the hold / list / history carried the end date
--   hold_exemption_negative   : the #2923 exemption widened to ANY closed cell: an approved {A} move overwrote the closed cell of a site the office never approved (C), or left a stray hold when the move did run
--   hold_survives_reopen      : A reopening (or B closing meanwhile) retired the hold, so B's re-save overwrote A's cell without the office's confirm; Count {} on a closed B went through
--   hold_charts               : the confirm did not name an unsigned chart, a chart with a snapshot, B's chart, or listed a voided / non-covering one
--   hold_cell_removed_rederive: soft-deleting A's sound-offs (the real trigger path) left the guard with no time record while B's line was live
--   hold_release_keeps_cell   : B deleting its line / swapping its guard, with REPLAYABLE sound-offs at A, let the rebuild delete A's confirmed cell and replay a new one (new id, confirmation and its audit history gone)
-- hs(n): the cell comes from REAL sound-offs at A (09:00-17:00, 8 h), optionally confirmed (one 'confirmed' audit row); A's pay is closed on that day.
create function pg_temp.so(n int, k int) returns uuid language sql immutable as $$ select ('dc900000-0000-4000-8000-0000000c' || lpad((n * 10 + k)::text, 4, '0'))::uuid $$;
create function pg_temp.hs(n int, confirm boolean default false) returns void language plpgsql as $$ begin
  insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(100 + n), 'guard', 'on_duty', 'ZZ DC Guard ' || (100 + n));
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(n, 1), pg_temp.g(100 + n), pg_temp.u(1), pg_temp.d(1), 'DS', 'start', pg_temp.tm(n, 9));
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(n, 2), pg_temp.g(100 + n), pg_temp.u(1), pg_temp.d(1), 'DS', 'end', pg_temp.tm(n, 17), 8);
  if confirm then update public.dtr_entries set confirmed_at = now(), confirmed_by = pg_temp.u(1) where guard_id = pg_temp.g(100 + n) and work_date = pg_temp.dd(n); end if;
  perform pg_temp.period(n, 1, 'closed'); end $$;
-- id, source, hours and the confirmation of the cell, plus how many audit rows hang on it (they cascade-delete with the cell)
create function pg_temp.cellx(n int) returns text language sql as $$
  select coalesce((select c.id::text || '|' || c.source || '|' || coalesce(c.hours_worked::text, '-') || '|' || coalesce(c.hours_rendered::text, '-') || '|' || coalesce(c.confirmed_at::text, '-')
                          || '|' || (select count(*) from public.dtr_confirmation_audit a where a.dtr_entry_id = c.id)::text
                     from public.dtr_entries c where c.guard_id = pg_temp.g(100 + n) and c.work_date = pg_temp.dd(n)), 'none') $$;
create function pg_temp.hrows(n int) returns int language sql as $$ select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.g(100 + n) and resolution = 'held_closed_period' $$;
grant execute on function pg_temp.so(int, int), pg_temp.hs(int, boolean), pg_temp.cellx(int), pg_temp.hrows(int) to public;
create temp table t_rel (n int primary key, x text);

-- hold_overnight (guard 171): A's NS cell 20:00 -> 08:00 next day, A closed on the START day only; B's NS line ends the next morning (an open day)
insert into public.employees (id, employee_type, status, full_name) values (pg_temp.g(171), 'guard', 'on_duty', 'ZZ DC Guard 171');
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(171), pg_temp.d(1), pg_temp.dd(71), pg_temp.tm(71, 20), pg_temp.tm(71, 32), 'present', 'NS', 12, 12, 'soundoff');
do $d$ begin perform pg_temp.period(71, 1, 'closed'); end $d$;
select is(pg_temp.bf(71, 3, 3, true, true, 'present', 'NS') || '|' || pg_temp.flush(), 'ok|ok', 'hold_overnight: B files an NS line on the last closed day of A that ends after midnight');
select is(pg_temp.cell(71) || '|' || pg_temp.src(71) || '|' || pg_temp.opens(71) || '|' || pg_temp.ovw(71), pg_temp.d(1) || '|20:00|08:00|12.00|soundoff|1|0', 'hold_overnight: A''s closed cell is untouched and held (before: judged on the open end day, overwritten)');
select is((select work_date::text || ':' || ((new_time_out at time zone 'Asia/Manila')::date = work_date + 1)::text from public.dtr_source_conflicts where guard_id = pg_temp.g(171) and resolved_at is null),
  pg_temp.dd(71)::text || ':true', 'hold_overnight: the hold carries the START day as its work date although B''s line ends the next day');
select is((pg_temp.hrow(71) ->> 'work_date') || ':' || (pg_temp.hrow(71) ->> 'state'), pg_temp.dd(71)::text || ':held', 'hold_overnight: the list shows the start day');
select is(pg_temp.hres(71, 'keep_at_holder'), 'kept_at_holder', 'hold_overnight: Keep at A resolves it');
select is(pg_temp.asq(1, format('select count(*) from public.dar_source_conflict_history(null, %L, %L) h where h.guard_id = %L and h.resolution = %L', pg_temp.dd(71), pg_temp.dd(71), pg_temp.g(171), 'held_closed_period'))
  || ':' || pg_temp.asq(1, format('select count(*) from public.dar_source_conflict_history(null, %L, %L) h where h.guard_id = %L and h.resolution = %L', pg_temp.dd(71) + 1, pg_temp.dd(71) + 1, pg_temp.g(171), 'held_closed_period')),
  '1:0', 'hold_overnight: the history finds the resolved hold on the start day, not on the end day');

-- hold_exemption_negative (guard 172): an approved {A} move, then the cell is replaced by a cell at C (closed, never approved) and B is re-applied, all in one transaction (a savepoint stands in for the failed commit)
do $d$ begin perform pg_temp.w(72); end $d$; do $d$ begin perform pg_temp.dec(72); end $d$; do $d$ begin perform pg_temp.period(72, 1, 'closed'); end $d$;
do $d$ begin perform pg_temp.res(72, 'allow_closed', array[pg_temp.d(1)]); end $d$;
savepoint p2a;
do $d$ begin perform pg_temp.bf(72, 3); end $d$;
select is(pg_temp.cell(72) || '|' || pg_temp.opens(72) || '|' || pg_temp.hrows(72), pg_temp.d(2) || '|08:00|20:00|12.00|0|0', 'hold_exemption_negative: the approved {A} move overwrote A''s closed cell, with no hold (the exemption still works)');
delete from public.dtr_entries where guard_id = pg_temp.g(172) and work_date = pg_temp.dd(72);
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(172), pg_temp.d(3), pg_temp.dd(72), pg_temp.tm(72, 9), pg_temp.tm(72, 17), 'present', 'DS', 8, 8, 'soundoff');
do $d$ begin perform pg_temp.period(72, 3, 'closed'); end $d$;
update public.dar_entries set time_out = pg_temp.tm(72, 21) where id = pg_temp.e(2072);
select is(pg_temp.cell(72) || '|' || pg_temp.src(72) || '|' || pg_temp.opens(72) || '|' || (select attempt_detachment_id::text from public.dtr_source_conflicts where guard_id = pg_temp.g(172) and resolved_at is null),
  pg_temp.d(3) || '|09:00|17:00|8.00|soundoff|1|' || pg_temp.d(2), 'hold_exemption_negative: C was not approved, so B''s re-apply holds and C''s closed cell is intact (before: the move''s exemption overwrote it)');
select is(pg_temp.flush(), '23514', 'hold_exemption_negative: the move''s commit-time check refuses a cell that ends off B (23514)');
rollback to savepoint p2a;
select is(pg_temp.opens(72) || ':' || pg_temp.hrows(72) || ':' || pg_temp.cell(72) || ':' || pg_temp.claimat(72), '0:0:' || pg_temp.d(1) || '|08:00|20:00|12.00:' || pg_temp.d(1), 'hold_exemption_negative: after the rollback no hold is left and A is as before');
-- a successful move with a LIVE A holder line over a sound-off cell at the approved closed A: no hold, no bell (the BORROWED update re-applies B before the move is stamped)
do $d$ begin perform pg_temp.w(73); end $d$; do $d$ begin perform pg_temp.dec(73); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(173) and work_date = pg_temp.dd(73);
insert into public.dtr_entries (guard_id, detachment_id, work_date, time_in, time_out, status, shift, hours_worked, hours_rendered, source) values (pg_temp.g(173), pg_temp.d(1), pg_temp.dd(73), pg_temp.tm(73, 9), pg_temp.tm(73, 17), 'present', 'DS', 8, 8, 'soundoff');
do $d$ begin perform pg_temp.period(73, 1, 'closed'); end $d$;
do $d$ begin perform pg_temp.res(73, 'allow_closed', array[pg_temp.d(1)]); end $d$;
insert into t_rel select 73, count(*)::text from public.admin_notifications where resource_type = 'dtr_source_conflicts';
do $d$ begin perform pg_temp.bf(73, 3); end $d$;
select is(pg_temp.flush() || '|' || pg_temp.aline(73) || '|' || pg_temp.cell(73) || '|' || pg_temp.src(73) || '|' || pg_temp.hrows(73), 'ok|BORROWED:amended:' || pg_temp.u(3) || '|' || pg_temp.d(2) || '|08:00|20:00|12.00|dar|0', 'hold_exemption: a live A holder line over a closed, approved sound-off cell: the move runs, the cell is B''s, no hold was left');
select is((select count(*)::text from public.admin_notifications where resource_type = 'dtr_source_conflicts'), (select x from t_rel where n = 73), 'hold_exemption: no hold bell was left either');

-- hold_survives_reopen (guard 174): hold, A reopens, B closes, B re-saves
do $d$ begin perform pg_temp.hw(74); end $d$; do $d$ begin perform pg_temp.bf(74, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.reopen_a(74); end $d$; do $d$ begin perform pg_temp.period(74, 2, 'closed'); end $d$;
update public.dar_entries set time_out = pg_temp.tm(74, 21) where id = pg_temp.e(2074);
select is(pg_temp.cell(74) || '|' || pg_temp.src(74) || '|' || pg_temp.opens(74) || '|' || pg_temp.ovw(74) || '|' || (select hold_count || ':' || new_time_out::text from public.dtr_source_conflicts where guard_id = pg_temp.g(174) and resolved_at is null),
  pg_temp.d(1) || '|09:00|17:00|8.00|soundoff|1|0|2:' || pg_temp.tm(74, 21)::text, 'hold_survives_reopen: A open and B closed, B''s re-save refreshes the hold and A''s cell stays (before: no hold, the cell moved to closed B)');
select is(pg_temp.hres(74, 'count_at_attempt', array[]::uuid[]), 'EWT01', 'hold_survives_reopen: Count naming no closed site while B is closed (EWT01)');
select is(pg_temp.hres(74, 'count_at_attempt', array[pg_temp.d(2)]) || '|' || pg_temp.cell(74), 'counted_at_attempt|' || pg_temp.d(2) || '|08:00|21:00|13.00', 'hold_survives_reopen: Count {B} moves the cell to B');

-- hold_charts (guard 175): A's signed chart with a snapshot, A's unsigned chart, B's signed chart; a voided one and one that does not cover the day are left out
do $d$ begin perform pg_temp.hw(75); end $d$; do $d$ begin perform pg_temp.bf(75, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
insert into public.dmc_documents (id, client_id, detachment_id, period_code, period_type, period_start, period_end, signed_at, voided_at) values
  ('dc800000-0000-4000-8000-0000000000a1', 'dc800000-0000-4000-8000-000000000001', pg_temp.d(1), 'ZZ-DC-CH75-S', 'payroll', pg_temp.dd(75) - 3, pg_temp.dd(75) + 3, now(), null),
  ('dc800000-0000-4000-8000-0000000000a2', 'dc800000-0000-4000-8000-000000000001', pg_temp.d(1), 'ZZ-DC-CH75-U', 'payroll', pg_temp.dd(75) - 3, pg_temp.dd(75) + 3, null, null),
  ('dc800000-0000-4000-8000-0000000000a3', 'dc800000-0000-4000-8000-000000000001', pg_temp.d(2), 'ZZ-DC-CH75-B', 'payroll', pg_temp.dd(75) - 3, pg_temp.dd(75) + 3, now(), null),
  ('dc800000-0000-4000-8000-0000000000a4', 'dc800000-0000-4000-8000-000000000001', pg_temp.d(1), 'ZZ-DC-CH75-V', 'payroll', pg_temp.dd(75) - 3, pg_temp.dd(75) + 3, now(), now()),
  ('dc800000-0000-4000-8000-0000000000a5', 'dc800000-0000-4000-8000-000000000001', pg_temp.d(1), 'ZZ-DC-CH75-X', 'payroll', pg_temp.dd(75) + 5, pg_temp.dd(75) + 9, now(), null);
insert into public.dmc_line_items (dmc_document_id) values ('dc800000-0000-4000-8000-0000000000a1');
select is((select string_agg((c ->> 'period_code') || ':' || (c ->> 'signed') || ':' || (c ->> 'has_snapshot'), ',' order by o) from jsonb_array_elements(pg_temp.hrow(75) -> 'charts') with ordinality as t(c, o)),
  'ZZ-DC-CH75-S:true:true,ZZ-DC-CH75-U:false:false,ZZ-DC-CH75-B:true:false', 'hold_charts: A''s signed chart with a snapshot, A''s unsigned chart, then B''s (has_snapshot only when line items exist; voided and non-covering charts are left out)');

-- A owns its hours from today in this fixture, so a sound-off at A would be evidence only (no cell): from here on A owns nothing before 2040, and the cells below come from real sound-offs
update public.detachments set is_dar_enabled = false where id = pg_temp.d(1);
update public.detachments set is_dar_enabled = true, dar_owns_hours_from = '2040-01-01' where id = pg_temp.d(1);
-- hold_cell_removed_rederive through the real path (guard 176): A's start and end sound-offs are soft-deleted (the trigger calls rederive_dtr_cell), A having reopened
do $d$ begin perform pg_temp.hs(76); end $d$; do $d$ begin perform pg_temp.bf(76, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(76); end $d$;
select is(pg_temp.cell(76) || '|' || pg_temp.src(76), pg_temp.d(1) || '|09:00|17:00|8.00|soundoff', 'hold_cell_removed_rederive: the held cell comes from real sound-offs');
update public.guard_soundoffs set deleted_at = now() where id = pg_temp.so(76, 1);
update public.guard_soundoffs set deleted_at = now() where id = pg_temp.so(76, 2);
select is(pg_temp.cell(76) || '|' || pg_temp.src(76) || '|' || (pg_temp.hrow(76) ->> 'state'), pg_temp.d(2) || '|08:00|20:00|12.00|dar|sorted', 'hold_cell_removed_rederive: soft-deleting both sound-offs puts the day back at B (before: no cell, the guard paid nowhere)');

-- hold_release_keeps_cell with replayable sound-offs (guards 177, 178): the confirmed cell keeps its id, hours, confirmation and audit rows
do $d$ begin perform pg_temp.hs(77, true); end $d$; do $d$ begin perform pg_temp.bf(77, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
insert into t_rel select 77, pg_temp.cellx(77);
delete from public.dar_entries where id = pg_temp.e(2077);
select is(pg_temp.cellx(77), (select x from t_rel where n = 77 and x like '%|1'), 'hold_release_keeps_cell: B deleting its line, with replayable sound-offs at A, leaves A''s confirmed cell as it was (before: the rebuild made a new cell, the confirmation and its audit row were gone)');
do $d$ begin perform pg_temp.hs(78, true); end $d$; do $d$ begin perform pg_temp.bf(78, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
insert into t_rel select 78, pg_temp.cellx(78);
update public.dar_entries set guard_id = pg_temp.g(12) where id = pg_temp.e(2078);
select is(pg_temp.cellx(78), (select x from t_rel where n = 78 and x like '%|1'), 'hold_release_keeps_cell: a guard swap on B''s line, with replayable sound-offs at A, leaves A''s confirmed cell as it was');

-- ---- #2968 PR 1b, round 1 fixes (R1-B1 .. R1-B6) -------------------------------------------------------------------------------------------------------------------------------
-- Failure each catches:
--   hold_resave_no_cell      : with the hold in no_time_record (A's cell gone) and B's pay closed, B re-saving its line inserted a cell at closed B with no office decision and no closed_override_sites
--   hold_counted_withdrawn   : after the office counted the day at B (closed A's pay moved away), B's supervisor withdrawing the line let the rebuild put the hours back into closed A's pay
--   hold_release_moved_cell  : the guard's sound-offs moved to site C and took the unedited cell off A, so B withdrawing its line rebuilt (deleted and replayed) the cell instead of leaving it
--   hold_held_by_caller      : a supervisor naming ANOTHER user in updated_by_user_id made that user the recipient of the decision notice (guard name, day, sites)
--   hold_table_service_write : the service role could mark / forge a hold decision straight on dtr_source_conflicts (no resolver gate, no token, no audit row)
--   hold_token_mapping       : the confirm token omitted the status-code mapping, so Count wrote zero hours after the code was re-mapped between the list and the click
-- R1-B1 (guard 179): A's cell is gone and B is closed too
do $d$ begin perform pg_temp.hw(79); end $d$; do $d$ begin perform pg_temp.period(79, 2, 'closed'); end $d$; do $d$ begin perform pg_temp.bf(79, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(179) and work_date = pg_temp.dd(79);
select is(pg_temp.cell(79) || '|' || (pg_temp.hrow(79) ->> 'state'), 'none|no_time_record', 'hold_resave_no_cell: setup, A''s cell is gone and the hold says no_time_record');
update public.dar_entries set time_out = pg_temp.tm(79, 21) where id = pg_temp.e(2079);
select is(pg_temp.cell(79) || '|' || (pg_temp.hrow(79) ->> 'state') || '|' || pg_temp.opens(79), 'none|no_time_record|1', 'hold_resave_no_cell: B''s re-save writes no cell at closed B and the hold stays open (before: a cell at B, no office decision)');
select is(pg_temp.hres(79, 'count_at_attempt', array[pg_temp.d(2)]) || '|' || pg_temp.cell(79), 'counted_at_attempt|' || pg_temp.d(2) || '|08:00|21:00|13.00', 'hold_resave_no_cell: the office''s Count {B} still puts the day at B (with the re-saved times)');
-- R1-B2 (guard 180): Count {A} moves closed A's pay to B, then B withdraws the line
do $d$ begin perform pg_temp.hs(80); end $d$; do $d$ begin perform pg_temp.bf(80, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.hres(80, 'count_at_attempt', array[pg_temp.d(1)]) || '|' || pg_temp.src(80) || '|' || pg_temp.cell(80), 'counted_at_attempt|dar|' || pg_temp.d(2) || '|08:00|20:00|12.00', 'hold_counted_withdrawn: setup, the office counted the day at B with closed A named');
delete from public.dar_entries where id = pg_temp.e(2080);
select is(pg_temp.cell(80), 'none', 'hold_counted_withdrawn: B withdrawing the counted line does not rebuild closed A''s cell from its sound-offs (before: A''s 09:00-17:00 came back)');
select is(pg_temp.hbells(80), 2, 'hold_counted_withdrawn: the office is told (a second bell on the hold) that the counted day has no time record');
-- control (guard 183): A reopened before the Count, so no closed pay moved: the withdrawal rebuilds A's cell as before
do $d$ begin perform pg_temp.hs(83); end $d$; do $d$ begin perform pg_temp.bf(83, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(83); end $d$;
do $d$ begin perform pg_temp.hres(83, 'count_at_attempt', array[]::uuid[]); end $d$;
delete from public.dar_entries where id = pg_temp.e(2083);
select is(pg_temp.cell(83) || '|' || pg_temp.hbells(83), pg_temp.d(1) || '|09:00|17:00|8.00|1', 'hold_counted_withdrawn: control, A was open at the Count, so the withdrawal replays A''s sound-offs and rings no extra bell');
-- R1-B3 (guard 181): the guard's sound-offs move to C and take the unedited cell off A while B's line is held; B withdraws the line
update public.detachments set is_dar_enabled = false where id = pg_temp.d(3);
update public.detachments set is_dar_enabled = true, dar_owns_hours_from = '2040-01-01' where id = pg_temp.d(3);
do $d$ begin perform pg_temp.hs(81, true); end $d$; do $d$ begin perform pg_temp.bf(81, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
update public.guard_soundoffs set detachment_id = pg_temp.d(3) where guard_id = pg_temp.g(181);   -- the guard's start and end are re-filed at C: the unedited cell moves with them
insert into t_rel select 81, pg_temp.cellx(81);
select is((select detachment_id::text from public.dtr_entries where guard_id = pg_temp.g(181) and work_date = pg_temp.dd(81)), pg_temp.d(3)::text, 'hold_release_moved_cell: setup, the sound-offs moved the unedited cell to C');
delete from public.dar_entries where id = pg_temp.e(2081);
select is(pg_temp.cellx(81), (select x from t_rel where n = 81), 'hold_release_moved_cell: B withdrawing its line leaves the moved cell as it was (before: deleted and replayed, a new cell id)');
-- R1-B4 (guards 182, 184): the hold names the caller, not a user the filer chose
do $d$ begin perform pg_temp.hw(82); end $d$; do $d$ begin perform pg_temp.bf(82, 3, 3, true, true, 'present', 'DS', null, 4); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is((select held_by::text from public.dtr_source_conflicts where guard_id = pg_temp.g(182) and resolved_at is null), pg_temp.u(3)::text, 'hold_held_by_caller: the supervisor''s session is the filer even though updated_by_user_id names user 4 (before: user 4)');
do $d$ begin perform pg_temp.hw(84); end $d$; do $d$ begin perform pg_temp.bf(84, null, 3, true, true, 'present', 'DS', null, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is((select held_by::text from public.dtr_source_conflicts where guard_id = pg_temp.g(184) and resolved_at is null), pg_temp.u(3)::text, 'hold_held_by_caller: a service / SQL writer (no session) keeps the filer its line names');
-- R1-B5 / R2-B3: the service role reads but writes or erases no decision
set local role service_role;
select is(pg_temp.st($q$update public.dtr_source_conflicts set version = version + 1$q$), '42501', 'hold_table_service_write: deny, the service role cannot UPDATE dtr_source_conflicts (before: it could mark a hold counted)');
select is(pg_temp.st($q$insert into public.dtr_source_conflicts (guard_id, work_date, from_source, to_source, resolution) values (pg_temp.g(184), '2032-06-01', 'soundoff', 'dar', 'overwritten')$q$), '42501', 'hold_table_service_write: deny, the service role cannot INSERT into dtr_source_conflicts');
select is(pg_temp.st($q$delete from public.dtr_source_conflicts where guard_id = pg_temp.g(184)$q$), '42501', 'hold_table_service_delete: deny, the service role cannot DELETE an open hold (before: it could erase it and B''s next save wrote a cell into closed B)');
select is((select count(*)::int from public.dtr_source_conflicts where guard_id = pg_temp.g(184) and resolved_at is null), 1, 'hold_table_service_delete: allow, the service role still reads the table and the open hold is still there');
reset role;
-- R1-B6 (guard 185): the status code is re-mapped between the list and the click
do $d$ begin perform pg_temp.hw(85); end $d$; do $d$ begin perform pg_temp.bf(85, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
insert into t_rel select 85, pg_temp.hrow(85) ->> 'token';
savepoint p_b6;
update public.dar_status_codes set counts_as_present = false, dtr_status = 'absent' where code = 'present';
select is(pg_temp.hres(85, 'count_at_attempt', array[pg_temp.d(1)], 1, (select x from t_rel where n = 85)), 'EWT01', 'hold_token_mapping: a token from before the code was re-mapped is refused (EWT01; before: Count wrote zero hours)');
rollback to savepoint p_b6;

-- ---- #2968 PR 1b, round 2 fixes (R2-B1, R2-B2, R2-B3) ------------------------------------------------------------------------------------------------------------------------------
-- Failure each catches:
--   hold_counted_reenter  : the office counted the day at B over closed A, B deleted the counted line and filed the guard again (a NEW line id), then withdrew that one: the rebuild put A's sound-offs back into closed A's pay
--   hold_counted_no_cell  : the office counted the day at B over closed A, B's cell was already gone (removed by hand), B withdrew the counted line: the rebuild put A's sound-offs back into closed A's pay
--   hold_counted_reclosed : A was open at the Count (nothing named in closed_override_sites), A closed again, B withdrew the counted line: the rebuild put A's sound-offs into A's closed pay
--   hold_table_service_delete : the service role erased an open hold, so B's next save of its line wrote a cell into closed B with no office Count
-- R2-B2 (guard 186): Count {A}, B deletes the counted line, files the guard again as a NEW line, and withdraws that one
do $d$ begin perform pg_temp.hs(86); end $d$; do $d$ begin perform pg_temp.bf(86, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hres(86, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
delete from public.dar_entries where id = pg_temp.e(2086);
do $d$ begin perform pg_temp.bf(86, 3, 3, true, true, 'present', 'DS', 3086); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.cell(86) || '|' || pg_temp.src(86), pg_temp.d(2) || '|08:00|20:00|12.00|dar', 'hold_counted_reenter: setup, the new line is written at B as usual');
delete from public.dar_entries where id = pg_temp.e(3086);
select is(pg_temp.cell(86) || '|' || pg_temp.hbells(86), 'none|3', 'hold_counted_reenter: withdrawing the re-entered line does not put A''s sound-offs back into closed A (before: A''s 09:00-17:00 came back); the office gets a bell for each removed cell');
-- R2-B2 (guard 187): Count {A}, B's cell is already gone, B withdraws the counted line
do $d$ begin perform pg_temp.hs(87); end $d$; do $d$ begin perform pg_temp.bf(87, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hres(87, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
delete from public.dtr_entries where guard_id = pg_temp.g(187) and work_date = pg_temp.dd(87);
delete from public.dar_entries where id = pg_temp.e(2087);
select is(pg_temp.cell(87) || '|' || pg_temp.hbells(87), 'none|1', 'hold_counted_no_cell: no cell to remove, so A''s sound-offs are not put back into closed A (before: A''s cell came back) and no second bell rings');
-- R2-B1 (guard 188): A open at the Count, A closes again, B withdraws the counted line
do $d$ begin perform pg_temp.hs(88); end $d$; do $d$ begin perform pg_temp.bf(88, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$; do $d$ begin perform pg_temp.reopen_a(88); end $d$;
do $d$ begin perform pg_temp.hres(88, 'count_at_attempt', array[]::uuid[]); end $d$;
do $d$ begin perform pg_temp.period(88, 1, 'closed'); end $d$;
delete from public.dar_entries where id = pg_temp.e(2088);
select is(pg_temp.cell(88) || '|' || pg_temp.hbells(88), 'none|2', 'hold_counted_reclosed: A closed again after the Count, so withdrawing the counted line leaves A''s pay alone (before: A''s sound-offs came back into closed pay) and rings the bell');

-- ---- #2968 PR 1b, round 3 fixes (R3-B1, R3-B2) ------------------------------------------------------------------------------------------------------------------------------
-- Failure each catches:
--   hold_counted_third_site : the office counted the day at B over closed A, B withdrew its line, then open site C filed the guard (a DAR cell at C) and withdrew it: C's cell stayed payable with no line behind it
--   hold_table_service_truncate : the service role kept TRUNCATE on dtr_source_conflicts and could erase every open hold and every decision in one statement
-- R3-B1 (guard 189): Count {A} at B, B withdraws, C files and withdraws
do $d$ begin perform pg_temp.hs(89); end $d$; do $d$ begin perform pg_temp.bf(89, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hres(89, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
delete from public.dar_entries where id = pg_temp.e(2089);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values (pg_temp.e(3089), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(89), 'DS', pg_temp.g(189), pg_temp.tm(89, 8), pg_temp.tm(89, 20), 'present', 'submitted');
do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.cell(89), pg_temp.d(3) || '|08:00|20:00|12.00', 'hold_counted_third_site: setup, open site C''s line writes its DAR cell at C');
delete from public.dar_entries where id = pg_temp.e(3089);
select is(pg_temp.cell(89) || '|' || pg_temp.hbells(89), 'none|3', 'hold_counted_third_site: C withdrawing its line removes C''s cell too and A''s sound-offs stay out of closed A (before: C''s cell stayed payable with no line)');
-- R4-B1 (guard 192): Count {A} at B, B withdraws, C records its own Start / End and files a start-only line that merges into C's sound-off cell, then C withdraws it
--   hold_counted_third_site_soundoffs : the withdrawal deleted C's merged cell and replayed nothing: C's valid sound-off hours were lost and the office got a "Counted hours withdrawn" bell for hours it never counted
do $d$ begin perform pg_temp.hw(92); end $d$; do $d$ begin perform pg_temp.bf(92, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hres(92, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
delete from public.dar_entries where id = pg_temp.e(2092);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(92, 3), pg_temp.g(192), pg_temp.u(1), pg_temp.d(3), 'DS', 'start', pg_temp.tm(92, 9));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(92, 4), pg_temp.g(192), pg_temp.u(1), pg_temp.d(3), 'DS', 'end', pg_temp.tm(92, 17), 8);
do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.cell(92) || '|' || pg_temp.src(92), pg_temp.d(3) || '|09:00|17:00|8.00|soundoff', 'hold_counted_third_site_soundoffs: setup, C''s sound-offs write C''s cell');
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, status_code, draft_or_submitted)
  values (pg_temp.e(3092), pg_temp.d(3), pg_temp.p(5), pg_temp.dd(92), 'DS', pg_temp.g(192), pg_temp.tm(92, 9), 'present', 'submitted');
do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.src(92), 'dar', 'hold_counted_third_site_soundoffs: setup, C''s start-only line merged into the sound-off cell and made it the DAR''s');
delete from public.dar_entries where id = pg_temp.e(3092);
select is(pg_temp.cell(92) || '|' || pg_temp.src(92) || '|' || pg_temp.hbells(92), pg_temp.d(3) || '|09:00|17:00|8.00|soundoff|2', 'hold_counted_third_site_soundoffs: C withdrawing its line gives C''s sound-off hours back, A''s closed record is not rebuilt, and no "Counted hours withdrawn" bell rings (before: no time record and a wrong bell)');
-- ---- #2968 PR 1b, round 5 fixes (R5-B1, R5-B2) ------------------------------------------------------------------------------------------------------------------------------
-- Failure each catches:
--   hold_counted_start_only : the office counted the day at B (12 hours) over closed A, open site C had only a Start sound-off that day, B withdrew: the replay rebuilt C's time-in-only cell (no hours), the row-exists check hid the
--                             "Counted hours withdrawn" bell although the counted hours fell to zero
--   (R5-B2, the one-call lock of the Count site and the sound-off sites, is a source-text postcondition inside the migration: a real 40P01 needs two sessions)
-- R5-B1 (guard 193): Count {A} at B (A's cell comes from hw, no sound-offs: the one-store rule refuses a second site's Start next to them), C later records only a Start, B withdraws
do $d$ begin perform pg_temp.hw(93); end $d$; do $d$ begin perform pg_temp.bf(93, 3); end $d$; do $d$ begin perform pg_temp.flush(); end $d$;
do $d$ begin perform pg_temp.hres(93, 'count_at_attempt', array[pg_temp.d(1)]); end $d$;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(93, 3), pg_temp.g(193), pg_temp.u(1), pg_temp.d(3), 'DS', 'start', pg_temp.tm(93, 10));
do $d$ begin perform pg_temp.flush(); end $d$;
select is(pg_temp.cell(93), pg_temp.d(2) || '|08:00|20:00|12.00', 'hold_counted_start_only: setup, the counted 12 hours at B stand with C''s Start recorded');
delete from public.dar_entries where id = pg_temp.e(2093);
select is(pg_temp.cell(93) || '|' || pg_temp.src(93), pg_temp.d(3) || '|10:00|-|-|soundoff', 'hold_counted_start_only: the withdrawal replays only C''s Start (a time-in with no hours), A''s closed record is not rebuilt');
select is(pg_temp.hbells(93), 2, 'hold_counted_start_only: the office is told the counted hours were withdrawn although a row (with no payable hours) came back (before: no bell)');
select is((select count(*)::int from public.admin_notifications where type = 'dar.claim_clash' and body like '%no counted hours%' and resource_id in (select id from public.dtr_source_conflicts where guard_id = pg_temp.g(193))), 1,
  'hold_counted_start_only: the bell says the guard has no counted hours (not "no time record"), because a time-in-only row can remain');
-- R3-B2: the service role keeps SELECT and nothing else on the hold table
set local role service_role;
select is(pg_temp.st($q$truncate public.dtr_source_conflicts$q$), '42501', 'hold_table_service_truncate: deny, the service role cannot TRUNCATE dtr_source_conflicts (before: it could erase every hold and decision)');
select ok(has_table_privilege('service_role', 'public.dtr_source_conflicts', 'SELECT') and not has_table_privilege('service_role', 'public.dtr_source_conflicts', 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES'),
  'hold_table_service_truncate: allow SELECT, deny every other table privilege');
reset role;

select * from finish();
rollback;
